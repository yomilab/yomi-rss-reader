use crate::db::articles::retain_new_feed_memberships;
use crate::db::feeds::FeedForExecution;
use crate::db::retention::{drop_purged_items, RetentionState};
use crate::db::{
    insert_articles_batch, sync_feed_article_counts_batch, with_savepoint, ArticleRecord, DbState,
};
use crate::diagnostics::robustness::{record, RobustnessCounter};
use crate::feeds::convert::{convert_feed_items_to_articles, ConvertContext};
use crate::feeds::frequency::compute_frequency_from_dates;
use crate::feeds::parse::parse_feed_preview;
use crate::net::FeedFetchWithCacheResponse;
use chrono::Utc;
use rusqlite::{named_params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoreParsedFeedRequest {
    pub feed_id: String,
    pub feed_url: String,
    pub raw_text: String,
    pub feed_title: Option<String>,
    pub feed_favicon: Option<String>,
    pub feed_favicon_has_transparency: Option<bool>,
    pub feed_favicon_bg_light: Option<String>,
    pub feed_favicon_bg_dark: Option<String>,
    pub feed_image: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub last_fetched: Option<String>,
    pub previous_update_frequency_score: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoreParsedFeedResponse {
    pub feed_id: String,
    pub inserted_count: i64,
    pub parsed_item_count: usize,
    pub update_frequency_score: Option<f64>,
    pub unread_count: i64,
    pub article_count: i64,
    pub consecutive_failures: i64,
    pub parser_path: String,
    pub parity_gaps: Vec<String>,
}

/// Parsed + converted feed content, ready for the writer. Produced off the
/// writer lock so XML parsing (bodies up to 32 MB) never queues UI writes.
#[derive(Debug, Clone)]
struct PreparedFeedStore {
    feed_id: String,
    feed_url: String,
    articles: Vec<ArticleRecord>,
    parsed_item_count: usize,
    parser_path: String,
    parity_gaps: Vec<String>,
    update_frequency_score: Option<f64>,
    last_fetched: String,
    etag: Option<String>,
    last_modified: Option<String>,
}

/// Pure step: parse and convert without touching the database.
fn prepare_parsed_feed_content(
    request: StoreParsedFeedRequest,
) -> Result<PreparedFeedStore, String> {
    let preview = parse_feed_preview(request.raw_text, request.feed_url.clone())?;
    let fetch_time = request
        .last_fetched
        .as_deref()
        .and_then(parse_timestamp)
        .unwrap_or_else(Utc::now);

    let context = ConvertContext {
        feed_id: &request.feed_id,
        feed_url: &request.feed_url,
        feed_title: request.feed_title.as_deref(),
        feed_favicon_has_transparency: request.feed_favicon_has_transparency,
        feed_favicon_bg_light: request.feed_favicon_bg_light.as_deref(),
        feed_favicon_bg_dark: request.feed_favicon_bg_dark.as_deref(),
        feed_image: request.feed_image.as_deref(),
        fetch_time,
    };

    let articles = convert_feed_items_to_articles(&preview.items, &context);
    let update_frequency_score = derive_update_frequency_score(
        &articles,
        request.previous_update_frequency_score,
    );

    Ok(PreparedFeedStore {
        feed_id: request.feed_id,
        feed_url: request.feed_url,
        articles,
        parsed_item_count: preview.item_count,
        parser_path: preview.parser_path,
        parity_gaps: preview.parity_gaps,
        update_frequency_score,
        last_fetched: fetch_time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        etag: request.etag,
        last_modified: request.last_modified,
    })
}

struct SuccessfulFetch<'a> {
    feed_id: &'a str,
    feed_url: Option<&'a str>,
    last_fetched: &'a str,
    etag: Option<&'a str>,
    last_modified: Option<&'a str>,
    update_frequency_score: Option<f64>,
    body_hash: Option<&'a str>,
    expected_hash: Option<&'a str>,
}

fn write_success_metadata(
    connection: &Connection,
    update: SuccessfulFetch<'_>,
) -> Result<Option<(i64, i64)>, String> {
    connection
        .prepare_cached(
            "UPDATE feeds SET last_fetched = :last_fetched,
                 last_failed_fetch_at = NULL, consecutive_failures = 0,
                 etag = COALESCE(:etag, etag),
                 last_modified_header = COALESCE(:last_modified, last_modified_header),
                 update_frequency_score = COALESCE(:score, update_frequency_score),
                 last_body_hash = COALESCE(:body_hash, last_body_hash)
             WHERE id = :id AND (:url IS NULL OR url = :url)
                 AND (:expected_hash IS NULL OR last_body_hash = :expected_hash)
             RETURNING COALESCE(article_count, 0), COALESCE(unread_count, 0)",
        )
        .and_then(|mut statement| {
            statement
                .query_row(
                    named_params! {
                        ":id": update.feed_id,
                        ":url": update.feed_url,
                        ":last_fetched": update.last_fetched,
                        ":etag": update.etag,
                        ":last_modified": update.last_modified,
                        ":score": update.update_frequency_score,
                        ":body_hash": update.body_hash,
                        ":expected_hash": update.expected_hash,
                    },
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
        })
        .map_err(|error| format!("Failed to update feed refresh metadata: {error}"))
}

/// Commit articles, validators, the fingerprint and counts in one savepoint.
fn write_prepared_feed_content(
    connection: &Connection,
    prepared: PreparedFeedStore,
    retention: &RetentionState,
    body_hash: Option<&str>,
) -> Result<Option<StoreParsedFeedResponse>, String> {
    let PreparedFeedStore {
        feed_id,
        feed_url,
        articles,
        parsed_item_count,
        parser_path,
        parity_gaps,
        update_frequency_score,
        last_fetched,
        etag,
        last_modified,
    } = prepared;

    let result = with_savepoint(connection, "store_parsed_feed", |connection| {
        let Some((mut article_count, mut unread_count)) = write_success_metadata(
            connection,
            SuccessfulFetch {
                feed_id: &feed_id,
                feed_url: body_hash.map(|_| feed_url.as_str()),
                last_fetched: &last_fetched,
                etag: etag.as_deref(),
                last_modified: last_modified.as_deref(),
                update_frequency_score,
                body_hash,
                expected_hash: None,
            },
        )?
        else {
            // The subscription was removed or its URL changed during the fetch.
            return Ok(None);
        };

        let mut articles = drop_purged_items(connection, retention, &feed_id, articles)?;
        retain_new_feed_memberships(connection, &feed_id, &mut articles)?;
        let inserted_count = insert_articles_batch(connection, &articles)?;
        if inserted_count > 0 {
            let counts =
                sync_feed_article_counts_batch(connection, std::slice::from_ref(&feed_id))?;
            article_count = counts[0].article_count;
            unread_count = counts[0].unread_count;
        }

        Ok(Some(StoreParsedFeedResponse {
            feed_id,
            inserted_count,
            parsed_item_count,
            update_frequency_score,
            unread_count,
            article_count,
            consecutive_failures: 0,
            parser_path,
            parity_gaps,
        }))
    });

    if result.is_err() {
        record(RobustnessCounter::StoreTransactionRollbacks);
    }
    result
}

async fn parse_and_store_feed_content(
    db: &DbState,
    request: StoreParsedFeedRequest,
    body_hash: Option<String>,
) -> Result<Option<StoreParsedFeedResponse>, String> {
    let prepared =
        tauri::async_runtime::spawn_blocking(move || prepare_parsed_feed_content(request))
            .await
            .map_err(|error| format!("Feed parse task failed: {error}"))??;

    let retention_db = db.clone();
    db.write(move |connection| {
        // Take the snapshot under the writer lock so a completed purge cannot
        // race a refresh that was queued with an older retention cutoff.
        let retention = retention_db.retention().snapshot();
        write_prepared_feed_content(connection, prepared, &retention, body_hash.as_deref())
    })
    .await
}

pub async fn store_parsed_feed_content(
    db: &DbState,
    request: StoreParsedFeedRequest,
) -> Result<StoreParsedFeedResponse, String> {
    parse_and_store_feed_content(db, request, None)
        .await?
        .ok_or_else(|| "Feed no longer exists.".to_string())
}

/// Bump this version when decoding or parsing changes feed identity.
fn body_fingerprint(text: &str, charset: &str) -> String {
    const VERSION_PREFIX: &str = "v1:";
    let mut hasher = Sha256::new();
    hasher.update(VERSION_PREFIX.as_bytes());
    hasher.update(b"\0");
    hasher.update(charset.as_bytes());
    hasher.update(b"\0");
    hasher.update(text.as_bytes());
    format!("{VERSION_PREFIX}{:x}", hasher.finalize())
}

pub(crate) struct NativeFeedStoreOutcome {
    pub not_modified: bool,
    pub inserted_count: i64,
    pub counts: Option<(i64, i64)>,
}

impl NativeFeedStoreOutcome {
    fn unchanged(counts: Option<(i64, i64)>) -> Self {
        Self {
            not_modified: true,
            inserted_count: 0,
            counts,
        }
    }
}

async fn store_unchanged_feed(
    db: &DbState,
    feed: FeedForExecution,
    last_fetched: String,
    etag: Option<String>,
    last_modified: Option<String>,
    expected_hash: Option<String>,
) -> Result<Option<(i64, i64)>, String> {
    db.write(move |connection| {
        with_savepoint(connection, "store_unchanged_feed", |connection| {
            if expected_hash.is_none() {
                // A 304 in flight across a clear or another fetch must not
                // restore the validators from before that write.
                let still_current: bool = connection
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM feeds WHERE id = ?1 AND url = ?2
                      AND etag IS ?3 AND last_modified_header IS ?4 AND last_fetched IS ?5
                      AND last_body_hash IS ?6)",
                        rusqlite::params![
                            feed.id,
                            feed.url,
                            feed.etag,
                            feed.last_modified_header,
                            feed.last_fetched,
                            feed.last_body_hash
                        ],
                        |row| row.get(0),
                    )
                    .map_err(|error| format!("Failed to check feed validators: {error}"))?;
                if !still_current {
                    return Ok(None);
                }
            }
            write_success_metadata(
                connection,
                SuccessfulFetch {
                    feed_id: &feed.id,
                    feed_url: Some(&feed.url),
                    last_fetched: &last_fetched,
                    etag: etag.as_deref(),
                    last_modified: last_modified.as_deref(),
                    update_frequency_score: None,
                    body_hash: None,
                    expected_hash: expected_hash.as_deref(),
                },
            )
        })
    })
    .await
}

