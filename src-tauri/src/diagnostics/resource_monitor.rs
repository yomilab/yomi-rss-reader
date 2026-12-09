use super::{
    snapshot::{capture_full_performance_snapshot, SelfProcessSampler, FULL_SNAPSHOT_TTL},
    state::{DiagnosticsState, ResourceTotalsSnapshot},
};
use serde_json::json;
use std::{
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const ROUTINE_INTERVAL: Duration = Duration::from_secs(300);
const DIAGNOSTIC_INTERVAL: Duration = Duration::from_secs(30);
const LOG_COOLDOWN_MS: u64 = 15 * 60 * 1_000;

// Threshold alerts only cover metrics attributable to this app (the native
// process tree and disk space). WebKit XPC helpers are spawned by launchd, so
// the webkit/process-count totals are system-wide estimates that also count
// Safari, Mail, etc. — alerting on them produces false breaches.
const NATIVE_CPU_WARN: f64 = 120.0;
const NATIVE_CPU_ERROR: f64 = 200.0;
const NATIVE_MEMORY_WARN_MB: f64 = 1_000.0;
const NATIVE_MEMORY_ERROR_MB: f64 = 1_800.0;
const DISK_FREE_WARN_GB: f64 = 2.0;
const DISK_FREE_ERROR_GB: f64 = 1.0;

struct MonitorConfig {
    interval: Duration,
    full_inventory: bool,
}

impl MonitorConfig {
    fn new(stress: bool, debug: bool, override_ms: Option<&str>) -> Self {
        let full_inventory = stress || debug;
        let default_interval = if full_inventory {
            DIAGNOSTIC_INTERVAL
        } else {
            ROUTINE_INTERVAL
        };
        let interval = override_ms
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|value| *value > 0)
            .map(Duration::from_millis)
            .unwrap_or(default_interval);
        Self {
            interval,
            full_inventory,
        }
    }
}

pub fn start(state: Arc<DiagnosticsState>) {
    std::thread::spawn(move || {
        let config = MonitorConfig::new(
            super::diagnostics_flag("KIJI_E2E_WEBKIT_STRESS"),
            super::diagnostics_flag("KIJI_DIAGNOSTICS_DEBUG"),
            std::env::var("KIJI_RESOURCE_MONITOR_INTERVAL_MS")
                .ok()
                .as_deref(),
        );
        let mut sampler = SelfProcessSampler::default();
        let mut volume = VolumeSampler::new(state.logs_dir());
        let mut last_logged_at_by_metric = [0_u64; 3];
        loop {
            let snapshot = if config.full_inventory {
                capture_full_performance_snapshot(FULL_SNAPSHOT_TTL.min(config.interval))
            } else {
                sampler.capture()
            };
            let native_cpu_percent = snapshot
                .processes
                .iter()
                .filter(|process| process.process_type.starts_with("native"))
                .map(|process| process.cpu)
                .sum();
            let storage_free_gb = volume.free_gb();
            let line =
                format_resource_usage_line(&snapshot.timestamp, &snapshot.totals, storage_free_gb);
            let result = state
                .append_resource_usage_log(&snapshot.timestamp, line)
                .and_then(|()| {
                    check_thresholds(
                        &state,
                        &mut last_logged_at_by_metric,
                        native_cpu_percent,
                        snapshot.totals.native_memory_mb,
                        storage_free_gb,
                    )
                });
            if let Err(error) = result {
                eprintln!("[ResourceMonitor] Failed to capture resource snapshot: {error}");
            }
            std::thread::sleep(config.interval);
        }
    });
}

fn format_resource_usage_line(
    timestamp: &str,
    totals: &ResourceTotalsSnapshot,
    storage_free_gb: Option<f64>,
) -> String {
    // These metrics are non-negative. Adding positive zero clears the sign of
    // negative zero, including that of an empty floating-point sum.
    let total_cpu_percent = totals.cpu + 0.0;
    let total_memory_mb = totals.memory_mb + 0.0;
    let native_memory_mb = totals.native_memory_mb + 0.0;
    let webkit_memory_mb = totals.webkit_memory_mb + 0.0;
    let system_webkit_memory_mb = totals.system_webkit_memory_mb + 0.0;
    let attribution_confidence = &totals.attribution_confidence;
    let process_count = totals.process_count;
    format!(
        "[{timestamp}] cpu={total_cpu_percent:.2}% totalMemoryMb={total_memory_mb:.1} nativeMemoryMb={native_memory_mb:.1} webkitMemoryMb={webkit_memory_mb:.1} systemWebkitMemoryMb={system_webkit_memory_mb:.1} attributionConfidence={attribution_confidence} processCount={process_count} storageFreeGb={}\n",
        storage_free_gb
            .map(|value| format!("{:.2}", value + 0.0))
            .unwrap_or_else(|| "null".to_string())
    )
}

fn check_thresholds(
    state: &DiagnosticsState,
    last_logged_at_by_metric: &mut [u64; 3],
    native_cpu_percent: f64,
    native_memory_mb: f64,
    storage_free_gb: Option<f64>,
) -> Result<(), String> {
    let now_ms = now_ms();
    maybe_log_breach(
        state,
        last_logged_at_by_metric,
        0,
        "nativeCpu",
        native_cpu_percent,
        NATIVE_CPU_WARN,
        NATIVE_CPU_ERROR,
        now_ms,
    )?;
    maybe_log_breach(
        state,
        last_logged_at_by_metric,
        1,
        "nativeMemoryMb",
        native_memory_mb,
        NATIVE_MEMORY_WARN_MB,
        NATIVE_MEMORY_ERROR_MB,
        now_ms,
    )?;
    if let Some(free_gb) = storage_free_gb {
        maybe_log_breach_low(
            state,
            last_logged_at_by_metric,
            2,
            "diskFreeGb",
            free_gb,
            DISK_FREE_WARN_GB,
            DISK_FREE_ERROR_GB,
            now_ms,
        )?;
    }

    Ok(())
}

