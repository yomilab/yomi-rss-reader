use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, ToSql};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use tauri::State;

use super::{
    articles::{
        delete_article_feed_mappings, delete_orphan_unsaved_articles, reassign_article_owners,
    },
    models::{
        bool_to_i64, i64_to_bool, to_json_string, to_optional_json_string, FeedRecord,
        ListFeedMetadata, SidebarFeedRecord, TagRecord,
    },
    DbState,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySidebarSnapshot {
    pub feeds: Vec<SidebarFeedRecord>,
    pub stations: Vec<TagRecord>,
}

/// Favicon-only projection for sidebar row hydration after first paint.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedFaviconRecord {
    pub id: String,
    pub favicon: String,
    pub favicon_has_transparency: Option<bool>,
    pub favicon_bg_light: Option<String>,
    pub favicon_bg_dark: Option<String>,
}

/// SQLite's default bound-parameter limit is generous, but keep IN lists small.
const FAVICON_QUERY_CHUNK_SIZE: usize = 500;

/// Deserializes a "patch" field so JSON can distinguish "no change" from "clear":
/// absent key -> `None` (requires `#[serde(default)]`), `null` -> `Some(None)`,
/// value -> `Some(Some(value))`. Plain `Option<Option<T>>` collapses `null` to `None`.
pub(crate) fn deserialize_double_option<'de, T, D>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedUpdate {
    pub title: Option<String>,
    pub url: Option<String>,
    pub created_at: Option<String>,
    pub description: Option<Option<String>>,
    pub last_fetched: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub last_failed_fetch_at: Option<Option<String>>,
    pub unread_count: Option<i64>,
    pub article_count: Option<i64>,
    pub tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub favicon: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub favicon_has_transparency: Option<Option<bool>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub favicon_dominant_color: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub favicon_bg_light: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub favicon_bg_dark: Option<Option<String>>,
    pub favicon_fetch_failed: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub emoji: Option<Option<String>>,
    pub image: Option<Option<String>>,
    pub categories: Option<Vec<String>>,
    pub language: Option<Option<String>>,
    pub is_podcast: Option<bool>,
    pub podcast_metadata: Option<Option<serde_json::Value>>,
    pub reader_mode_enabled: Option<bool>,
    pub etag: Option<Option<String>>,
    pub last_modified_header: Option<Option<String>>,
    pub sort_order: Option<i64>,
    pub update_frequency_score: Option<f64>,
    pub consecutive_failures: Option<i64>,
    pub last_favicon_refresh: Option<Option<String>>,
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_list(state: State<'_, DbState>) -> Result<Vec<FeedRecord>, String> {
    let db = state.inner().clone();
    db.read(|connection| list_feeds(connection)).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_library_sidebar_snapshot(
    state: State<'_, DbState>,
) -> Result<LibrarySidebarSnapshot, String> {
    let db = state.inner().clone();
    db.read(|connection| list_library_sidebar_snapshot(connection))
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_get_favicons(
    ids: Vec<String>,
    state: State<'_, DbState>,
) -> Result<Vec<FeedFaviconRecord>, String> {
    let db = state.inner().clone();
    db.read(move |connection| get_feed_favicons(connection, &ids))
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_get(
    id: String,
    state: State<'_, DbState>,
) -> Result<Option<FeedRecord>, String> {
    let db = state.inner().clone();
    db.read(move |connection| get_feed(connection, &id)).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_get_by_url(
    url: String,
    state: State<'_, DbState>,
) -> Result<Option<FeedRecord>, String> {
    let db = state.inner().clone();
    db.read(move |connection| get_feed_by_url(connection, &url))
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_create(feed: FeedRecord, state: State<'_, DbState>) -> Result<(), String> {
    let db = state.inner().clone();
    db.write(move |connection| insert_feed(connection, &feed))
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_update(
    id: String,
    updates: FeedUpdate,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let db = state.inner().clone();
    db.write(move |connection| update_feed(connection, &id, updates))
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_delete(id: String, state: State<'_, DbState>) -> Result<bool, String> {
    let db = state.inner().clone();
    db.write(move |connection| {
        connection
            .execute("DELETE FROM feeds WHERE id = ?1", params![id])
            .map(|changes| changes > 0)
            .map_err(|error| format!("Failed to delete feed: {error}"))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_delete_many(ids: Vec<String>, state: State<'_, DbState>) -> Result<i64, String> {
    let db = state.inner().clone();
    db.write(move |connection| delete_feeds_with_articles(connection, &ids))
        .await
}

/// Deletes many feeds with their articles in one transaction: one set-based
/// owner reassignment, one mapping delete, ONE library-wide orphan sweep, then
/// the feed rows. Replaces the per-feed loop that ran the global orphan GC once
/// per feed (multi-second sweeps × N feeds froze station deletion).
pub fn delete_feeds_with_articles(
    connection: &Connection,
    feed_ids: &[String],
) -> Result<i64, String> {
    if feed_ids.is_empty() {
        return Ok(0);
    }

    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| format!("Failed to start batch feed delete transaction: {error}"))?;

    reassign_article_owners(&transaction, feed_ids)?;
    delete_article_feed_mappings(&transaction, feed_ids)?;
    delete_orphan_unsaved_articles(&transaction)?;

    let placeholders = feed_ids
        .iter()
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("DELETE FROM feeds WHERE id IN ({placeholders})");
    let deleted = transaction
        .execute(&sql, params_from_iter(feed_ids.iter()))
        .map_err(|error| format!("Failed to delete feeds: {error}"))?;

    transaction
        .commit()
        .map_err(|error| format!("Failed to commit batch feed delete transaction: {error}"))?;

    Ok(deleted as i64)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_update_unread_count(
    id: String,
    count: i64,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let db = state.inner().clone();
    db.write(move |connection| {
        connection
            .execute(
                "UPDATE feeds SET unread_count = ?1 WHERE id = ?2",
                params![count, id],
            )
            .map(|_| ())
            .map_err(|error| format!("Failed to update feed unread count: {error}"))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_update_article_count(
    id: String,
    count: i64,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let db = state.inner().clone();
    db.write(move |connection| {
        connection
            .execute(
                "UPDATE feeds SET article_count = ?1 WHERE id = ?2",
                params![count, id],
            )
            .map(|_| ())
            .map_err(|error| format!("Failed to update feed article count: {error}"))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_update_last_fetched(
    id: String,
    last_fetched: String,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let db = state.inner().clone();
    db.write(move |connection| {
        connection
            .execute(
                "UPDATE feeds SET last_fetched = ?1 WHERE id = ?2",
                params![last_fetched, id],
            )
            .map(|_| ())
            .map_err(|error| format!("Failed to update feed fetch timestamp: {error}"))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_count(state: State<'_, DbState>) -> Result<i64, String> {
    let db = state.inner().clone();
    db.read(|connection| {
        connection
            .query_row("SELECT COUNT(*) FROM feeds", [], |row| row.get::<_, i64>(0))
            .map_err(|error| format!("Failed to count feeds: {error}"))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn feeds_reorder_unstationed(
    feed_ids: Vec<String>,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let db = state.inner().clone();
    db.write(move |connection| reorder_unstationed_feeds(connection, &feed_ids))
        .await
}

pub fn reorder_unstationed_feeds(
    connection: &Connection,
    feed_ids: &[String],
) -> Result<(), String> {
    let current: HashSet<String> = unstationed_feed_ids(connection)?.into_iter().collect();
    let next: HashSet<String> = feed_ids.iter().cloned().collect();
    if current != next || feed_ids.len() != current.len() {
        return Err("Unstationed reorder list must match current untagged feeds.".to_string());
    }

    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| format!("Failed to start unstationed reorder transaction: {error}"))?;
    {
        let mut statement = transaction
            .prepare("UPDATE feeds SET sort_order = ?1 WHERE id = ?2")
            .map_err(|error| format!("Failed to prepare unstationed reorder: {error}"))?;
        for (index, feed_id) in feed_ids.iter().enumerate() {
            statement
                .execute(params![index as i64, feed_id])
                .map_err(|error| format!("Failed to reorder unstationed feed {feed_id}: {error}"))?;
        }
    }

    transaction
        .commit()
        .map_err(|error| format!("Failed to commit unstationed reorder: {error}"))
}

fn unstationed_feed_ids(connection: &Connection) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare(
            r#"
            SELECT id FROM feeds
            WHERE id NOT IN (SELECT DISTINCT feed_id FROM feed_tags)
            "#,
        )
        .map_err(|error| format!("Failed to prepare unstationed feed query: {error}"))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| format!("Failed to query unstationed feeds: {error}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Failed to read unstationed feed id: {error}"))
}

pub fn list_feeds(connection: &Connection) -> Result<Vec<FeedRecord>, String> {
    let mut statement = connection
        .prepare("SELECT * FROM feeds ORDER BY sort_order ASC, title COLLATE NOCASE")
        .map_err(|error| format!("Failed to prepare feed list query: {error}"))?;
    let rows = statement
        .query_map([], FeedRecord::from_row)
        .map_err(|error| format!("Failed to query feeds: {error}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Failed to read feed row: {error}"))
}

/// Lean feed row for scheduler planning — omits favicon/image/description/podcast blobs.
#[derive(Debug, Clone)]
pub struct SchedulerFeedRow {
    pub id: String,
    pub title: String,
    pub url: String,
    pub last_fetched: Option<String>,
    pub last_failed_fetch_at: Option<String>,
    pub sort_order: i64,
    pub update_frequency_score: f64,
    pub consecutive_failures: i64,
}

impl SchedulerFeedRow {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get("id")?,
            title: row.get("title")?,
            url: row.get("url")?,
            last_fetched: row.get("last_fetched")?,
            last_failed_fetch_at: row.get("last_failed_fetch_at")?,
            sort_order: row.get("sort_order")?,
            update_frequency_score: row.get("update_frequency_score")?,
            consecutive_failures: row.get("consecutive_failures")?,
        })
    }
}

/// Scheduler planning list: only columns needed for priority / backoff decisions.
pub fn list_scheduler_feed_entries(
    connection: &Connection,
) -> Result<Vec<SchedulerFeedRow>, String> {
    let mut statement = connection
        .prepare(
            r#"
            SELECT
              id, title, url, last_fetched, last_failed_fetch_at,
              sort_order, update_frequency_score, consecutive_failures
            FROM feeds
            ORDER BY sort_order ASC, title COLLATE NOCASE
            "#,
        )
        .map_err(|error| format!("Failed to prepare scheduler feed list query: {error}"))?;
    let rows = statement
        .query_map([], SchedulerFeedRow::from_row)
        .map_err(|error| format!("Failed to query scheduler feeds: {error}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Failed to read scheduler feed row: {error}"))
}

/// Feed state needed by a refresh. Keep image and favicon data out of the window.
#[derive(Debug, Clone)]
pub(crate) struct FeedForExecution {
    pub id: String,
    pub title: String,
    pub url: String,
    pub etag: Option<String>,
    pub last_modified_header: Option<String>,
    pub last_body_hash: Option<String>,
    pub last_fetched: Option<String>,
    pub consecutive_failures: i64,
    pub update_frequency_score: f64,
    pub last_failed_fetch_at: Option<String>,
    pub article_count: i64,
    pub unread_count: i64,
}

pub(crate) fn get_feeds_for_execution_by_ids(
    connection: &Connection,
    ids: &[String],
) -> Result<HashMap<String, FeedForExecution>, String> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }

    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
    let sql = format!(
        "SELECT id, title, url, etag, last_modified_header, last_body_hash, last_fetched,
                consecutive_failures, update_frequency_score, last_failed_fetch_at,
                article_count, unread_count
         FROM feeds WHERE id IN ({placeholders})"
    );
    let mut statement = connection
        .prepare_cached(&sql)
        .map_err(|error| format!("Failed to prepare feed execution query: {error}"))?;
    let rows = statement
        .query_map(params_from_iter(ids.iter()), |row| {
            Ok(FeedForExecution {
                id: row.get(0)?,
                title: row.get(1)?,
                url: row.get(2)?,
                etag: row.get(3)?,
                last_modified_header: row.get(4)?,
                last_body_hash: row.get(5)?,
                last_fetched: row.get(6)?,
                consecutive_failures: row.get::<_, Option<i64>>(7)?.unwrap_or_default(),
                update_frequency_score: row.get::<_, Option<f64>>(8)?.unwrap_or_default(),
                last_failed_fetch_at: row.get(9)?,
                article_count: row.get::<_, Option<i64>>(10)?.unwrap_or_default(),
                unread_count: row.get::<_, Option<i64>>(11)?.unwrap_or_default(),
            })
        })
        .map_err(|error| format!("Failed to query feeds by ids: {error}"))?;

    let mut feeds = HashMap::with_capacity(ids.len());
    for row in rows {
        let feed = row.map_err(|error| format!("Failed to read feed row: {error}"))?;
        feeds.insert(feed.id.clone(), feed);
    }
    Ok(feeds)
}

/// Catalog rows for sidebar first paint: omit favicon/image/podcast blobs.
pub fn list_feeds_sidebar(connection: &Connection) -> Result<Vec<SidebarFeedRecord>, String> {
    let mut statement = connection
        .prepare(
            r#"
            SELECT
              id, title, url, created_at, last_fetched, last_failed_fetch_at,
              unread_count, article_count, tags_json,
              favicon_has_transparency, favicon_bg_light, favicon_bg_dark,
              favicon_fetch_failed, last_favicon_refresh, emoji,
              sort_order, update_frequency_score, consecutive_failures,
              COALESCE(octet_length(favicon) > 0, 0) AS favicon_stored
            FROM feeds
            ORDER BY sort_order ASC, title COLLATE NOCASE
            "#,
        )
        .map_err(|error| format!("Failed to prepare sidebar feed list query: {error}"))?;
    let rows = statement
        .query_map([], SidebarFeedRecord::from_row)
        .map_err(|error| format!("Failed to query sidebar feeds: {error}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Failed to read sidebar feed row: {error}"))
}

pub fn list_library_sidebar_snapshot(
    connection: &Connection,
) -> Result<LibrarySidebarSnapshot, String> {
    Ok(LibrarySidebarSnapshot {
        feeds: list_feeds_sidebar(connection)?,
        stations: super::tags::list_tags_with_feed_ids(connection)?,
    })
}

pub(super) fn get_list_feed_metadata<'a>(
    connection: &Connection,
    ids: impl Iterator<Item = &'a str>,
    omit_favicons: bool,
) -> Result<HashMap<String, ListFeedMetadata>, String> {
    let ids: Vec<_> = ids.collect::<HashSet<_>>().into_iter().collect();
    let mut metadata = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(FAVICON_QUERY_CHUNK_SIZE) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT id, title, url, emoji, CASE WHEN NOT ? THEN favicon END AS favicon, \
             COALESCE(octet_length(favicon) > 0, 0) AS favicon_stored, favicon_dominant_color, \
             favicon_has_transparency, favicon_bg_light, favicon_bg_dark, image \
             FROM feeds WHERE id IN ({placeholders})"
        );
        let mut statement = connection
            .prepare_cached(&sql)
            .map_err(|error| format!("Failed to prepare list feed metadata: {error}"))?;
        let bindings = std::iter::once(&omit_favicons as &dyn ToSql)
            .chain(chunk.iter().map(|id| id as &dyn ToSql));
        let rows = statement
            .query_map(params_from_iter(bindings), |row| {
                Ok((
                    row.get::<_, String>("id")?,
                    ListFeedMetadata::from_row(row)?,
                ))
            })
            .map_err(|error| format!("Failed to query list feed metadata: {error}"))?;
        for row in rows {
            let (id, feed) =
                row.map_err(|error| format!("Failed to read list feed metadata: {error}"))?;
            metadata.insert(id, feed);
        }
    }
    Ok(metadata)
}

/// Favicon columns for the requested IDs; rows without a stored favicon are omitted.
/// Primary-key IN lookups, chunked so large libraries never build an oversized statement.
pub fn get_feed_favicons(
    connection: &Connection,
    ids: &[String],
) -> Result<Vec<FeedFaviconRecord>, String> {
    let mut seen = HashSet::with_capacity(ids.len());
    let unique: Vec<&String> = ids.iter().filter(|id| seen.insert(id.as_str())).collect();
    let mut favicons = Vec::new();
    for chunk in unique.chunks(FAVICON_QUERY_CHUNK_SIZE) {
        let placeholders = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
        let sql = format!(
            "SELECT id, favicon, favicon_has_transparency, favicon_bg_light, favicon_bg_dark \
             FROM feeds WHERE id IN ({placeholders}) AND favicon IS NOT NULL AND length(favicon) > 0"
        );
        let mut statement = connection
            .prepare(&sql)
            .map_err(|error| format!("Failed to prepare feed favicons query: {error}"))?;
        let rows = statement
            .query_map(params_from_iter(chunk.iter()), |row| {
                let has_transparency: Option<i64> = row.get("favicon_has_transparency")?;
                Ok(FeedFaviconRecord {
                    id: row.get("id")?,
                    favicon: row.get("favicon")?,
                    favicon_has_transparency: has_transparency.map(i64_to_bool),
                    favicon_bg_light: row.get("favicon_bg_light")?,
                    favicon_bg_dark: row.get("favicon_bg_dark")?,
                })
            })
            .map_err(|error| format!("Failed to query feed favicons: {error}"))?;
        for row in rows {
            favicons.push(row.map_err(|error| format!("Failed to read feed favicon row: {error}"))?);
        }
    }
    Ok(favicons)
}

pub fn get_feed(connection: &Connection, id: &str) -> Result<Option<FeedRecord>, String> {
    connection
        .query_row(
            "SELECT * FROM feeds WHERE id = ?1",
            params![id],
            FeedRecord::from_row,
        )
        .optional()
        .map_err(|error| format!("Failed to read feed: {error}"))
}

pub fn get_feed_by_url(connection: &Connection, url: &str) -> Result<Option<FeedRecord>, String> {
    connection
        .query_row(
            "SELECT * FROM feeds WHERE url = ?1",
            params![url],
            FeedRecord::from_row,
        )
        .optional()
        .map_err(|error| format!("Failed to read feed by URL: {error}"))
}

pub fn insert_feed(connection: &Connection, feed: &FeedRecord) -> Result<(), String> {
    let tags_json = to_json_string(&feed.tags)?;
    let categories_json = to_json_string(&feed.categories)?;
    let podcast_metadata_json = to_optional_json_string(&feed.podcast_metadata)?;

    connection
        .execute(
            r#"
            INSERT INTO feeds (
              id, title, url, created_at, description, last_fetched, last_failed_fetch_at,
              unread_count, article_count, tags_json, favicon, favicon_has_transparency,
              favicon_dominant_color, favicon_bg_light, favicon_bg_dark, favicon_fetch_failed,
              last_favicon_refresh, emoji, image, categories_json, language, is_podcast,
              podcast_metadata_json, reader_mode_enabled, sort_order, update_frequency_score,
              consecutive_failures, etag, last_modified_header
            ) VALUES (
              ?1, ?2, ?3, ?4, ?5, ?6, ?7,
              ?8, ?9, ?10, ?11, ?12,
              ?13, ?14, ?15, ?16,
              ?17, ?18, ?19, ?20, ?21, ?22,
              ?23, ?24, ?25, ?26,
              ?27, ?28, ?29
            )
            "#,
            params![
                feed.id,
                feed.title,
                feed.url,
                feed.created_at,
                feed.description,
                feed.last_fetched,
                feed.last_failed_fetch_at,
                feed.unread_count,
                feed.article_count,
                tags_json,
                feed.favicon,
                feed.favicon_has_transparency.map(bool_to_i64),
                feed.favicon_dominant_color,
                feed.favicon_bg_light,
                feed.favicon_bg_dark,
                bool_to_i64(feed.favicon_fetch_failed),
                feed.last_favicon_refresh,
                feed.emoji,
                feed.image,
                categories_json,
                feed.language,
                bool_to_i64(feed.is_podcast),
                podcast_metadata_json,
                bool_to_i64(feed.reader_mode_enabled),
                feed.sort_order,
                feed.update_frequency_score,
                feed.consecutive_failures,
                feed.etag,
                feed.last_modified_header,
            ],
        )
        .map(|_| ())
        .map_err(|error| map_feed_error(error, "create feed"))
}

pub fn update_feed(connection: &Connection, id: &str, updates: FeedUpdate) -> Result<(), String> {
    let mut sets: Vec<String> = Vec::new();
    let mut values: Vec<Box<dyn ToSql>> = Vec::new();

    macro_rules! push_value {
        ($column:literal, $value:expr) => {{
            sets.push(format!("{} = ?", $column));
            values.push(Box::new($value));
        }};
    }

    if let Some(value) = updates.title {
        push_value!("title", value);
    }
    if let Some(value) = updates.url {
        sets.push("last_body_hash = CASE WHEN url = ? THEN last_body_hash END".to_string());
        values.push(Box::new(value.clone()));
        // Validators belong to the previous URL unless the caller supplies new ones.
        if updates.etag.is_none() {
            sets.push("etag = CASE WHEN url = ? THEN etag END".to_string());
            values.push(Box::new(value.clone()));
        }
        if updates.last_modified_header.is_none() {
            sets.push(
                "last_modified_header = CASE WHEN url = ? THEN last_modified_header END"
                    .to_string(),
            );
            values.push(Box::new(value.clone()));
        }
        push_value!("url", value);
    }
    if let Some(value) = updates.created_at {
        push_value!("created_at", value);
    }
    if let Some(value) = updates.description {
        push_value!("description", value);
    }
    if let Some(value) = updates.last_fetched {
        push_value!("last_fetched", value);
    }
    if let Some(value) = updates.last_failed_fetch_at {
        push_value!("last_failed_fetch_at", value);
    }
    if let Some(value) = updates.unread_count {
        push_value!("unread_count", value);
    }
    if let Some(value) = updates.article_count {
        push_value!("article_count", value);
    }
    if let Some(value) = updates.tags {
        push_value!("tags_json", to_json_string(&value)?);
    }
    if let Some(value) = updates.favicon {
        push_value!("favicon", value);
    }
    if let Some(value) = updates.favicon_has_transparency {
        push_value!("favicon_has_transparency", value.map(bool_to_i64));
    }
    if let Some(value) = updates.favicon_dominant_color {
        push_value!("favicon_dominant_color", value);
    }
    if let Some(value) = updates.favicon_bg_light {
        push_value!("favicon_bg_light", value);
    }
    if let Some(value) = updates.favicon_bg_dark {
        push_value!("favicon_bg_dark", value);
    }
    if let Some(value) = updates.favicon_fetch_failed {
        push_value!("favicon_fetch_failed", bool_to_i64(value));
    }
    if let Some(value) = updates.emoji {
        push_value!("emoji", value);
    }
    if let Some(value) = updates.image {
        push_value!("image", value);
    }
    if let Some(value) = updates.categories {
        push_value!("categories_json", to_json_string(&value)?);
    }
    if let Some(value) = updates.language {
        push_value!("language", value);
    }
    if let Some(value) = updates.is_podcast {
        push_value!("is_podcast", bool_to_i64(value));
    }
    if let Some(value) = updates.podcast_metadata {
        push_value!("podcast_metadata_json", to_optional_json_string(&value)?);
    }
    if let Some(value) = updates.reader_mode_enabled {
        push_value!("reader_mode_enabled", bool_to_i64(value));
    }
    if let Some(value) = updates.etag {
        push_value!("etag", value);
    }
    if let Some(value) = updates.last_modified_header {
        push_value!("last_modified_header", value);
    }
    if let Some(value) = updates.sort_order {
        push_value!("sort_order", value);
    }
    if let Some(value) = updates.update_frequency_score {
        push_value!("update_frequency_score", value);
    }
    if let Some(value) = updates.consecutive_failures {
        push_value!("consecutive_failures", value);
    }
    if let Some(value) = updates.last_favicon_refresh {
        push_value!("last_favicon_refresh", value);
    }

    if sets.is_empty() {
        return Ok(());
    }

    let sql = format!("UPDATE feeds SET {} WHERE id = ?", sets.join(", "));
    values.push(Box::new(id.to_string()));
    let params = values
        .iter()
        .map(|value| value.as_ref())
        .collect::<Vec<_>>();

    connection
        .execute(&sql, params.as_slice())
        .map(|_| ())
        .map_err(|error| map_feed_error(error, "update feed"))
}

fn map_feed_error(error: rusqlite::Error, context: &str) -> String {
    match &error {
        rusqlite::Error::SqliteFailure(failure, _)
            if failure.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            "This feed URL already exists in your library.".to_string()
        }
        _ => format!("Failed to {context}: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::run_migrations;

    fn setup_connection() -> Connection {
        let mut connection = Connection::open_in_memory().expect("open in-memory database");
        run_migrations(&mut connection).expect("run migrations");
        connection
    }

    fn insert_feed(connection: &Connection, id: &str) {
        connection
            .execute(
                "INSERT INTO feeds (id, title, url, created_at) VALUES (?1, ?1, ?1, '2026-01-01T00:00:00Z')",
                params![id],
            )
            .expect("insert feed");
    }

    fn insert_article(connection: &Connection, hash: &str, feed_id: &str, saved: i64) {
        connection
            .execute(
                "INSERT INTO articles (hash, feed_id, fetched_date, saved) VALUES (?1, ?2, '2026-01-01T00:00:00Z', ?3)",
                params![hash, feed_id, saved],
            )
            .expect("insert article");
    }

    fn insert_mapping(connection: &Connection, feed_id: &str, hash: &str) {
        connection
            .execute(
                "INSERT INTO article_feed_items (feed_id, article_hash) VALUES (?1, ?2)",
                params![feed_id, hash],
            )
            .expect("insert article/feed mapping");
    }

    fn article_owner(connection: &Connection, hash: &str) -> Option<String> {
        connection
            .query_row(
                "SELECT feed_id FROM articles WHERE hash = ?1",
                params![hash],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .expect("read article owner")
    }

    fn feed_exists(connection: &Connection, id: &str) -> bool {
        connection
            .query_row(
                "SELECT COUNT(*) FROM feeds WHERE id = ?1",
                params![id],
                |row| row.get::<_, i64>(0),
            )
            .expect("count feed")
            > 0
    }

    #[test]
    fn batch_delete_reassigns_cross_feed_articles_and_collects_orphans_once() {
        let connection = setup_connection();
        for feed_id in ["f1", "f2", "f3"] {
            insert_feed(&connection, feed_id);
        }
        insert_article(&connection, "shared", "f1", 0);
        insert_mapping(&connection, "f1", "shared");
        insert_mapping(&connection, "f2", "shared");
        insert_article(&connection, "orphan", "f1", 0);
        insert_mapping(&connection, "f1", "orphan");
        insert_article(&connection, "kept-saved", "f1", 1);
        insert_mapping(&connection, "f1", "kept-saved");
        insert_article(&connection, "untouched", "f3", 0);
        insert_mapping(&connection, "f3", "untouched");

        let deleted = delete_feeds_with_articles(&connection, &["f1".to_string()])
            .expect("batch delete feed");

        assert_eq!(deleted, 1);
        assert!(!feed_exists(&connection, "f1"));
        assert_eq!(
            article_owner(&connection, "shared").as_deref(),
            Some("f2"),
            "cross-feed article should be reassigned to its remaining feed"
        );
        assert_eq!(
            article_owner(&connection, "orphan"),
            None,
            "unsaved orphan article should be garbage collected"
        );
        assert_eq!(
            article_owner(&connection, "kept-saved"),
            None,
            "articles still owned by the deleted feed cascade with it (articles.feed_id FK ON DELETE CASCADE)"
        );
        assert_eq!(
            article_owner(&connection, "untouched").as_deref(),
            Some("f3")
        );
    }

    #[test]
    fn batch_delete_multi_feed_sweeps_articles_mapped_only_inside_the_batch() {
        let connection = setup_connection();
        for feed_id in ["f1", "f2"] {
            insert_feed(&connection, feed_id);
        }
        insert_article(&connection, "inside-batch", "f1", 0);
        insert_mapping(&connection, "f1", "inside-batch");
        insert_mapping(&connection, "f2", "inside-batch");
        insert_article(&connection, "saved-inside-batch", "f1", 1);
        insert_mapping(&connection, "f1", "saved-inside-batch");
        insert_mapping(&connection, "f2", "saved-inside-batch");

        let deleted = delete_feeds_with_articles(
            &connection,
            &["f1".to_string(), "f2".to_string()],
        )
        .expect("batch delete feeds");

        assert_eq!(deleted, 2);
        assert_eq!(
            article_owner(&connection, "inside-batch"),
            None,
            "article mapped only to deleted feeds should be swept as orphan"
        );
        assert_eq!(
            article_owner(&connection, "saved-inside-batch"),
            None,
            "article whose whole mapping set was deleted cascades with its owner feed"
        );
    }

    #[test]
    fn batch_delete_with_no_ids_is_a_noop() {
        let connection = setup_connection();
        let deleted = delete_feeds_with_articles(&connection, &[]).expect("empty batch delete");
        assert_eq!(deleted, 0);
    }

    fn parse_update(json: &str) -> FeedUpdate {
        serde_json::from_str(json).expect("deserialize FeedUpdate")
    }

    #[test]
    fn feed_update_clearable_fields_distinguish_absent_null_and_value() {
        assert_eq!(parse_update(r#"{"emoji":null}"#).emoji, Some(None));
        assert_eq!(parse_update(r#"{}"#).emoji, None);
        assert_eq!(
            parse_update(r#"{"emoji":"x"}"#).emoji,
            Some(Some("x".to_string()))
        );

        let cleared = parse_update(
            r#"{"favicon":null,"faviconHasTransparency":null,"faviconDominantColor":null,
                "faviconBgLight":null,"faviconBgDark":null,"lastFailedFetchAt":null}"#,
        );
        assert_eq!(cleared.favicon, Some(None));
        assert_eq!(cleared.favicon_has_transparency, Some(None));
        assert_eq!(cleared.favicon_dominant_color, Some(None));
        assert_eq!(cleared.favicon_bg_light, Some(None));
        assert_eq!(cleared.favicon_bg_dark, Some(None));
        assert_eq!(cleared.last_failed_fetch_at, Some(None));
    }

    #[test]
    fn feed_update_null_still_means_unchanged_for_validator_fields() {
        // Callers pass `etag: networkResult.etag` where undefined means "unchanged";
        // a JSON null must not clear the stored validator.
        let update = parse_update(r#"{"etag":null,"lastModifiedHeader":null}"#);
        assert_eq!(update.etag, None);
        assert_eq!(update.last_modified_header, None);
    }

    #[test]
    fn update_feed_json_null_clears_favicon_and_emoji_columns() {
        let connection = setup_connection();
        insert_feed(&connection, "f1");
        update_feed(
            &connection,
            "f1",
            parse_update(
                r#"{"favicon":"data:image/png;base64,AA","faviconHasTransparency":true,
                    "faviconDominantColor":"red","faviconBgLight":"white","faviconBgDark":"black",
                    "emoji":"x","lastFailedFetchAt":"2026-01-02T00:00:00Z","etag":"\"v1\""}"#,
            ),
        )
        .expect("seed feed fields");

        update_feed(
            &connection,
            "f1",
            parse_update(
                r#"{"favicon":null,"faviconHasTransparency":null,"faviconDominantColor":null,
                    "faviconBgLight":null,"faviconBgDark":null,"emoji":null,
                    "lastFailedFetchAt":null,"etag":null}"#,
            ),
        )
        .expect("clear feed fields");

        type Row = (
            Option<String>,
            Option<i64>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        );
        let row: Row = connection
            .query_row(
                "SELECT favicon, favicon_has_transparency, favicon_dominant_color, favicon_bg_light,
                        favicon_bg_dark, emoji, last_failed_fetch_at, etag
                 FROM feeds WHERE id = 'f1'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                },
            )
            .expect("read feed row");
        assert_eq!(
            row,
            (None, None, None, None, None, None, None, Some("\"v1\"".to_string()))
        );
    }

    #[test]
    fn get_feed_favicons_returns_only_stored_rows_across_chunks() {
        let connection = setup_connection();
        let total = FAVICON_QUERY_CHUNK_SIZE + 3;
        let mut ids = Vec::with_capacity(total + 2);
        for index in 0..total {
            let id = format!("feed-{index}");
            insert_feed(&connection, &id);
            ids.push(id);
        }
        // Even rows get a favicon; odd rows stay empty (NULL) and one gets an empty string.
        for index in (0..total).step_by(2) {
            connection
                .execute(
                    "UPDATE feeds SET favicon = ?1, favicon_has_transparency = 1, favicon_bg_light = '#fff', favicon_bg_dark = '#000' WHERE id = ?2",
                    params![format!("data:image/png;base64,{index}"), format!("feed-{index}")],
                )
                .expect("store favicon");
        }
        connection
            .execute("UPDATE feeds SET favicon = '' WHERE id = 'feed-1'", [])
            .expect("store empty favicon");
        // Duplicates and unknown ids are tolerated.
        ids.push("feed-0".to_string());
        ids.push("missing".to_string());

        let favicons = get_feed_favicons(&connection, &ids).expect("favicons");
        let expected = (0..total).step_by(2).count();
        assert_eq!(favicons.len(), expected);
        let last = favicons
            .iter()
            .find(|row| row.id == format!("feed-{}", total - 1))
            .expect("row past first chunk");
        assert_eq!(last.favicon, format!("data:image/png;base64,{}", total - 1));
        assert_eq!(last.favicon_has_transparency, Some(true));
        assert_eq!(last.favicon_bg_light.as_deref(), Some("#fff"));
        assert_eq!(last.favicon_bg_dark.as_deref(), Some("#000"));
        assert!(favicons.iter().all(|row| row.id != "feed-1"));

        assert!(get_feed_favicons(&connection, &[]).expect("empty").is_empty());
    }
}