/// Handle a native response while keeping hashing and parsing off the writer.
pub(crate) async fn store_fetched_feed_content(
    db: &DbState,
    feed: &FeedForExecution,
    network: FeedFetchWithCacheResponse,
) -> Result<NativeFeedStoreOutcome, String> {
    let last_fetched = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    if network.not_modified {
        let counts = store_unchanged_feed(
            db,
            feed.clone(),
            last_fetched,
            network.etag,
            network.last_modified,
            None,
        )
        .await?;
        return Ok(NativeFeedStoreOutcome::unchanged(counts));
    }

    let raw_text = network
        .data
        .ok_or_else(|| "Feed fetch returned empty body.".to_string())?;
    let charset = network.effective_charset.unwrap_or("UTF-8");
    let (raw_text, body_hash) = tauri::async_runtime::spawn_blocking(move || {
        let hash = body_fingerprint(&raw_text, charset);
        (raw_text, hash)
    })
    .await
    .map_err(|error| format!("Feed fingerprint task failed: {error}"))?;

    // A matching fingerprint also covers valid empty feeds. Clears invalidate
    // it in the writer, and an inconsistent count forces a normal parse.
    if feed.last_body_hash.as_deref() == Some(body_hash.as_str())
        && (0..=feed.article_count).contains(&feed.unread_count)
    {
        let counts = store_unchanged_feed(
            db,
            feed.clone(),
            last_fetched.clone(),
            network.etag.clone(),
            network.last_modified.clone(),
            Some(body_hash.clone()),
        )
        .await?;
        if counts.is_some() {
            return Ok(NativeFeedStoreOutcome::unchanged(counts));
        }
    }

    let request = StoreParsedFeedRequest {
        feed_id: feed.id.clone(),
        feed_url: feed.url.clone(),
        raw_text,
        feed_title: Some(feed.title.clone()),
        feed_favicon: None,
        feed_favicon_has_transparency: None,
        feed_favicon_bg_light: None,
        feed_favicon_bg_dark: None,
        feed_image: None,
        etag: network.etag,
        last_modified: network.last_modified,
        last_fetched: Some(last_fetched),
        previous_update_frequency_score: Some(feed.update_frequency_score),
    };
    let stored = parse_and_store_feed_content(db, request, Some(body_hash)).await?;
    Ok(match stored {
        Some(stored) => NativeFeedStoreOutcome {
            not_modified: false,
            inserted_count: stored.inserted_count,
            counts: Some((stored.article_count, stored.unread_count)),
        },
        None => NativeFeedStoreOutcome::unchanged(None),
    })
}