fn maybe_log_breach(
    state: &DiagnosticsState,
    last_logged_at_by_metric: &mut [u64],
    index: usize,
    metric: &str,
    value: f64,
    warn_threshold: f64,
    error_threshold: f64,
    now_ms: u64,
) -> Result<(), String> {
    let severity = if value >= error_threshold {
        "error"
    } else if value >= warn_threshold {
        "warn"
    } else {
        return Ok(());
    };

    if now_ms.saturating_sub(last_logged_at_by_metric[index]) < LOG_COOLDOWN_MS {
        return Ok(());
    }

    last_logged_at_by_metric[index] = now_ms;
    state.log_internal(json!({
        "level": severity,
        "process": "native",
        "category": "ResourceMonitor",
        "event": "resource-threshold-breach",
        "message": format!("Resource threshold breached for {metric}"),
        "context": {
            "metric": metric,
            "value": value,
            "severity": severity,
        },
    }))
}

fn maybe_log_breach_low(
    state: &DiagnosticsState,
    last_logged_at_by_metric: &mut [u64],
    index: usize,
    metric: &str,
    value: f64,
    warn_threshold: f64,
    error_threshold: f64,
    now_ms: u64,
) -> Result<(), String> {
    let severity = if value <= error_threshold {
        "error"
    } else if value <= warn_threshold {
        "warn"
    } else {
        return Ok(());
    };

    if now_ms.saturating_sub(last_logged_at_by_metric[index]) < LOG_COOLDOWN_MS {
        return Ok(());
    }

    last_logged_at_by_metric[index] = now_ms;
    state.log_internal(json!({
        "level": severity,
        "process": "native",
        "category": "ResourceMonitor",
        "event": "resource-threshold-breach",
        "message": format!("Resource threshold breached for {metric}"),
        "context": {
            "metric": metric,
            "value": value,
            "severity": severity,
        },
    }))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

const BYTES_PER_GIB: f64 = 1024.0 * 1024.0 * 1024.0;

#[cfg(target_os = "macos")]
struct VolumeSampler(Option<std::ffi::CString>);

#[cfg(target_os = "macos")]
impl VolumeSampler {
    fn new(path: &Path) -> Self {
        use std::os::unix::ffi::OsStrExt;
        Self(std::ffi::CString::new(path.as_os_str().as_bytes()).ok())
    }

    fn free_gb(&mut self) -> Option<f64> {
        let path = self.0.as_ref()?;
        let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
        if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
            return None;
        }
        let stats = unsafe { stats.assume_init() };
        Some(stats.f_bavail as f64 * stats.f_frsize as f64 / BYTES_PER_GIB)
    }
}

#[cfg(not(target_os = "macos"))]
struct VolumeSampler(Option<sysinfo::Disk>);

#[cfg(not(target_os = "macos"))]
impl VolumeSampler {
    fn new(path: &Path) -> Self {
        let disks = Vec::from(sysinfo::Disks::new_with_refreshed_list());
        let closest_mount = disks
            .iter()
            .enumerate()
            .filter(|(_, disk)| path.starts_with(disk.mount_point()))
            .max_by_key(|(_, disk)| disk.mount_point().components().count())
            .map(|(index, _)| index)
            .unwrap_or(0);
        Self(disks.into_iter().nth(closest_mount))
    }

    fn free_gb(&mut self) -> Option<f64> {
        let disk = self.0.as_mut()?;
        disk.refresh()
            .then(|| disk.available_space() as f64 / BYTES_PER_GIB)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routine_uses_five_minute_self_only_sampling_with_fast_opt_ins() {
        let routine = MonitorConfig::new(false, false, None);
        assert_eq!(routine.interval, Duration::from_secs(300));
        assert!(!routine.full_inventory);

        for (stress, debug) in [(true, false), (false, true)] {
            let diagnostic = MonitorConfig::new(stress, debug, None);
            assert_eq!(diagnostic.interval, Duration::from_secs(30));
            assert!(diagnostic.full_inventory);
        }
        let override_config = MonitorConfig::new(false, false, Some("750"));
        assert_eq!(override_config.interval, Duration::from_millis(750));
        assert!(!override_config.full_inventory);
        assert_eq!(
            MonitorConfig::new(false, false, Some("0")).interval,
            ROUTINE_INTERVAL
        );
    }

    #[test]
    fn formats_resource_usage_in_analyzer_order_without_negative_zero() {
        let totals = ResourceTotalsSnapshot {
            cpu: -0.0,
            memory_mb: 123.4,
            native_memory_mb: 123.4,
            webkit_memory_mb: -0.0,
            system_webkit_memory_mb: -0.0,
            attribution_confidence: "native-only".into(),
            process_count: 1,
        };
        assert_eq!(
            format_resource_usage_line("2026-05-28T00:00:00.000Z", &totals, Some(-0.0)),
            "[2026-05-28T00:00:00.000Z] cpu=0.00% totalMemoryMb=123.4 nativeMemoryMb=123.4 webkitMemoryMb=0.0 systemWebkitMemoryMb=0.0 attributionConfidence=native-only processCount=1 storageFreeGb=0.00\n",
        );
    }
}
