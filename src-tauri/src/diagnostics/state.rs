use chrono::{NaiveDate, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::{
    collections::VecDeque,
    fmt::Write as _,
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Write as _},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime},
};
use tauri::Manager;

// Keep enough days for the multi-day memory soak without requiring manual export every night.
const LOG_RETENTION_DAYS: u64 = 7;
const MAX_RECENT_ENTRIES: usize = 500;
const MAX_RECENT_BYTES: usize = 512 * 1024;
const MAX_RECENT_PAYLOAD_BYTES: usize = 32 * 1024;
const LOG_QUEUE_CAPACITY: usize = 256;
const LOG_FLUSH_DELAY: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntryInput {
    pub level: String,
    pub process: String,
    pub category: String,
    pub message: String,
    pub event: Option<String>,
    pub context: Option<JsonValue>,
    pub error: Option<JsonValue>,
    pub timestamp: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub timestamp: String,
    pub level: String,
    pub process: String,
    pub category: String,
    pub message: String,
    pub event: Option<String>,
    pub context: Option<JsonValue>,
    pub error: Option<JsonValue>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ProcessSnapshot {
    pub pid: u32,
    pub name: String,
    #[serde(rename = "type")]
    pub process_type: String,
    pub cpu: f64,
    #[serde(rename = "mem")]
    pub memory_mb: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceTotalsSnapshot {
    pub cpu: f64,
    pub memory_mb: f64,
    pub native_memory_mb: f64,
    /// App-owned WebKit helpers only (parent-chain related to this process).
    pub webkit_memory_mb: f64,
    /// System-wide WebKit estimate (Safari/Mail/etc.). Never use as a soak gate.
    pub system_webkit_memory_mb: f64,
    pub process_count: usize,
    pub attribution_confidence: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MainProcessSnapshot {
    pub pid: u32,
    pub rss_mb: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub physical_footprint_mb: Option<f64>,
    pub heap_used_mb: f64,
    pub heap_total_mb: f64,
    pub external_mb: f64,
    pub handles: u32,
    pub requests: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerformanceSnapshot {
    pub timestamp: String,
    pub processes: Vec<ProcessSnapshot>,
    pub totals: ResourceTotalsSnapshot,
    pub main: MainProcessSnapshot,
}

pub struct DiagnosticsState {
    logs_dir: PathBuf,
    recent_entries: Arc<Mutex<RecentEntries>>,
    writer: Mutex<LogWriterHandle>,
}

impl DiagnosticsState {
    pub fn load(app: &tauri::AppHandle) -> Result<Self, String> {
        let logs_dir = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("Failed to resolve app data directory: {error}"))?
            .join("logs");
        Self::start_writer(
            logs_dir,
            super::diagnostics_flag("KIJI_DIAGNOSTICS_DEBUG_MIRROR"),
        )
    }

    fn start_writer(logs_dir: PathBuf, mirror_debug: bool) -> Result<Self, String> {
        fs::create_dir_all(&logs_dir)
            .map_err(|error| format!("Failed to create logs directory: {error}"))?;
        let recent_entries = Arc::new(Mutex::new(RecentEntries::default()));
        let (sender, receiver) = mpsc::sync_channel(LOG_QUEUE_CAPACITY);
        let writer_recent_entries = Arc::clone(&recent_entries);
        let writer_dir = logs_dir.clone();
        let worker = thread::Builder::new()
            .name("diagnostics-log-writer".into())
            .spawn(move || {
                LogWriter::new(writer_dir, mirror_debug, writer_recent_entries).run(receiver)
            })
            .map_err(|error| format!("Failed to start diagnostics log writer: {error}"))?;
        Ok(Self {
            logs_dir,
            recent_entries,
            writer: Mutex::new(LogWriterHandle {
                sender: Some(sender),
                worker: Some(worker),
            }),
        })
    }

    pub(crate) fn logs_dir(&self) -> &Path {
        &self.logs_dir
    }

    fn logs_path(&self) -> String {
        self.logs_dir.to_string_lossy().to_string()
    }

    pub fn log(&self, entry_input: LogEntryInput) -> Result<(), String> {
        let entry = normalize_log_entry(entry_input)?;
        let urgent = is_urgent(&entry);
        self.enqueue(LogWrite::Entry(entry), urgent)
    }

    pub(crate) fn log_internal(&self, payload: JsonValue) -> Result<(), String> {
        self.log(LogEntryInput {
            level: payload
                .get("level")
                .and_then(JsonValue::as_str)
                .unwrap_or("info")
                .to_string(),
            process: payload
                .get("process")
                .and_then(JsonValue::as_str)
                .unwrap_or("native")
                .to_string(),
            category: payload
                .get("category")
                .and_then(JsonValue::as_str)
                .unwrap_or("Diagnostics")
                .to_string(),
            message: payload
                .get("message")
                .and_then(JsonValue::as_str)
                .unwrap_or("Diagnostics event")
                .to_string(),
            event: payload
                .get("event")
                .and_then(JsonValue::as_str)
                .map(str::to_string),
            context: payload.get("context").cloned(),
            error: payload.get("error").cloned(),
            timestamp: None,
        })
    }

    pub(crate) fn append_resource_usage_log(
        &self,
        timestamp: &str,
        line: String,
    ) -> Result<(), String> {
        self.enqueue(
            LogWrite::ResourceUsage {
                date: log_date(timestamp).to_string(),
                line,
            },
            true,
        )
    }

    fn enqueue(&self, message: LogWrite, reliable: bool) -> Result<(), String> {
        let writer = self
            .writer
            .lock()
            .map_err(|_| "Failed to lock diagnostics log writer.")?;
        let sender = writer
            .sender
            .as_ref()
            .ok_or("Diagnostics log writer has stopped.")?;
        if reliable {
            return sender.send(message).map_err(|error| error.to_string());
        }
        match sender.try_send(message) {
            Ok(()) | Err(mpsc::TrySendError::Full(_)) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }

    /// A barrier for entries already queued. Call from a blocking worker.
    pub(crate) fn flush_logs(&self) -> Result<(), String> {
        let (reply, result) = mpsc::channel();
        self.enqueue(LogWrite::Flush(reply), true)?;
        result.recv().map_err(|error| error.to_string())?
    }

    /// Close submissions, then wait for the writer to drain and flush before exit.
    pub(crate) fn shutdown_logging(&self) -> Result<(), String> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| "Failed to lock diagnostics log writer.")?;
        drop(writer.sender.take());
        if let Some(worker) = writer.worker.take() {
            return worker
                .join()
                .map_err(|_| "Diagnostics log writer panicked.".to_string())?;
        }
        Ok(())
    }

    pub fn recent_entries(&self) -> Result<Vec<LogEntry>, String> {
        let entries = self
            .recent_entries
            .lock()
            .map_err(|_| "Failed to lock diagnostics recent entries.")?
            .entries
            .clone();
        entries
            .iter()
            .map(|entry| serde_json::from_slice(entry).map_err(|error| error.to_string()))
            .collect()
    }
}

impl Drop for DiagnosticsState {
    fn drop(&mut self) {
        let _ = self.shutdown_logging();
    }
}

#[derive(Default)]
struct RecentEntries {
    entries: VecDeque<Box<[u8]>>,
    bytes: usize,
}

impl RecentEntries {
    fn push(&mut self, entry: Box<[u8]>) {
        if entry.len() > MAX_RECENT_BYTES {
            return;
        }
        while self.entries.len() >= MAX_RECENT_ENTRIES
            || self.bytes + entry.len() > MAX_RECENT_BYTES
        {
            self.bytes -= self
                .entries
                .pop_front()
                .expect("recent entry budget exceeded")
                .len();
        }
        self.bytes += entry.len();
        self.entries.push_back(entry);
    }
}

enum LogWrite {
    Entry(LogEntry),
    ResourceUsage { date: String, line: String },
    Flush(mpsc::Sender<Result<(), String>>),
}

struct LogWriterHandle {
    sender: Option<mpsc::SyncSender<LogWrite>>,
    worker: Option<JoinHandle<Result<(), String>>>,
}

#[derive(Default)]
struct LogStream {
    file: Option<(String, BufWriter<File>)>,
}

impl LogStream {
    fn append(&mut self, logs_dir: &Path, prefix: &str, date: &str, line: &str) -> io::Result<()> {
        if self
            .file
            .as_ref()
            .is_none_or(|(open_date, _)| open_date != date)
        {
            self.flush()?;
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(logs_dir.join(format!("{prefix}-{date}.log")))?;
            self.file = Some((date.to_string(), BufWriter::new(file)));
        }
        self.file
            .as_mut()
            .expect("log file is open")
            .1
            .write_all(line.as_bytes())
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Some((_, file)) = &mut self.file {
            file.flush()?;
        }
        Ok(())
    }
}

struct LogWriter {
    logs_dir: PathBuf,
    mirror_debug: bool,
    recent_entries: Arc<Mutex<RecentEntries>>,
    app: LogStream,
    debug: LogStream,
    error: LogStream,
    resource_usage: LogStream,
    last_cleanup_date: Option<NaiveDate>,
    first_io_error: Option<String>,
}

impl LogWriter {
    fn new(
        logs_dir: PathBuf,
        mirror_debug: bool,
        recent_entries: Arc<Mutex<RecentEntries>>,
    ) -> Self {
        Self {
            logs_dir,
            mirror_debug,
            recent_entries,
            app: LogStream::default(),
            debug: LogStream::default(),
            error: LogStream::default(),
            resource_usage: LogStream::default(),
            last_cleanup_date: None,
            first_io_error: None,
        }
    }

    fn run(mut self, receiver: mpsc::Receiver<LogWrite>) -> Result<(), String> {
        self.cleanup_on_new_day();
        let mut flush_at: Option<Instant> = None;
        loop {
            let message = if let Some(deadline) = flush_at {
                let remaining = deadline.saturating_duration_since(Instant::now());
                // Flush even under a steady stream of small writes. An empty,
                // flushed queue waits without a timer.
                if remaining.is_zero() {
                    self.flush();
                    flush_at = None;
                    continue;
                }
                match receiver.recv_timeout(remaining) {
                    Ok(message) => message,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            } else {
                let Ok(message) = receiver.recv() else { break };
                message
            };

            self.cleanup_on_new_day();
            match message {
                LogWrite::Entry(entry) => {
                    let urgent = is_urgent(&entry);
                    self.append_entry(entry);
                    if urgent {
                        self.flush();
                        flush_at = None;
                    } else {
                        flush_at.get_or_insert_with(|| Instant::now() + LOG_FLUSH_DELAY);
                    }
                }
                LogWrite::ResourceUsage { date, line } => {
                    let result = self
                        .resource_usage
                        .append(&self.logs_dir, "resource-usage", &date, &line)
                        .and_then(|()| self.resource_usage.flush());
                    self.record_io_result(result);
                }
                LogWrite::Flush(reply) => {
                    self.flush();
                    flush_at = None;
                    let _ = reply.send(self.io_status());
                }
            }
        }
        self.flush();
        self.io_status()
    }

    fn append_entry(&mut self, mut entry: LogEntry) {
        let line = format_entry(&mut entry);
        let date = log_date(&entry.timestamp);
        if entry.level != "debug" {
            let result = self.app.append(&self.logs_dir, "app", date, &line);
            self.record_io_result(result);
        }
        if is_urgent(&entry) {
            let result = self.error.append(&self.logs_dir, "error", date, &line);
            self.record_io_result(result);
        }
        if entry.level == "debug" || self.mirror_debug {
            let result = self.debug.append(&self.logs_dir, "debug", date, &line);
            self.record_io_result(result);
        }

        // Keep encoded entries so the byte budget accounts for the retained
        // payload without keeping large JSON allocations alive.
        if let Ok(encoded) = serde_json::to_vec(&entry) {
            if let Ok(mut recent) = self.recent_entries.lock() {
                recent.push(encoded.into_boxed_slice());
            }
        }
    }

    fn flush(&mut self) {
        for result in [
            self.app.flush(),
            self.error.flush(),
            self.debug.flush(),
            self.resource_usage.flush(),
        ] {
            self.record_io_result(result);
        }
    }

    fn record_io_result(&mut self, result: io::Result<()>) {
        if let Err(error) = result {
            if self.first_io_error.is_none() {
                let message = format!("Failed to persist diagnostics log: {error}");
                eprintln!("[Yomi Reader] {message}");
                self.first_io_error = Some(message);
            }
        }
    }

    fn io_status(&self) -> Result<(), String> {
        self.first_io_error.clone().map_or(Ok(()), Err)
    }

    fn cleanup_on_new_day(&mut self) {
        let today = Utc::now().date_naive();
        if self.last_cleanup_date != Some(today) {
            if self.last_cleanup_date.is_some() {
                self.flush();
                // Release old handles before pruning so a late entry cannot
                // append to a file that was unlinked during rotation.
                for stream in [
                    &mut self.app,
                    &mut self.error,
                    &mut self.debug,
                    &mut self.resource_usage,
                ] {
                    stream.file = None;
                }
            }
            self.last_cleanup_date = Some(today);
            if let Err(error) = cleanup_old_logs(&self.logs_dir) {
                eprintln!("[Yomi Reader] Log cleanup failed: {error}");
            }
        }
    }
}

#[tauri::command]
pub async fn diagnostics_log_write_entry(
    entry: LogEntryInput,
    state: tauri::State<'_, Arc<DiagnosticsState>>,
) -> Result<(), String> {
    if matches!(entry.level.as_str(), "warn" | "error") {
        // Reliable submissions can wait for queue space. Keep that wait off
        // both Tauri's event loop and its async runtime workers.
        let state = Arc::clone(state.inner());
        return tauri::async_runtime::spawn_blocking(move || state.log(entry))
            .await
            .map_err(|error| error.to_string())?;
    }
    state.log(entry)
}

#[tauri::command]
pub fn diagnostics_log_get_path(
    state: tauri::State<'_, std::sync::Arc<DiagnosticsState>>,
) -> Result<String, String> {
    Ok(state.logs_path())
}

pub fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn normalize_log_entry(entry: LogEntryInput) -> Result<LogEntry, String> {
    match entry.level.as_str() {
        "debug" | "info" | "warn" | "error" => {}
        level => return Err(format!("Unsupported log level: {level}")),
    }
    if entry.category.trim().is_empty() {
        return Err("Log category cannot be empty.".to_string());
    }
    if entry.message.trim().is_empty() {
        return Err("Log message cannot be empty.".to_string());
    }

    Ok(LogEntry {
        timestamp: entry.timestamp.unwrap_or_else(timestamp),
        level: entry.level,
        process: entry.process,
        category: entry.category,
        message: entry.message,
        event: entry.event,
        context: entry.context,
        error: entry.error,
    })
}

fn is_urgent(entry: &LogEntry) -> bool {
    matches!(entry.level.as_str(), "warn" | "error")
}

fn log_date(timestamp: &str) -> &str {
    timestamp
        .get(..10)
        .filter(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok())
        .unwrap_or("unknown")
}

fn format_entry(entry: &mut LogEntry) -> String {
    let mut line = format!(
        "[{}] [{}] [{}] [{}]",
        entry.timestamp,
        entry.level.to_uppercase(),
        entry.process,
        entry.category
    );
    if let Some(event) = &entry.event {
        write!(line, " [{event}]").expect("writing to a string cannot fail");
    }
    writeln!(line, " {}", entry.message).expect("writing to a string cannot fail");

    for (label, payload) in [("context", &mut entry.context), ("error", &mut entry.error)] {
        if let Some(value) = payload {
            let start = line.len();
            writeln!(line, "{label}={value}").expect("writing to a string cannot fail");
            let original_bytes = line.len() - start - label.len() - 2; // '=' and newline
            if original_bytes > MAX_RECENT_PAYLOAD_BYTES {
                *value = serde_json::json!({ "truncated": true, "originalBytes": original_bytes });
            }
        }
    }
    line
}

fn cleanup_old_logs(logs_dir: &Path) -> Result<(), String> {
    let threshold = SystemTime::now()
        .checked_sub(Duration::from_secs(LOG_RETENTION_DAYS * 24 * 60 * 60))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    for entry in fs::read_dir(logs_dir).map_err(|error| format!("Failed to read logs: {error}"))? {
        let entry = entry.map_err(|error| format!("Failed to inspect log entry: {error}"))?;
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("log") {
            continue;
        }
        let metadata = entry
            .metadata()
            .map_err(|error| format!("Failed to read log metadata: {error}"))?;
        let modified = metadata.modified().unwrap_or(SystemTime::now());
        if modified < threshold {
            let _ = fs::remove_file(path);
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DATE: &str = "2026-05-28";

    struct TestLogs(PathBuf);

    impl TestLogs {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("kiji-logs-{}", uuid::Uuid::new_v4())))
        }

        fn stream(&self, prefix: &str) -> PathBuf {
            self.0.join(format!("{prefix}-{DATE}.log"))
        }
    }

    impl Drop for TestLogs {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn entry(level: &str, message: &str) -> LogEntryInput {
        LogEntryInput {
            level: level.to_string(),
            process: "renderer".to_string(),
            category: "Test".to_string(),
            message: message.to_string(),
            event: Some("unit".to_string()),
            context: Some(serde_json::json!({ "id": 1 })),
            error: None,
            timestamp: Some(format!("{DATE}T00:00:00.000Z")),
        }
    }

    #[test]
    fn routes_info_debug_and_warning_to_their_streams() {
        let logs = TestLogs::new();
        let state = DiagnosticsState::start_writer(logs.0.clone(), false).unwrap();
        state.log(entry("info", "Session started")).unwrap();
        state.flush_logs().unwrap();
        assert_eq!(fs::read_to_string(logs.stream("app")).unwrap(), format!(
            "[{DATE}T00:00:00.000Z] [INFO] [renderer] [Test] [unit] Session started\ncontext={{\"id\":1}}\n"
        ));
        assert!(!logs.stream("debug").exists());

        state.log(entry("debug", "Debug detail")).unwrap();
        state.log(entry("warn", "Warning detail")).unwrap();
        state.flush_logs().unwrap();
        let app = fs::read_to_string(logs.stream("app")).unwrap();
        assert!(!app.contains("Debug detail"));
        assert!(app.contains("Warning detail"));
        assert!(fs::read_to_string(logs.stream("error"))
            .unwrap()
            .contains("Warning detail"));
        let debug = fs::read_to_string(logs.stream("debug")).unwrap();
        assert!(debug.contains("Debug detail"));
        assert!(!debug.contains("Session started") && !debug.contains("Warning detail"));
    }

    #[test]
    fn bounds_recent_entries_by_bytes_and_count() {
        let mut recent = RecentEntries::default();
        for _ in 0..MAX_RECENT_ENTRIES + 1 {
            recent.push(vec![0; 1].into_boxed_slice());
        }
        assert_eq!(recent.entries.len(), MAX_RECENT_ENTRIES);
        let bytes = MAX_RECENT_BYTES / 2 + 1;
        recent.push(vec![1; bytes].into_boxed_slice());
        recent.push(vec![2; bytes].into_boxed_slice());
        assert_eq!(recent.entries.len(), 1);
        assert_eq!(recent.bytes, bytes);
        assert_eq!(recent.entries[0][0], 2);
    }

    #[test]
    fn flush_and_shutdown_persist_queued_entries_and_bound_recent_payloads() {
        let logs = TestLogs::new();
        let state = DiagnosticsState::start_writer(logs.0.clone(), true).unwrap();
        let mut large = entry("info", "Large diagnostics payload");
        let payload = "a".repeat(MAX_RECENT_PAYLOAD_BYTES + 1);
        large.context = Some(serde_json::json!({ "detail": &payload }));
        large.error = Some(serde_json::json!(&payload));
        state.log(large).unwrap();
        state.flush_logs().unwrap();
        let written = fs::read_to_string(logs.stream("app")).unwrap();
        assert!(written.contains(&payload));
        assert_eq!(fs::read_to_string(logs.stream("debug")).unwrap(), written);
        let recent = state.recent_entries().unwrap();
        assert_eq!(recent[0].context.as_ref().unwrap()["truncated"], true);
        assert_eq!(recent[0].error.as_ref().unwrap()["truncated"], true);

        state.log(entry("info", "Queued before quit")).unwrap();
        state.shutdown_logging().unwrap();
        assert!(fs::read_to_string(logs.stream("app"))
            .unwrap()
            .contains("Queued before quit"));
        assert!(state.log(entry("info", "After quit")).is_err());
    }

    #[test]
    fn normalizes_valid_log_entry() {
        let entry = normalize_log_entry(LogEntryInput {
            level: "error".to_string(),
            process: "renderer".to_string(),
            category: "Test".to_string(),
            message: "Something failed".to_string(),
            event: Some("unit".to_string()),
            context: Some(serde_json::json!({ "id": 1 })),
            error: None,
            timestamp: None,
        })
        .expect("entry is valid");

        assert_eq!(entry.level, "error");
        assert_eq!(entry.category, "Test");
        assert!(entry.timestamp.contains('T'));
    }

    #[test]
    fn rejects_invalid_log_entry() {
        let error = normalize_log_entry(LogEntryInput {
            level: "trace".to_string(),
            process: "renderer".to_string(),
            category: "Test".to_string(),
            message: "Something failed".to_string(),
            event: None,
            context: None,
            error: None,
            timestamp: None,
        })
        .expect_err("trace is unsupported");

        assert!(error.contains("Unsupported log level"));
    }
}
