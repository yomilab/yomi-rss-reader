use crate::db::feeds::{get_feeds_for_execution_by_ids, FeedForExecution};
use crate::db::{list_scheduler_feed_entries, with_savepoint, DbState};
use crate::diagnostics::robustness::{record, record_many, RobustnessCounter};
use crate::feeds::store_fetched_feed_content;
use crate::net::{
    feed_body_hard_cap_bytes, feed_request_cancelled_error, fetch_with_cache,
    is_feed_request_cancelled, FeedFetchWithCacheRequest,
};
use crate::scheduler::run_plan::{
    boosts_to_map, create_scheduler_run_plan, scheduler_feed_entry_from_scheduler_row,
};
use crate::scheduler::types::{
    FeedPriorityEntry, SchedulerNativeCycleCompletePayload, SchedulerNativeCycleFeedBatchPayload,
    SchedulerNativeCycleFeedPayload, SchedulerNativeCycleFeedResult,
    SchedulerNativeCyclePreviewRequest, SchedulerNativeCyclePreviewResponse,
    SchedulerNativeCycleStartPayload, SCHEDULER_NATIVE_CYCLE_COMPLETE_EVENT,
    SCHEDULER_NATIVE_CYCLE_FEED_EVENT, SCHEDULER_NATIVE_CYCLE_START_EVENT,
};
use crate::scheduler::webview_delivery::emit_scheduler_payload_to_main_webview;
use futures_util::stream::{FuturesUnordered, StreamExt};
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::sync::{mpsc, watch, Semaphore, SemaphorePermit};

const DEFAULT_NATIVE_CYCLE_CONCURRENCY: usize = 3;
const MAX_NATIVE_CYCLE_CONCURRENCY: usize = 8;
const PROGRESS_BATCH_SIZE: usize = 16;
const PROGRESS_BATCH_DELAY: Duration = Duration::from_millis(350);
const MEMORY_RECLAIM_INTERVAL: Duration = Duration::from_secs(60);
// Three maximum-size bodies can run at default concurrency. Reserve before
// the HTTP deadline starts so download slots never deadlock on partial bodies.
const ACTIVE_BODY_BUDGET_BYTES: u32 = 96 * 1024 * 1024;
static ACTIVE_BODY_BUDGET: Semaphore = Semaphore::const_new(ACTIVE_BODY_BUDGET_BYTES as usize);

static ACTIVE_CYCLES: Lazy<Mutex<HashMap<String, watch::Sender<bool>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Stop new feeds and interrupt in-flight downloads, including budget waits.
#[tauri::command(rename_all = "camelCase")]
pub fn scheduler_cancel_native_cycle(cycle_id: String) -> Result<(), String> {
    let cycles = ACTIVE_CYCLES
        .lock()
        .map_err(|_| "Failed to lock native cycle registry.".to_string())?;
    if let Some(cancel) = cycles.get(&cycle_id) {
        cancel.send_replace(true);
    }
    Ok(())
}

struct CycleRegistryGuard(Option<String>);

impl Drop for CycleRegistryGuard {
    fn drop(&mut self) {
        if let Some(cycle_id) = &self.0 {
            if let Ok(mut cycles) = ACTIVE_CYCLES.lock() {
                cycles.remove(cycle_id);
            }
        }
    }
}

fn register_cycle(cycle_id: &str) -> Result<watch::Receiver<bool>, String> {
    let mut cycles = ACTIVE_CYCLES
        .lock()
        .map_err(|_| "Failed to lock native cycle registry.".to_string())?;
    if cycles.contains_key(cycle_id) {
        return Err("Native cycle is already running.".to_string());
    }
    let (cancel, receiver) = watch::channel(false);
    cycles.insert(cycle_id.to_string(), cancel);
    Ok(receiver)
}

fn is_cycle_cancelled(cancellation: Option<&watch::Receiver<bool>>) -> bool {
    cancellation.is_some_and(|receiver| *receiver.borrow())
}

fn is_background_cycle(request: &SchedulerNativeCyclePreviewRequest) -> bool {
    let cycle_id = request.cycle_id.as_deref().unwrap_or_default();
    !cycle_id.starts_with("fg-")
        && request
            .background
            .unwrap_or_else(|| cycle_id.starts_with("native-"))
}