fn derive_update_frequency_score(
    articles: &[ArticleRecord],
    previous_score: Option<f64>,
) -> Option<f64> {
    let dates = articles
        .iter()
        .filter_map(|article| article.published_date.clone())
        .collect::<Vec<_>>();
    if dates.is_empty() {
        return previous_score;
    }
    Some(compute_frequency_from_dates(&dates))
}

fn parse_timestamp(value: &str) -> Option<chrono::DateTime<Utc>> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|timestamp| timestamp.with_timezone(&Utc))
        .or_else(|| value.parse::<chrono::DateTime<Utc>>().ok())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_store_parsed_content(
    request: StoreParsedFeedRequest,
    state: State<'_, DbState>,
) -> Result<StoreParsedFeedResponse, String> {
    let db = state.inner().clone();
    store_parsed_feed_content(&db, request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::store_parsed_feed_content as store_parsed_feed_content_async;
    use crate::db::feeds::insert_feed;
    use crate::db::schema::CREATE_SEARCH_INDEXES;
    use crate::db::{run_migrations, FeedRecord};
    use rusqlite::Connection;
    use std::fs;
    use std::path::PathBuf;

    /// Parse + write on one connection, for repository-level assertions.
    fn store_parsed_feed_content(
        connection: &Connection,
        request: StoreParsedFeedRequest,
    ) -> Result<StoreParsedFeedResponse, String> {
        store_with_retention(connection, request, &RetentionState::default())
    }

    fn store_with_retention(
        connection: &Connection,
        request: StoreParsedFeedRequest,
        retention: &RetentionState,
    ) -> Result<StoreParsedFeedResponse, String> {
        write_prepared_feed_content(
            connection,
            prepare_parsed_feed_content(request)?,
            retention,
            None,
        )?
        .ok_or_else(|| "Feed no longer exists.".to_string())
    }

    fn open_test_connection() -> Connection {
        let mut connection = Connection::open_in_memory().expect("open in-memory database");
        run_migrations(&mut connection).expect("run migrations");
        connection
            .execute_batch(CREATE_SEARCH_INDEXES)
            .expect("create search indexes");
        connection
    }

    fn insert_test_feed(connection: &Connection, feed_id: &str, feed_url: &str) {
        insert_feed(
            connection,
            &FeedRecord {
                id: feed_id.to_string(),
                title: "Test Feed".to_string(),
                url: feed_url.to_string(),
                created_at: "2026-06-22T00:00:00.000Z".to_string(),
                description: None,
                last_fetched: None,
                last_failed_fetch_at: None,
                unread_count: 0,
                article_count: 0,
                tags: vec![],
                favicon: None,
                favicon_has_transparency: None,
                favicon_dominant_color: None,
                favicon_bg_light: None,
                favicon_bg_dark: None,
                favicon_fetch_failed: false,
                emoji: None,
                image: None,
                categories: vec![],
                language: Some("en".to_string()),
                is_podcast: false,
                podcast_metadata: None,
                reader_mode_enabled: false,
                etag: None,
                last_modified_header: None,
                sort_order: 0,
                update_frequency_score: 0.0,
                consecutive_failures: 2,
                last_favicon_refresh: None,
            },
        )
        .expect("insert feed");
    }

    fn read_fixture(name: &str) -> Option<String> {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../test/data");
        path.push(name);
        fs::read_to_string(path).ok()
    }

    const MINIMAL_RSS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Example</title>
    <item>
      <title>First Article</title>
      <link>https://example.com/posts/first</link>
      <guid>first-guid</guid>
      <pubDate>Mon, 22 Jun 2026 12:00:00 GMT</pubDate>
      <description><![CDATA[<p>Hello native store</p>]]></description>
    </item>
    <item>
      <title>Second Article</title>
      <link>https://example.com/posts/second</link>
      <guid>second-guid</guid>
      <pubDate>Sun, 21 Jun 2026 12:00:00 GMT</pubDate>
      <description><![CDATA[<p>Another item</p>]]></description>
    </item>
  </channel>
</rss>"#;

    #[test]
    fn stores_minimal_rss_fixture_and_updates_feed_metadata() {
        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");

        let response = store_parsed_feed_content(
            &connection,
            StoreParsedFeedRequest {
                feed_id: "feed-1".to_string(),
                feed_url: "https://example.com/rss.xml".to_string(),
                raw_text: MINIMAL_RSS.to_string(),
                feed_title: Some("Example".to_string()),
                feed_favicon: None,
                feed_favicon_has_transparency: None,
                feed_favicon_bg_light: None,
                feed_favicon_bg_dark: None,
                feed_image: None,
                etag: Some("etag-1".to_string()),
                last_modified: Some("Mon, 22 Jun 2026 00:00:00 GMT".to_string()),
                last_fetched: Some("2026-06-22T12:00:00.000Z".to_string()),
                previous_update_frequency_score: Some(0.1),
            },
        )
        .expect("store parsed feed");

        assert_eq!(response.feed_id, "feed-1");
        assert_eq!(response.inserted_count, 2);
        assert_eq!(response.parsed_item_count, 2);
        assert_eq!(response.unread_count, 2);
        assert_eq!(response.article_count, 2);
        assert_eq!(response.consecutive_failures, 0);
        assert_eq!(response.parser_path, "feed-rs");
        assert!(response.update_frequency_score.is_some());

        let etag: String = connection
            .query_row(
                "SELECT etag FROM feeds WHERE id = ?1",
                rusqlite::params!["feed-1"],
                |row| row.get(0),
            )
            .expect("read etag");
        assert_eq!(etag, "etag-1");
    }

    #[test]
    fn dedupes_articles_on_second_store_with_same_links() {
        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");

        let request = StoreParsedFeedRequest {
            feed_id: "feed-1".to_string(),
            feed_url: "https://example.com/rss.xml".to_string(),
            raw_text: MINIMAL_RSS.to_string(),
            feed_title: Some("Example".to_string()),
            feed_favicon: None,
            feed_favicon_has_transparency: None,
            feed_favicon_bg_light: None,
            feed_favicon_bg_dark: None,
            feed_image: None,
            etag: None,
            last_modified: None,
            last_fetched: None,
            previous_update_frequency_score: None,
        };

        let first = store_parsed_feed_content(&connection, request.clone()).expect("first store");
        connection.execute_batch(
            "CREATE TRIGGER reject_recount BEFORE UPDATE OF unread_count, article_count ON feeds
             BEGIN SELECT RAISE(ABORT, 'redundant recount'); END;",
        ).unwrap();
        let second = store_parsed_feed_content(&connection, request).expect("second store");

        assert_eq!(first.inserted_count, 2);
        assert_eq!(second.inserted_count, 0);
        assert_eq!(second.article_count, 2);
        assert_eq!(second.unread_count, 2);
    }

    fn execution_feed(db: &DbState) -> FeedForExecution {
        db.with_writer(|connection| {
            let mut feeds =
                crate::db::feeds::get_feeds_for_execution_by_ids(connection, &["feed-1".into()])?;
            Ok(feeds.remove("feed-1").expect("find execution row"))
        })
        .unwrap()
    }

    fn fetched_body(text: &str, etag: &str) -> FeedFetchWithCacheResponse {
        FeedFetchWithCacheResponse {
            data: Some(text.to_string()),
            effective_charset: Some("UTF-8"),
            etag: Some(etag.to_string()),
            last_modified: None,
            not_modified: false,
            byte_length: None,
            content_length_header: None,
            fetch_duration_ms: None,
            exceeded_soft_warn: None,
        }
    }

    #[tokio::test]
    async fn identical_200_short_circuits_parse_insert_and_recount() {
        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");
        let db = DbState::for_tests(connection);
        let first = store_fetched_feed_content(
            &db,
            &execution_feed(&db),
            fetched_body(MINIMAL_RSS, "first"),
        )
        .await
        .unwrap();
        assert_eq!(first.inserted_count, 2);
        assert_eq!(first.counts, Some((2, 2)));
        let stored = execution_feed(&db);
        assert_eq!(
            stored.last_body_hash.as_deref(),
            Some(body_fingerprint(MINIMAL_RSS, "UTF-8").as_str())
        );
        assert_ne!(
            stored.last_body_hash.as_deref(),
            Some(body_fingerprint(MINIMAL_RSS, "Shift_JIS").as_str())
        );
        db.with_writer(|connection| {
            connection.execute_batch(
                "UPDATE feeds SET unread_count = 0, consecutive_failures = 3, last_failed_fetch_at = 'previous';
                 CREATE TRIGGER reject_insert BEFORE INSERT ON articles
                 BEGIN SELECT RAISE(ABORT, 'redundant insert'); END;
                 CREATE TRIGGER reject_recount BEFORE UPDATE OF unread_count, article_count ON feeds
                 BEGIN SELECT RAISE(ABORT, 'redundant recount'); END;",
            ).unwrap();
            Ok(())
        }).unwrap();
        let second = store_fetched_feed_content(&db, &stored, fetched_body(MINIMAL_RSS, "second"))
            .await
            .unwrap();
        assert!(second.not_modified);
        assert_eq!(second.inserted_count, 0);
        assert_eq!(
            second.counts,
            Some((2, 0)),
            "outcome uses committed counts, even with a stale execution row"
        );
        let updated = execution_feed(&db);
        assert_eq!(updated.etag.as_deref(), Some("second"));
        assert_eq!(updated.last_body_hash, stored.last_body_hash);
        assert_eq!(updated.consecutive_failures, 0);
        assert_eq!(updated.last_failed_fetch_at, None);

        // With a seeded fingerprint, an unparsable body proves the parser was bypassed.
        let invalid_xml = "not XML";
        db.with_writer(|connection| {
            connection
                .execute(
                    "UPDATE feeds SET last_body_hash = ?1",
                    [body_fingerprint(invalid_xml, "UTF-8")],
                )
                .unwrap();
            Ok(())
        })
        .unwrap();
        let unchanged = store_fetched_feed_content(
            &db,
            &execution_feed(&db),
            fetched_body(invalid_xml, "seeded"),
        )
        .await
        .unwrap();
        assert!(unchanged.not_modified);
    }

    #[tokio::test]
    async fn clearing_articles_or_changing_url_invalidates_native_fingerprint() {
        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");
        let db = DbState::for_tests(connection);
        store_fetched_feed_content(
            &db,
            &execution_feed(&db),
            fetched_body(MINIMAL_RSS, "first"),
        )
        .await
        .unwrap();
        let before_clear = execution_feed(&db);
        db.with_writer(|connection| {
            crate::db::articles::delete_articles_by_feeds(connection, &["feed-1".into()])?;
            Ok(())
        })
        .unwrap();
        let cleared = execution_feed(&db);
        assert_eq!(
            (cleared.last_body_hash, cleared.etag, cleared.article_count),
            (None, None, 0)
        );

        let mut stale_304 = fetched_body(MINIMAL_RSS, "first");
        stale_304.data = None;
        stale_304.not_modified = true;
        store_fetched_feed_content(&db, &before_clear, stale_304)
            .await
            .unwrap();
        assert_eq!(
            execution_feed(&db).etag,
            None,
            "304 must not restore validators after a clear"
        );
        let restored =
            store_fetched_feed_content(&db, &before_clear, fetched_body(MINIMAL_RSS, "second"))
                .await
                .unwrap();
        assert!(
            !restored.not_modified,
            "body match from before the clear is stale"
        );
        assert_eq!(restored.inserted_count, 2);

        let before_url_change = execution_feed(&db);
        db.with_writer(|connection| {
            let update = serde_json::from_str(r#"{"url":"https://example.com/new.xml"}"#).unwrap();
            crate::db::feeds::update_feed(connection, "feed-1", update)
        })
        .unwrap();
        let renamed = execution_feed(&db);
        assert_eq!((renamed.last_body_hash, renamed.etag), (None, None));
        store_fetched_feed_content(
            &db,
            &before_url_change,
            fetched_body(MINIMAL_RSS, "old-url"),
        )
        .await
        .unwrap();
        assert_eq!(execution_feed(&db).last_body_hash, None);
    }

    #[test]
    fn live_feed_articles_resolve_favicon_without_persisting_a_copy() {
        use crate::db::articles::{query_articles, ArticleQueryRequest};

        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");
        let icon = "data:image/png;base64,YWJj";
        connection
            .execute("UPDATE feeds SET favicon = ?1", [icon])
            .unwrap();
        let mut request = minimal_request("feed-1", None);
        request.feed_favicon = Some(icon.to_string());
        store_parsed_feed_content(&connection, request).unwrap();

        let copied: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE feed_favicon IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(copied, 0);
        let result = query_articles(
            &connection,
            ArticleQueryRequest {
                feed_id: Some("feed-1".to_string()),
                ..ArticleQueryRequest::default()
            },
        )
        .unwrap();
        assert_eq!(result.articles.len(), 2);
        assert!(result
            .articles
            .iter()
            .all(|article| article.feed_favicon.is_none()));
        assert_eq!(
            result
                .feed_meta_by_id
                .get("feed-1")
                .and_then(|metadata| metadata.favicon.as_deref()),
            Some(icon)
        );
    }

    #[test]
    fn retention_cleanup_does_not_resurrect_items_still_in_the_feed() {
        use crate::db::retention::{run_retention, RetentionOutcome};
        use crate::settings::ArticleRetention;

        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");
        let db = DbState::for_tests(connection);
        let request = minimal_request("feed-1", None);

        db.with_writer(|connection| {
            assert_eq!(store_parsed_feed_content(connection, request.clone())?.inserted_count, 2);
            connection
                .execute("UPDATE articles SET read = 1", [])
                .map_err(|error| error.to_string())?;
            Ok(())
        })
        .expect("first store");

        let outcome = run_retention(&db, ArticleRetention::OneMonth, chrono::Utc::now())
            .expect("run retention");
        assert_eq!(outcome, RetentionOutcome::Ran { removed: 2 });

        let guard = db.retention().snapshot();
        db.with_writer(|connection| {
            // Same XML again: without the guard both items would return unread.
            let response = store_with_retention(connection, request.clone(), &guard)?;
            assert_eq!(response.inserted_count, 0);
            assert_eq!(response.unread_count, 0);
            assert_eq!(response.article_count, 0);
            let unguarded =
                store_with_retention(connection, request.clone(), &RetentionState::default())?;
            assert_eq!(unguarded.inserted_count, 2, "control: old behavior re-adds them");
            Ok(())
        })
        .expect("refresh after cleanup");
    }

    #[test]
    fn links_shared_article_hash_across_two_feeds() {
        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-a", "https://example.com/a.xml");
        insert_test_feed(&connection, "feed-b", "https://example.com/b.xml");

        let shared_link = "https://news.example.com/shared-story";
        let rss_for = |_feed_url: &str| {
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Feed</title>
      <item>
        <title>Shared Story</title>
        <link>{shared_link}</link>
        <guid>shared-guid</guid>
        <pubDate>Mon, 22 Jun 2026 12:00:00 GMT</pubDate>
        <description><![CDATA[<p>Shared body</p>]]></description>
      </item>
    </channel></rss>"#
            )
        };

        store_parsed_feed_content(
            &connection,
            StoreParsedFeedRequest {
                feed_id: "feed-a".to_string(),
                feed_url: "https://example.com/a.xml".to_string(),
                raw_text: rss_for("https://example.com/a.xml"),
                feed_title: Some("Feed A".to_string()),
                feed_favicon: None,
                feed_favicon_has_transparency: None,
                feed_favicon_bg_light: None,
                feed_favicon_bg_dark: None,
                feed_image: None,
                etag: None,
                last_modified: None,
                last_fetched: None,
                previous_update_frequency_score: None,
            },
        )
        .expect("store feed a");

        let second = store_parsed_feed_content(
            &connection,
            StoreParsedFeedRequest {
                feed_id: "feed-b".to_string(),
                feed_url: "https://example.com/b.xml".to_string(),
                raw_text: rss_for("https://example.com/b.xml"),
                feed_title: Some("Feed B".to_string()),
                feed_favicon: None,
                feed_favicon_has_transparency: None,
                feed_favicon_bg_light: None,
                feed_favicon_bg_dark: None,
                feed_image: None,
                etag: None,
                last_modified: None,
                last_fetched: None,
                previous_update_frequency_score: None,
            },
        )
        .expect("store feed b");

        assert_eq!(second.inserted_count, 1);

        let mapping_count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM article_feed_items WHERE article_hash IN (
                    SELECT hash FROM articles WHERE link = ?1
                 )",
                rusqlite::params![shared_link],
                |row| row.get(0),
            )
            .expect("count mappings");
        assert_eq!(mapping_count, 2);
    }

    #[test]
    fn changed_body_skips_existing_links_and_rolls_back_new_links_with_the_fingerprint() {
        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");
        insert_test_feed(&connection, "other", "https://example.com/other.xml");

        let first = minimal_request("feed-1", Some("old-etag"));
        let old_hash = body_fingerprint(&first.raw_text, "UTF-8");
        write_prepared_feed_content(
            &connection,
            prepare_parsed_feed_content(first).unwrap(),
            &RetentionState::default(),
            Some(&old_hash),
        )
        .unwrap()
        .unwrap();
        let shared = r#"<item><title>Shared</title><link>https://example.com/shared</link>
            <pubDate>Thu, 18 Jun 2026 12:00:00 GMT</pubDate></item>"#;
        let make_rss = |items: &str| {
            format!("<rss version='2.0'><channel><title>Feed</title>{items}</channel></rss>")
        };
        let mut other = minimal_request("other", None);
        other.feed_url = "https://example.com/other.xml".to_string();
        other.raw_text = make_rss(shared);
        store_parsed_feed_content(&connection, other).unwrap();

        let new_item = r#"<item><title>New</title><link>https://example.com/new</link>
            <pubDate>Fri, 19 Jun 2026 12:00:00 GMT</pubDate></item>"#;
        let old_items = &MINIMAL_RSS
            [MINIMAL_RSS.find("<item>").unwrap()..MINIMAL_RSS.find("</channel>").unwrap()];
        let mut changed = minimal_request("feed-1", Some("new-etag"));
        changed.raw_text = make_rss(&format!("{}{shared}{new_item}", old_items.repeat(30)));
        let new_hash = body_fingerprint(&changed.raw_text, "UTF-8");
        let prepared = prepare_parsed_feed_content(changed).unwrap();
        let expected_score = prepared.update_frequency_score;

        connection.execute_batch(
            "CREATE TRIGGER reject_existing BEFORE INSERT ON articles
             WHEN EXISTS (SELECT 1 FROM article_feed_items WHERE feed_id = 'feed-1' AND article_hash = new.hash)
             BEGIN SELECT RAISE(ABORT, 'attempted duplicate insert'); END;
             CREATE TRIGGER reject_count_sync BEFORE UPDATE OF article_count ON feeds
             BEGIN SELECT RAISE(ABORT, 'injected count failure'); END;",
        ).unwrap();
        let attempt = |prepared| {
            write_prepared_feed_content(
                &connection,
                prepared,
                &RetentionState::default(),
                Some(&new_hash),
            )
        };
        assert!(attempt(prepared.clone())
            .unwrap_err()
            .contains("injected count failure"));
        let (etag, hash, count): (String, String, i64) = connection
            .query_row(
                "SELECT etag, last_body_hash, article_count FROM feeds WHERE id = 'feed-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            (etag.as_str(), hash.as_str(), count),
            ("old-etag", old_hash.as_str(), 2)
        );

        connection
            .execute_batch("DROP TRIGGER reject_count_sync")
            .unwrap();
        let stored = attempt(prepared).unwrap().unwrap();
        assert_eq!(stored.inserted_count, 2);
        assert_eq!(stored.article_count, 4);
        assert_eq!(stored.update_frequency_score, expected_score);
        let shared_memberships: i64 = connection.query_row(
            "SELECT COUNT(*) FROM article_feed_items
             WHERE article_hash = (SELECT hash FROM articles WHERE link = 'https://example.com/shared')", [],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(shared_memberships, 2);
    }

    fn minimal_request(feed_id: &str, etag: Option<&str>) -> StoreParsedFeedRequest {
        StoreParsedFeedRequest {
            feed_id: feed_id.to_string(),
            feed_url: "https://example.com/rss.xml".to_string(),
            raw_text: MINIMAL_RSS.to_string(),
            feed_title: Some("Example".to_string()),
            feed_favicon: None,
            feed_favicon_has_transparency: None,
            feed_favicon_bg_light: None,
            feed_favicon_bg_dark: None,
            feed_image: None,
            etag: etag.map(str::to_string),
            last_modified: Some("Mon, 22 Jun 2026 00:00:00 GMT".to_string()),
            last_fetched: Some("2026-06-22T12:00:00.000Z".to_string()),
            previous_update_frequency_score: None,
        }
    }

    fn read_feed_state(connection: &Connection, feed_id: &str) -> (Option<String>, i64, i64) {
        connection
            .query_row(
                "SELECT etag, consecutive_failures, \
                 (SELECT COUNT(*) FROM articles) + (SELECT COUNT(*) FROM article_feed_items) \
                 FROM feeds WHERE id = ?1",
                rusqlite::params![feed_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("read feed state")
    }

    #[test]
    fn failure_after_inserts_rolls_back_articles_and_etag_together() {
        use crate::diagnostics::robustness::snapshot;
        let connection = open_test_connection();
        insert_test_feed(&connection, "feed-1", "https://example.com/rss.xml");
        connection
            .execute("UPDATE feeds SET etag = 'etag-old' WHERE id = 'feed-1'", [])
            .expect("seed etag");
        // Inject a failure at the last step (count sync), after the article
        // inserts and the etag/last_modified update already ran.
        connection
            .execute_batch(
                "CREATE TRIGGER inject_count_failure BEFORE UPDATE OF unread_count ON feeds \
                 BEGIN SELECT RAISE(ABORT, 'injected count failure'); END;",
            )
            .expect("install failure trigger");

        let before = snapshot().store_transaction_rollbacks;
        let error = store_parsed_feed_content(&connection, minimal_request("feed-1", Some("etag-new")))
            .expect_err("injected failure must surface");
        assert!(error.contains("injected count failure"), "{error}");
        assert!(snapshot().store_transaction_rollbacks > before);

        let (etag, consecutive_failures, stored_rows) = read_feed_state(&connection, "feed-1");
        assert_eq!(etag.as_deref(), Some("etag-old"), "etag must not advance without articles");
        assert_eq!(consecutive_failures, 2, "feed update must roll back too");
        assert_eq!(stored_rows, 0, "no articles or mappings may survive the rollback");
        assert!(connection.is_autocommit(), "rollback must close the transaction");

        connection
            .execute_batch("DROP TRIGGER inject_count_failure")
            .expect("drop failure trigger");
        let response = store_parsed_feed_content(&connection, minimal_request("feed-1", Some("etag-new")))
            .expect("store succeeds after the failure is removed");
        assert_eq!(response.inserted_count, 2);
    }

    #[test]
    fn successful_store_commits_articles_and_etag_together() {
        let path = std::env::temp_dir().join(format!(
            "kiji-store-commit-{}-{}.db",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        {
            let mut writer = Connection::open(&path).expect("open file database");
            run_migrations(&mut writer).expect("run migrations");
            insert_test_feed(&writer, "feed-1", "https://example.com/rss.xml");
            let response =
                store_parsed_feed_content(&writer, minimal_request("feed-1", Some("etag-1")))
                    .expect("store parsed feed");
            assert_eq!(response.inserted_count, 2);
            assert!(writer.is_autocommit(), "store must commit, not leave a transaction open");

            // A second connection only sees committed data.
            let observer = Connection::open(&path).expect("open observer");
            let (etag, consecutive_failures, stored_rows) = read_feed_state(&observer, "feed-1");
            assert_eq!(etag.as_deref(), Some("etag-1"));
            assert_eq!(consecutive_failures, 0);
            assert_eq!(stored_rows, 4, "2 articles + 2 mappings committed with the etag");
        }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let _ = fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn parse_error_returns_without_taking_the_writer() {
        let mut writer = Connection::open_in_memory().expect("open writer");
        run_migrations(&mut writer).expect("run migrations");
        let db = DbState::for_tests(writer);

        // Hold the writer for the whole call, as a long store or VACUUM would.
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let holder_db = db.clone();
        let holder = std::thread::spawn(move || {
            holder_db
                .with_writer(|_| {
                    locked_tx.send(()).expect("announce writer held");
                    let _ = release_rx.recv();
                    Ok(())
                })
                .expect("hold writer");
        });
        locked_rx.recv().expect("writer held");

        let (result_tx, result_rx) = std::sync::mpsc::channel();
        let store_db = db.clone();
        std::thread::spawn(move || {
            let mut request = minimal_request("feed-1", Some("etag-1"));
            request.raw_text = "this is not a feed".to_string();
            let result = tauri::async_runtime::block_on(store_parsed_feed_content_async(
                &store_db, request,
            ));
            let _ = result_tx.send(result);
        });

        let outcome = result_rx.recv_timeout(std::time::Duration::from_secs(5));
        release_tx.send(()).expect("release writer");
        holder.join().expect("join writer holder");
        let result = outcome.expect("parse error must not wait for the writer");
        assert!(result.is_err(), "invalid XML must fail to parse");
    }

    #[test]
    fn stores_real_rss_fixture_when_present() {
        let Some(raw) = read_fixture("caminodetexas.xml") else {
            return;
        };
        let connection = open_test_connection();
        insert_test_feed(
            &connection,
            "feed-texas",
            "https://caminodetexas.substack.com/feed",
        );

        let response = store_parsed_feed_content(
            &connection,
            StoreParsedFeedRequest {
                feed_id: "feed-texas".to_string(),
                feed_url: "https://caminodetexas.substack.com/feed".to_string(),
                raw_text: raw,
                feed_title: Some("CaminodeTexas".to_string()),
                feed_favicon: None,
                feed_favicon_has_transparency: None,
                feed_favicon_bg_light: None,
                feed_favicon_bg_dark: None,
                feed_image: None,
                etag: None,
                last_modified: None,
                last_fetched: None,
                previous_update_frequency_score: None,
            },
        )
        .expect("store fixture feed");

        assert!(response.parsed_item_count > 0);
        assert_eq!(response.inserted_count, response.parsed_item_count as i64);
        assert_eq!(response.article_count, response.inserted_count);
    }
}