pub async fn preview_native_refresh_cycle(
    app: &AppHandle,
    db: &DbState,
    request: SchedulerNativeCyclePreviewRequest,
) -> Result<SchedulerNativeCyclePreviewResponse, String> {
    let now_ms = request.now_ms.unwrap_or_else(current_time_ms);
    let background = is_background_cycle(&request);
    let options = request.options.unwrap_or_default();
    let boosts = boosts_to_map(request.boosts);
    let execute = request.execute.unwrap_or(false);
    let concurrency = request
        .concurrency
        .unwrap_or(DEFAULT_NATIVE_CYCLE_CONCURRENCY)
        .clamp(1, MAX_NATIVE_CYCLE_CONCURRENCY);
    let cycle_id = request.cycle_id;
    let cancellation = if execute {
        cycle_id.as_deref().map(register_cycle).transpose()?
    } else {
        None
    };
    let _cycle_guard = CycleRegistryGuard(if execute { cycle_id.clone() } else { None });

    let entries = db
        .read(|connection| {
            let rows = list_scheduler_feed_entries(connection)?;
            Ok(rows
                .iter()
                .map(scheduler_feed_entry_from_scheduler_row)
                .collect::<Vec<_>>())
        })
        .await?;

    let plan = create_scheduler_run_plan(&entries, entries.len(), &boosts, now_ms, &options);

    drop(entries);
    let queued_count = request
        .max_feeds
        .unwrap_or(usize::MAX)
        .min(plan.prioritized.len());
    let prioritized = &plan.prioritized[..queued_count];
    if execute && queued_count > 0 {
        emit_scheduler_payload_to_main_webview(
            app,
            SCHEDULER_NATIVE_CYCLE_START_EVENT,
            &SchedulerNativeCycleStartPayload {
                queued_count,
                feed_ids: prioritized
                    .iter()
                    .map(|entry| entry.entry.feed_id.clone())
                    .collect(),
                cycle_id: cycle_id.clone(),
            },
            "Scheduler",
        );
    }

    let mut feed_results = Vec::new();
    let mut changed_feeds = 0usize;
    let mut not_modified_feeds = 0usize;
    let mut failed_feeds = 0usize;
    let mut inserted_articles = 0i64;
    let mut cancelled = false;

    if execute && queued_count > 0 {
        let force_refresh_feed_ids: HashSet<String> = options
            .force_refresh_feed_ids
            .unwrap_or_default()
            .into_iter()
            .collect();
        let (progress_sender, progress_worker) = if background {
            let (sender, receiver) = mpsc::unbounded_channel();
            let app = app.clone();
            let cycle_id = cycle_id.clone();
            let worker =
                tauri::async_runtime::spawn(batch_background_progress(receiver, move |feeds| {
                    emit_scheduler_payload_to_main_webview(
                        &app,
                        SCHEDULER_NATIVE_CYCLE_FEED_EVENT,
                        &SchedulerNativeCycleFeedBatchPayload {
                            feeds,
                            cycle_id: cycle_id.as_deref(),
                        },
                        "Scheduler",
                    );
                }));
            (Some(sender), Some(worker))
        } else {
            (None, None)
        };

        let window = drive_feed_window(
            prioritized,
            concurrency,
            || is_cycle_cancelled(cancellation.as_ref()),
            |batch| {
                let batch_ids: Vec<String> = batch
                    .iter()
                    .map(|entry| entry.entry.feed_id.clone())
                    .collect();
                async move {
                    let feeds_by_id = db
                        .read(move |connection| {
                            get_feeds_for_execution_by_ids(connection, &batch_ids)
                        })
                        .await?;
                    Ok(resolve_chunk_feeds(batch, feeds_by_id))
                }
            },
            |_entry, feed: FeedForExecution| {
                let force_refresh = force_refresh_feed_ids.contains(&feed.id);
                let request_id = cycle_id.as_ref().map(|id| format!("{id}:{}", feed.id));
                refresh_single_feed_native(
                    db,
                    feed,
                    force_refresh,
                    request_id,
                    cancellation.clone(),
                )
            },
            |entry, result| {
                let feed_result = result_for_feed(&entry.entry.feed_id, result);
                match feed_result.status.as_str() {
                    "changed" => changed_feeds += 1,
                    "not-modified" => not_modified_feeds += 1,
                    "failed" => failed_feeds += 1,
                    _ => {}
                }
                inserted_articles += feed_result.inserted_count.unwrap_or_default();

                if let Some(sender) = &progress_sender {
                    let _ = sender.send(feed_result.clone());
                } else {
                    // Foreground must reveal its first rows before any slower
                    // feed in the window or a background flush timer settles.
                    emit_scheduler_payload_to_main_webview(
                        app,
                        SCHEDULER_NATIVE_CYCLE_FEED_EVENT,
                        &SchedulerNativeCycleFeedPayload {
                            feed: &feed_result,
                            cycle_id: cycle_id.clone(),
                            request_id: cycle_id
                                .as_ref()
                                .map(|id| format!("{id}:{}", feed_result.feed_id)),
                        },
                        "Scheduler",
                    );
                }
                feed_results.push(feed_result);
            },
        )
        .await;

        drop(progress_sender);
        if let Some(worker) = progress_worker {
            let _ = worker.await;
            schedule_cycle_memory_reclamation(db.clone());
        }
        cancelled = window? || is_cycle_cancelled(cancellation.as_ref());

        emit_scheduler_payload_to_main_webview(
            app,
            SCHEDULER_NATIVE_CYCLE_COMPLETE_EVENT,
            &SchedulerNativeCycleCompletePayload {
                queued_count,
                changed_feeds,
                not_modified_feeds,
                failed_feeds,
                inserted_articles,
                cycle_id: cycle_id.clone(),
                cancelled: Some(cancelled),
            },
            "Scheduler",
        );
    }

    Ok(SchedulerNativeCyclePreviewResponse {
        plan: (!execute).then_some(plan),
        queued_count,
        executed_feed_count: feed_results.len(),
        changed_feeds,
        not_modified_feeds,
        failed_feeds,
        inserted_articles,
        feed_results,
        cancelled: Some(cancelled),
        cycle_id,
    })
}

/// Runs `run` for every planned entry with at most `concurrency` feeds in
/// flight, starting the next feed as soon as any slot frees up. Feed rows are
/// looked up in batches of `concurrency` only when the window needs them (one
/// read per batch, rows still fresh at start time). `is_cancelled` is checked
/// before every lookup and feed start; `on_settled` runs as each feed
/// finishes. A lookup error stops new work, drains the in-flight feeds (so
/// their request registrations clean up), then returns the error. In-flight
/// feeds are not polled during a batch lookup; that read is one indexed query.
/// Returns `true` when cancellation stopped the window before every feed ran.
async fn drive_feed_window<'a, E, F, R, LookupFut, RunFut>(
    entries: &'a [E],
    concurrency: usize,
    is_cancelled: impl Fn() -> bool,
    mut lookup: impl FnMut(&'a [E]) -> LookupFut,
    mut run: impl FnMut(&'a E, F) -> RunFut,
    mut on_settled: impl FnMut(&'a E, R),
) -> Result<bool, String>
where
    LookupFut: Future<Output = Result<Vec<(&'a E, F)>, String>>,
    RunFut: Future<Output = R>,
{
    let concurrency = concurrency.max(1);
    let mut next_batch_start = 0usize;
    let mut ready: VecDeque<(&'a E, F)> = VecDeque::new();
    let mut in_flight = FuturesUnordered::new();
    let mut cancelled = false;
    let mut lookup_error: Option<String> = None;

    loop {
        while lookup_error.is_none() && !cancelled && in_flight.len() < concurrency {
            if ready.is_empty() && next_batch_start >= entries.len() {
                break;
            }
            if is_cancelled() {
                cancelled = true;
                break;
            }
            if let Some((entry, feed)) = ready.pop_front() {
                let task = run(entry, feed);
                in_flight.push(async move { (entry, task.await) });
                continue;
            }

            let batch_end = (next_batch_start + concurrency).min(entries.len());
            let batch = &entries[next_batch_start..batch_end];
            next_batch_start = batch_end;
            match lookup(batch).await {
                Ok(resolved) => ready.extend(resolved),
                Err(error) => lookup_error = Some(error),
            }
        }

        match in_flight.next().await {
            Some((entry, result)) => on_settled(entry, result),
            None => break,
        }
    }

    match lookup_error {
        Some(error) => Err(error),
        None => Ok(cancelled),
    }
}

async fn batch_background_progress(
    mut receiver: mpsc::UnboundedReceiver<SchedulerNativeCycleFeedResult>,
    mut emit: impl FnMut(Vec<SchedulerNativeCycleFeedResult>),
) {
    while let Some(first) = receiver.recv().await {
        let deadline = tokio::time::Instant::now() + PROGRESS_BATCH_DELAY;
        let mut feeds = Vec::with_capacity(PROGRESS_BATCH_SIZE);
        feeds.push(first);
        while feeds.len() < PROGRESS_BATCH_SIZE {
            match tokio::time::timeout_at(deadline, receiver.recv()).await {
                Ok(Some(feed)) => feeds.push(feed),
                _ => break,
            }
        }
        emit(feeds);
    }
}

fn schedule_cycle_memory_reclamation(db: DbState) {
    static LAST_RUN: Mutex<Option<Instant>> = Mutex::new(None);
    let Ok(mut last_run) = LAST_RUN.lock() else {
        return;
    };
    let now = Instant::now();
    if last_run.is_some_and(|last| now.duration_since(last) < MEMORY_RECLAIM_INTERVAL) {
        return;
    }
    *last_run = Some(now);

    tauri::async_runtime::spawn_blocking(move || {
        let _ = db.with_writer(|connection| {
            connection
                .execute_batch("PRAGMA shrink_memory")
                .map_err(|error| error.to_string())
        });
        #[cfg(target_os = "macos")]
        {
            unsafe extern "C" {
                fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
            }
            // SAFETY: A null zone asks the system allocator to relieve all zones.
            unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
        }
    });
}

struct NativeFeedRefreshOutcome {
    not_modified: bool,
    inserted_count: i64,
    article_count: Option<i64>,
    unread_count: Option<i64>,
}

fn result_for_feed(
    feed_id: &str,
    result: Result<NativeFeedRefreshOutcome, String>,
) -> SchedulerNativeCycleFeedResult {
    match result {
        Ok(outcome) => SchedulerNativeCycleFeedResult {
            feed_id: feed_id.to_string(),
            status: if outcome.not_modified {
                "not-modified"
            } else {
                "changed"
            }
            .to_string(),
            inserted_count: Some(outcome.inserted_count),
            article_count: outcome.article_count,
            unread_count: outcome.unread_count,
            error: None,
        },
        Err(error) => SchedulerNativeCycleFeedResult {
            feed_id: feed_id.to_string(),
            status: if is_feed_request_cancelled(&error) {
                "cancelled"
            } else {
                "failed"
            }
            .to_string(),
            inserted_count: None,
            article_count: None,
            unread_count: None,
            error: Some(error),
        },
    }
}

async fn reserve_body_budget(
    semaphore: &Semaphore,
    budget: u32,
    body_limit: u64,
) -> Result<SemaphorePermit<'_>, String> {
    // A user-configured cap larger than the budget can run exclusively.
    let permits = body_limit.min(u64::from(budget)) as u32;
    semaphore
        .acquire_many(permits)
        .await
        .map_err(|_| feed_request_cancelled_error())
}

async fn refresh_single_feed_native(
    db: &DbState,
    feed: FeedForExecution,
    force_refresh: bool,
    request_id: Option<String>,
    mut cancellation: Option<watch::Receiver<bool>>,
) -> Result<NativeFeedRefreshOutcome, String> {
    let (etag, last_modified) = conditional_headers(&feed, force_refresh);
    let download = async {
        let permit = reserve_body_budget(
            &ACTIVE_BODY_BUDGET,
            ACTIVE_BODY_BUDGET_BYTES,
            feed_body_hard_cap_bytes(),
        )
        .await?;
        let network = fetch_with_cache(FeedFetchWithCacheRequest {
            url: feed.url.clone(),
            request_id,
            etag,
            last_modified,
            timeout: None,
        })
        .await?;
        Ok::<_, String>((network, permit))
    };
    let network = if let Some(receiver) = &mut cancellation {
        tokio::select! {
            biased;
            _ = receiver.wait_for(|cancelled| *cancelled) => Err(feed_request_cancelled_error()),
            result = download => result,
        }
    } else {
        download.await
    };

    let stored = match network {
        Ok((network, _permit)) => store_fetched_feed_content(db, &feed, network).await,
        Err(error) => Err(error),
    };
    let stored = match stored {
        Ok(stored) => stored,
        Err(error) => {
            let error = if is_cycle_cancelled(cancellation.as_ref()) {
                feed_request_cancelled_error()
            } else {
                error
            };
            if classify_fetch_error(&error) && !record_feed_failure(db, feed, cancellation).await? {
                record(RobustnessCounter::FetchCancelledNotRecorded);
                return Err(feed_request_cancelled_error());
            }
            return Err(error);
        }
    };

    Ok(NativeFeedRefreshOutcome {
        not_modified: stored.not_modified,
        inserted_count: stored.inserted_count,
        article_count: stored.counts.map(|counts| counts.0),
        unread_count: stored.counts.map(|counts| counts.1),
    })
}

/// Pairs each planned entry with its current feed row, dropping entries whose
/// feed no longer exists.
fn resolve_chunk_feeds<'a>(
    chunk: &'a [FeedPriorityEntry],
    mut feeds_by_id: HashMap<String, FeedForExecution>,
) -> Vec<(&'a FeedPriorityEntry, FeedForExecution)> {
    let resolved: Vec<_> = chunk
        .iter()
        .filter_map(|entry| match feeds_by_id.remove(&entry.entry.feed_id) {
            Some(feed) => Some((entry, feed)),
            None => {
                eprintln!(
                    "[Scheduler] Skipping feed missing at execution time: {}",
                    entry.entry.feed_id
                );
                None
            }
        })
        .collect();
    record_many(
        RobustnessCounter::ChunkFeedsSkippedMissing,
        (chunk.len() - resolved.len()) as u64,
    );
    resolved
}

/// Decides whether a fetch error counts as a feed failure, recording the
/// cancel-not-failure invariant when it does not.
fn classify_fetch_error(error: &str) -> bool {
    let should_record = should_record_feed_failure(error);
    if !should_record {
        record(RobustnessCounter::FetchCancelledNotRecorded);
    }
    should_record
}

/// Fetch errors are `FeedCommandError` JSON; a `FEED_REQUEST_CANCELLED` code
/// means the cycle was cancelled, not that the feed failed.
fn should_record_feed_failure(error: &str) -> bool {
    !is_feed_request_cancelled(error)
}

async fn record_feed_failure(
    db: &DbState,
    feed: FeedForExecution,
    cancellation: Option<watch::Receiver<bool>>,
) -> Result<bool, String> {
    db.write(move |connection| {
        if is_cycle_cancelled(cancellation.as_ref()) {
            return Ok(false);
        }
        with_savepoint(connection, "record_feed_failure", |connection| {
            connection
                .execute(
                    "UPDATE feeds
                 SET consecutive_failures = COALESCE(consecutive_failures, 0) + 1,
                     last_failed_fetch_at = ?1
                 WHERE id = ?2 AND url = ?3 AND last_fetched IS ?4
                   AND last_failed_fetch_at IS ?5 AND COALESCE(consecutive_failures, 0) = ?6",
                    rusqlite::params![
                        current_time_rfc3339(),
                        feed.id,
                        feed.url,
                        feed.last_fetched,
                        feed.last_failed_fetch_at,
                        feed.consecutive_failures,
                    ],
                )
                .map_err(|error| format!("Failed to record feed refresh failure: {error}"))?;
            Ok(true)
        })
    })
    .await
}

fn current_time_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn current_time_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Selects conditional GET headers for a native feed fetch. A forced refresh
/// strips `etag` / `last_modified` so the server returns 200 with a full body
/// instead of a 304 Not Modified.
fn conditional_headers(
    feed: &FeedForExecution,
    force_refresh: bool,
) -> (Option<String>, Option<String>) {
    if force_refresh {
        (None, None)
    } else {
        (feed.etag.clone(), feed.last_modified_header.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::SchedulerFeedRow;

    fn feed_with_headers(etag: Option<&str>, last_modified: Option<&str>) -> FeedForExecution {
        FeedForExecution {
            id: "feed-1".to_string(),
            title: "Test".to_string(),
            url: "https://example.com/feed.xml".to_string(),
            last_fetched: None,
            last_failed_fetch_at: None,
            unread_count: 0,
            article_count: 0,
            etag: etag.map(str::to_string),
            last_modified_header: last_modified.map(str::to_string),
            last_body_hash: None,
            update_frequency_score: 0.0,
            consecutive_failures: 0,
        }
    }

    #[test]
    fn clamps_native_cycle_concurrency_bounds() {
        assert_eq!(0usize.clamp(1, MAX_NATIVE_CYCLE_CONCURRENCY), 1);
        assert_eq!(
            99usize.clamp(1, MAX_NATIVE_CYCLE_CONCURRENCY),
            MAX_NATIVE_CYCLE_CONCURRENCY
        );
    }

    #[test]
    fn execution_lookup_never_reads_favicon_or_image_columns() {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        use rusqlite::Connection;

        let mut connection = Connection::open_in_memory().unwrap();
        crate::db::run_migrations(&mut connection).unwrap();
        connection.execute_batch(
            "INSERT INTO feeds (id, title, url, created_at, favicon, image, last_body_hash, article_count, unread_count)
             VALUES ('feed', 'Feed', 'https://example.com/rss', '2026-01-01',
                     zeroblob(2000000), zeroblob(2000000), 'v1:seed', 5, 2);",
        ).unwrap();
        connection
            .authorizer(Some(|context: AuthContext<'_>| match context.action {
                AuthAction::Read {
                    table_name: "feeds",
                    column_name: "favicon" | "image",
                } => Authorization::Deny,
                _ => Authorization::Allow,
            }))
            .unwrap();

        let feeds =
            get_feeds_for_execution_by_ids(&connection, &["feed".into(), "gone".into()]).unwrap();
        assert_eq!(feeds.len(), 1);
        let feed = &feeds["feed"];
        assert_eq!((feed.article_count, feed.unread_count), (5, 2));
        assert_eq!(feed.last_body_hash.as_deref(), Some("v1:seed"));
    }

    #[test]
    fn progress_and_cycle_result_serialize_committed_counts() {
        let result = result_for_feed(
            "feed",
            Ok(NativeFeedRefreshOutcome {
                not_modified: false,
                inserted_count: 2,
                article_count: Some(5),
                unread_count: Some(0),
            }),
        );
        let foreground = serde_json::to_value(SchedulerNativeCycleFeedPayload {
            feed: &result,
            cycle_id: Some("fg-1".into()),
            request_id: Some("fg-1:feed".into()),
        })
        .unwrap();
        let background = serde_json::to_value(SchedulerNativeCycleFeedBatchPayload {
            feeds: vec![result.clone()],
            cycle_id: Some("native-1"),
        })
        .unwrap();
        for payload in [
            &foreground,
            &background["feeds"][0],
            &serde_json::to_value(result).unwrap(),
        ] {
            assert_eq!(payload["articleCount"], 5);
            assert_eq!(payload["unreadCount"], 0);
            assert_eq!(payload["insertedCount"], 2);
        }
    }

    #[tokio::test]
    async fn cancelled_refresh_does_not_touch_feed_backoff() {
        let mut connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::run_migrations(&mut connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO feeds (id, title, url, created_at, consecutive_failures)
             VALUES ('feed-1', 'Feed', 'invalid URL', '2026-01-01', 2);",
            )
            .unwrap();
        let feeds = get_feeds_for_execution_by_ids(&connection, &["feed-1".into()]).unwrap();
        let db = DbState::for_tests(connection);
        let (_cancel, cancellation) = watch::channel(true);

        let result = refresh_single_feed_native(
            &db,
            feeds["feed-1"].clone(),
            false,
            None,
            Some(cancellation),
        )
        .await;
        let error = result.err().expect("cancelled before download");
        assert_eq!(result_for_feed("feed-1", Err(error)).status, "cancelled");
        db.with_writer(|connection| {
            let backoff: (i64, Option<String>) = connection.query_row(
                "SELECT consecutive_failures, last_failed_fetch_at FROM feeds WHERE id = 'feed-1'",
                [], |row| Ok((row.get(0)?, row.get(1)?)),
            ).unwrap();
            assert_eq!(backoff, (2, None));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn foreground_requests_keep_immediate_progress() {
        let request = |cycle_id, background| {
            serde_json::from_value(serde_json::json!({
                "cycleId": cycle_id, "background": background, "boosts": [],
            }))
            .unwrap()
        };
        assert!(!is_background_cycle(&request(Some("fg-1"), true)));
        assert!(!is_background_cycle(&request(None, false)));
        assert!(is_background_cycle(&request(Some("native-1"), true)));
    }

    #[tokio::test]
    async fn background_progress_coalesces_many_feeds_and_flushes_the_tail() {
        let (sender, receiver) = mpsc::unbounded_channel();
        for index in 0..PROGRESS_BATCH_SIZE * 2 + 1 {
            sender
                .send(result_for_feed(
                    &index.to_string(),
                    Err(feed_request_cancelled_error()),
                ))
                .unwrap();
        }
        drop(sender);
        let mut batches = Vec::new();
        batch_background_progress(receiver, |feeds| batches.push(feeds)).await;
        assert_eq!(
            batches.iter().map(Vec::len).collect::<Vec<_>>(),
            vec![PROGRESS_BATCH_SIZE, PROGRESS_BATCH_SIZE, 1]
        );
        assert!(batches
            .iter()
            .flatten()
            .all(|feed| feed.status == "cancelled"));
    }

    #[tokio::test]
    async fn background_progress_flushes_without_waiting_for_the_cycle_end() {
        let (sender, receiver) = mpsc::unbounded_channel();
        let (emit, mut emitted) = mpsc::unbounded_channel();
        let worker = tokio::spawn(batch_background_progress(receiver, move |feeds| {
            emit.send(feeds).unwrap();
        }));
        sender
            .send(result_for_feed("fast", Err("network down".into())))
            .unwrap();
        let batch = tokio::time::timeout(Duration::from_secs(2), emitted.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(batch[0].feed_id, "fast");
        drop(sender);
        worker.await.unwrap();
    }

    #[tokio::test]
    async fn oversized_budget_reservation_gets_an_exclusive_turn_after_other_bodies() {
        let budget = Semaphore::new(4);
        let first = reserve_body_budget(&budget, 4, 1).await.unwrap();
        let large = reserve_body_budget(&budget, 4, 6);
        tokio::pin!(large);
        tokio::select! {
            biased;
            _ = &mut large => panic!("large body must wait for available permits"),
            _ = tokio::task::yield_now() => {}
        }
        drop(first);
        let _exclusive = tokio::time::timeout(Duration::from_secs(1), large)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(budget.available_permits(), 0);
    }

    #[test]
    fn conditional_headers_passthrough_when_not_forced() {
        let feed = feed_with_headers(Some("\"abc\""), Some("Wed, 30 Jun 2026 02:00:00 GMT"));
        let (etag, last_modified) = conditional_headers(&feed, false);
        assert_eq!(etag.as_deref(), Some("\"abc\""));
        assert_eq!(
            last_modified.as_deref(),
            Some("Wed, 30 Jun 2026 02:00:00 GMT")
        );
    }

    #[test]
    fn conditional_headers_stripped_when_forced() {
        let feed = feed_with_headers(Some("\"abc\""), Some("Wed, 30 Jun 2026 02:00:00 GMT"));
        let (etag, last_modified) = conditional_headers(&feed, true);
        assert!(etag.is_none());
        assert!(last_modified.is_none());
    }

    #[test]
    fn conditional_headers_none_when_feed_has_none() {
        let feed = feed_with_headers(None, None);
        let (etag, last_modified) = conditional_headers(&feed, false);
        assert!(etag.is_none());
        assert!(last_modified.is_none());
    }

    #[test]
    fn scheduler_feed_row_maps_to_entry_fields() {
        let row = SchedulerFeedRow {
            id: "f1".to_string(),
            title: "Title".to_string(),
            url: "https://example.com/rss".to_string(),
            last_fetched: Some("2026-06-30T02:00:00.000Z".to_string()),
            last_failed_fetch_at: None,
            sort_order: 3,
            update_frequency_score: 1.5,
            consecutive_failures: 2,
        };
        let entry = scheduler_feed_entry_from_scheduler_row(&row);
        assert_eq!(entry.feed_id, "f1");
        assert_eq!(entry.feed_url, "https://example.com/rss");
        assert_eq!(entry.feed_title, "Title");
        assert_eq!(entry.sort_order, 3);
        assert_eq!(entry.update_frequency_score, 1.5);
        assert_eq!(entry.consecutive_failures, 2);
        assert!(entry.last_fetched_ms.is_some());
        assert!(entry.last_failed_fetch_at_ms.is_none());
    }

    #[test]
    fn cancelled_fetch_does_not_record_feed_failure() {
        let cancelled = r#"{"code":"FEED_REQUEST_CANCELLED","message":"Feed request was cancelled."}"#;
        assert!(!should_record_feed_failure(cancelled));
    }

    #[test]
    fn cancelled_fetch_records_cancel_counter_only() {
        use crate::diagnostics::robustness::snapshot;
        let cancelled = r#"{"code":"FEED_REQUEST_CANCELLED","message":"Feed request was cancelled."}"#;
        let before = snapshot().fetch_cancelled_not_recorded;
        assert!(!classify_fetch_error(cancelled));
        assert!(!classify_fetch_error(cancelled));
        let after_cancel = snapshot().fetch_cancelled_not_recorded;
        assert!(
            after_cancel >= before + 2,
            "each cancelled fetch must bump FetchCancelledNotRecorded"
        );
        assert!(classify_fetch_error(r#"{"code":"FEED_HTTP_STATUS"}"#));
    }

    #[test]
    fn other_fetch_errors_record_feed_failure() {
        let http = r#"{"code":"FEED_HTTP_STATUS","message":"HTTP request failed with status 404 Not Found.","httpStatus":404}"#;
        assert!(should_record_feed_failure(http));
        assert!(should_record_feed_failure("Feed request was cancelled."));
        assert!(should_record_feed_failure(""));
    }

    fn priority_entry(feed_id: &str) -> FeedPriorityEntry {
        let row = SchedulerFeedRow {
            id: feed_id.to_string(),
            title: "Title".to_string(),
            url: "https://example.com/rss".to_string(),
            last_fetched: None,
            last_failed_fetch_at: None,
            sort_order: 0,
            update_frequency_score: 0.0,
            consecutive_failures: 0,
        };
        FeedPriorityEntry {
            entry: scheduler_feed_entry_from_scheduler_row(&row),
            score: 0.0,
        }
    }

    #[test]
    fn resolve_chunk_feeds_skips_feeds_deleted_after_planning() {
        let chunk = vec![
            priority_entry("feed-1"),
            priority_entry("deleted"),
            priority_entry("feed-3"),
        ];
        let mut feeds_by_id = HashMap::new();
        for id in ["feed-1", "feed-3"] {
            let mut feed = feed_with_headers(None, None);
            feed.id = id.to_string();
            feeds_by_id.insert(id.to_string(), feed);
        }

        let resolved = resolve_chunk_feeds(&chunk, feeds_by_id);
        let ids: Vec<_> = resolved
            .iter()
            .map(|(entry, feed)| (entry.entry.feed_id.as_str(), feed.id.as_str()))
            .collect();
        assert_eq!(ids, vec![("feed-1", "feed-1"), ("feed-3", "feed-3")]);
    }

    #[test]
    fn resolve_chunk_feeds_records_skipped_missing_count() {
        use crate::diagnostics::robustness::snapshot;
        let chunk = vec![
            priority_entry("gone-1"),
            priority_entry("feed-1"),
            priority_entry("gone-2"),
        ];
        let mut feeds_by_id = HashMap::new();
        feeds_by_id.insert("feed-1".to_string(), feed_with_headers(None, None));

        let before = snapshot().chunk_feeds_skipped_missing;
        let resolved = resolve_chunk_feeds(&chunk, feeds_by_id);
        let after = snapshot().chunk_feeds_skipped_missing;
        assert_eq!(resolved.len(), 1);
        assert!(
            after >= before + 2,
            "two missing feeds must add 2 to ChunkFeedsSkippedMissing"
        );
    }

    // --- drive_feed_window ---------------------------------------------------

    use std::cell::{Cell, RefCell};
    use std::sync::Arc;
    use tokio::sync::Notify;

    async fn resolve_all<'a>(batch: &'a [&'static str]) -> Result<Vec<(&'a &'static str, ())>, String> {
        Ok(batch.iter().map(|id| (id, ())).collect())
    }

    #[tokio::test]
    async fn window_starts_next_feed_while_a_slow_feed_is_still_running() {
        // concurrency 2: "slow" only finishes after "d" settled. Lock-step
        // chunks would wait on "slow" before starting "c"/"d" and never finish.
        let ids = ["slow", "b", "c", "d"];
        let release_slow = Arc::new(Notify::new());
        let settled = RefCell::new(Vec::new());

        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            drive_feed_window(
                &ids,
                2,
                || false,
                resolve_all,
                |id, ()| {
                    let release_slow = Arc::clone(&release_slow);
                    let id = *id;
                    async move {
                        if id == "slow" {
                            release_slow.notified().await;
                        } else {
                            tokio::task::yield_now().await;
                        }
                        id
                    }
                },
                |_, id| {
                    settled.borrow_mut().push(id);
                    if id == "d" {
                        release_slow.notify_one();
                    }
                },
            ),
        )
        .await
        .expect("sliding window must not wait for the slowest feed");

        assert_eq!(outcome, Ok(false));
        assert_eq!(*settled.borrow(), vec!["b", "c", "d", "slow"]);
    }

    #[tokio::test]
    async fn window_never_exceeds_concurrency() {
        let ids: Vec<&'static str> = vec!["a", "b", "c", "d", "e", "f", "g"];
        let running = Cell::new(0usize);
        let max_running = Cell::new(0usize);
        let settled = Cell::new(0usize);

        let outcome = drive_feed_window(
            &ids,
            3,
            || false,
            resolve_all,
            |_, ()| {
                running.set(running.get() + 1);
                max_running.set(max_running.get().max(running.get()));
                async {
                    tokio::task::yield_now().await;
                }
            },
            |_, ()| {
                running.set(running.get() - 1);
                settled.set(settled.get() + 1);
            },
        )
        .await;

        assert_eq!(outcome, Ok(false));
        assert_eq!(settled.get(), ids.len());
        assert_eq!(max_running.get(), 3);
    }

    #[tokio::test]
    async fn window_stops_starting_feeds_after_cancel_and_drains_in_flight() {
        let ids = ["a", "b", "c", "d", "e"];
        let cancelled = Cell::new(false);
        let started = RefCell::new(Vec::new());
        let settled = RefCell::new(Vec::new());

        let outcome = drive_feed_window(
            &ids,
            2,
            || cancelled.get(),
            resolve_all,
            |id, ()| {
                started.borrow_mut().push(*id);
                let id = *id;
                async move {
                    tokio::task::yield_now().await;
                    id
                }
            },
            |_, id| {
                settled.borrow_mut().push(id);
                cancelled.set(true);
            },
        )
        .await;

        assert_eq!(outcome, Ok(true));
        assert_eq!(*started.borrow(), vec!["a", "b"]);
        assert_eq!(settled.borrow().len(), 2, "in-flight feeds still settle after cancel");
    }

    #[tokio::test]
    async fn window_looks_up_rows_in_concurrency_sized_batches_and_skips_missing() {
        let ids = ["a", "gone", "c", "d", "e"];
        let lookups = RefCell::new(Vec::new());
        let ran = RefCell::new(Vec::new());

        let outcome = drive_feed_window(
            &ids,
            2,
            || false,
            |batch: &[&'static str]| {
                lookups.borrow_mut().push(batch.len());
                let resolved: Vec<_> = batch
                    .iter()
                    .filter(|id| **id != "gone")
                    .map(|id| (id, ()))
                    .collect();
                async move { Ok(resolved) }
            },
            |id, ()| {
                ran.borrow_mut().push(*id);
                async {}
            },
            |_, ()| {},
        )
        .await;

        assert_eq!(outcome, Ok(false));
        assert_eq!(*lookups.borrow(), vec![2, 2, 1]);
        assert_eq!(*ran.borrow(), vec!["a", "c", "d", "e"]);
    }

    #[tokio::test]
    async fn window_lookup_error_drains_in_flight_then_returns_error() {
        let ids = ["a", "b", "c", "d"];
        let lookup_calls = Cell::new(0usize);
        let settled = RefCell::new(Vec::new());

        let outcome = drive_feed_window(
            &ids,
            2,
            || false,
            |batch: &[&'static str]| {
                lookup_calls.set(lookup_calls.get() + 1);
                let result = if lookup_calls.get() == 1 {
                    Ok(batch.iter().map(|id| (id, ())).collect())
                } else {
                    Err("db read failed".to_string())
                };
                async move { result }
            },
            |id, ()| {
                let id = *id;
                async move {
                    tokio::task::yield_now().await;
                    id
                }
            },
            |_, id| settled.borrow_mut().push(id),
        )
        .await;

        assert_eq!(outcome, Err("db read failed".to_string()));
        let mut settled = settled.into_inner();
        settled.sort_unstable();
        assert_eq!(settled, vec!["a", "b"]);
        assert_eq!(lookup_calls.get(), 2);
    }

    #[tokio::test]
    async fn window_with_no_entries_does_nothing() {
        let ids: [&'static str; 0] = [];
        let outcome = drive_feed_window(
            &ids,
            4,
            || false,
            resolve_all,
            |_, ()| async {},
            |_, ()| panic!("no feed should settle"),
        )
        .await;
        assert_eq!(outcome, Ok(false));
    }
}
