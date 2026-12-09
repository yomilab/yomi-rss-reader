use super::state::{
    timestamp, MainProcessSnapshot, PerformanceSnapshot, ProcessSnapshot, ResourceTotalsSnapshot,
};
use std::{
    collections::HashSet,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use sysinfo::{Pid, Process, ProcessesToUpdate, System};

pub(crate) const FULL_SNAPSHOT_TTL: Duration = Duration::from_secs(15);

static SELF_PROCESS: LazyLock<Mutex<SelfProcessSampler>> = LazyLock::new(Mutex::default);
static FULL_SNAPSHOT: LazyLock<Mutex<FullSnapshotCache>> = LazyLock::new(Mutex::default);

#[tauri::command]
pub async fn diagnostics_performance_snapshot(
    full: Option<bool>,
) -> Result<PerformanceSnapshot, String> {
    if full == Some(true) {
        return tauri::async_runtime::spawn_blocking(|| {
            capture_full_performance_snapshot(FULL_SNAPSHOT_TTL)
        })
        .await
        .map_err(|error| format!("Failed to capture performance snapshot: {error}"));
    }

    Ok(capture_lightweight_performance_snapshot())
}

#[derive(Default)]
pub(crate) struct SelfProcessSampler {
    #[cfg(target_os = "macos")]
    previous: Option<(Instant, u64)>,
    #[cfg(not(target_os = "macos"))]
    system: System,
}

#[derive(Default)]
struct SelfProcessUsage {
    rss_mb: f64,
    physical_footprint_mb: Option<f64>,
    cpu: f64,
}

impl SelfProcessSampler {
    #[cfg(target_os = "macos")]
    fn sample(&mut self) -> Option<SelfProcessUsage> {
        let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v4>::uninit();
        // proc_pid_rusage fills the V4 buffer on success.
        let result = unsafe {
            libc::proc_pid_rusage(
                libc::getpid(),
                libc::RUSAGE_INFO_V4,
                usage.as_mut_ptr().cast(),
            )
        };
        if result != 0 {
            return None;
        }
        let usage = unsafe { usage.assume_init() };
        let now = Instant::now();
        let ticks = usage.ri_user_time.saturating_add(usage.ri_system_time);
        let cpu = match self.previous.replace((now, ticks)) {
            Some((previous_at, previous_ticks)) if now > previous_at => {
                let elapsed_ns = now.duration_since(previous_at).as_secs_f64() * 1e9;
                let cpu_ns = ticks.saturating_sub(previous_ticks) as f64 * mach_ns_per_tick();
                round_one_decimal(cpu_ns / elapsed_ns * 100.0)
            }
            _ => 0.0,
        };
        Some(SelfProcessUsage {
            rss_mb: bytes_to_mb(usage.ri_resident_size),
            physical_footprint_mb: Some(bytes_to_mb(usage.ri_phys_footprint)),
            cpu,
        })
    }

    #[cfg(not(target_os = "macos"))]
    fn sample(&mut self) -> Option<SelfProcessUsage> {
        use sysinfo::ProcessRefreshKind;

        let pid = Pid::from_u32(std::process::id());
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing()
                .with_memory()
                .with_cpu()
                .without_tasks(),
        );
        self.system.process(pid).map(|process| SelfProcessUsage {
            rss_mb: bytes_to_mb(process.memory()),
            physical_footprint_mb: None,
            cpu: round_one_decimal(f64::from(process.cpu_usage())),
        })
    }

    pub(crate) fn capture(&mut self) -> PerformanceSnapshot {
        let usage = self.sample().unwrap_or_default();
        let pid = std::process::id();
        let processes = vec![ProcessSnapshot {
            pid,
            name: env!("CARGO_PKG_NAME").to_string(),
            process_type: "native".to_string(),
            cpu: usage.cpu,
            memory_mb: usage.rss_mb,
        }];
        PerformanceSnapshot {
            timestamp: timestamp(),
            totals: resource_totals(&processes),
            processes,
            main: main_process_snapshot(pid, usage.rss_mb, usage.physical_footprint_mb),
        }
    }
}

#[cfg(target_os = "macos")]
#[allow(deprecated)] // Use the existing libc binding for the Mach timebase.
fn mach_ns_per_tick() -> f64 {
    static NS_PER_TICK: std::sync::OnceLock<f64> = std::sync::OnceLock::new();
    *NS_PER_TICK.get_or_init(|| {
        let mut timebase = libc::mach_timebase_info { numer: 0, denom: 0 };
        if unsafe { libc::mach_timebase_info(&mut timebase) } == 0 && timebase.denom != 0 {
            f64::from(timebase.numer) / f64::from(timebase.denom)
        } else {
            0.0
        }
    })
}

pub(crate) fn capture_lightweight_performance_snapshot() -> PerformanceSnapshot {
    SELF_PROCESS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .capture()
}

#[derive(Default)]
struct FullSnapshotCache {
    system: System,
    latest: Option<(Instant, PerformanceSnapshot)>,
}

impl FullSnapshotCache {
    fn capture(&mut self, now: Instant, ttl: Duration) -> PerformanceSnapshot {
        if let Some((sampled_at, snapshot)) = &self.latest {
            if now.saturating_duration_since(*sampled_at) < ttl {
                return snapshot.clone();
            }
        }
        let snapshot = capture_process_inventory(&mut self.system);
        self.latest = Some((Instant::now(), snapshot.clone()));
        snapshot
    }
}

/// Call only from a background or blocking worker. The lock coalesces
/// simultaneous requests and preserves sysinfo's CPU sampling baseline.
pub(crate) fn capture_full_performance_snapshot(ttl: Duration) -> PerformanceSnapshot {
    let mut cache = FULL_SNAPSHOT
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    cache.capture(Instant::now(), ttl)
}

fn main_process_snapshot(
    pid: u32,
    rss_mb: f64,
    physical_footprint_mb: Option<f64>,
) -> MainProcessSnapshot {
    MainProcessSnapshot {
        pid,
        rss_mb,
        physical_footprint_mb,
        heap_used_mb: 0.0,
        heap_total_mb: 0.0,
        external_mb: 0.0,
        handles: 0,
        requests: 0,
    }
}

fn capture_process_inventory(system: &mut System) -> PerformanceSnapshot {
    let pid = std::process::id();
    let current_pid = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::All, true);

    let current_process = system.process(current_pid);
    let rss_mb = current_process
        .map(|process| bytes_to_mb(process.memory()))
        .unwrap_or(0.0);
    let related_native_pids = collect_related_native_pids(system, current_pid);
    let mut processes = system
        .processes()
        .iter()
        .filter_map(|(process_pid, process)| {
            process_snapshot_for(*process_pid, process, current_pid, &related_native_pids)
        })
        .collect::<Vec<_>>();
    processes.sort_by_key(|process| (process.process_type.clone(), process.pid));

    let totals = resource_totals(&processes);
    let physical_footprint_mb = capture_lightweight_performance_snapshot()
        .main
        .physical_footprint_mb;

    PerformanceSnapshot {
        timestamp: timestamp(),
        processes,
        totals,
        main: main_process_snapshot(pid, rss_mb, physical_footprint_mb),
    }
}

fn process_snapshot_for(
    pid: Pid,
    process: &Process,
    current_pid: Pid,
    related_native_pids: &HashSet<Pid>,
) -> Option<ProcessSnapshot> {
    let name = process_name(process);
    let command = process_command(process);
    let process_type = if pid == current_pid {
        "native".to_string()
    } else if related_native_pids.contains(&pid) {
        if let Some(webkit_type) = classify_webkit_process(&name, &command) {
            // Child/helper WebKit processes are app-owned.
            format!("app-{webkit_type}")
        } else {
            "native-helper".to_string()
        }
    } else if let Some(webkit_type) = classify_webkit_process(&name, &command) {
        // Unrelated WebKit (Safari/Mail/etc.) — tracked separately, never as app-owned.
        format!("system-{webkit_type}")
    } else {
        return None;
    };

    Some(ProcessSnapshot {
        pid: pid.as_u32(),
        name,
        process_type,
        cpu: round_one_decimal(f64::from(process.cpu_usage())),
        memory_mb: bytes_to_mb(process.memory()),
    })
}

fn collect_related_native_pids(system: &System, current_pid: Pid) -> HashSet<Pid> {
    system
        .processes()
        .keys()
        .copied()
        .filter(|pid| *pid != current_pid && has_parent_pid(system, *pid, current_pid))
        .collect()
}

fn has_parent_pid(system: &System, pid: Pid, expected_parent: Pid) -> bool {
    let mut seen = HashSet::new();
    let mut parent = system.process(pid).and_then(Process::parent);

    while let Some(parent_pid) = parent {
        if parent_pid == expected_parent {
            return true;
        }
        if !seen.insert(parent_pid) {
            return false;
        }
        parent = system.process(parent_pid).and_then(Process::parent);
    }

    false
}

fn classify_webkit_process(name: &str, command: &str) -> Option<&'static str> {
    let haystack = if command.is_empty() {
        name.to_string()
    } else {
        format!("{name} {command}")
    };
    if !haystack.contains("com.apple.WebKit.") && !haystack.contains("/WebKit.framework/") {
        return None;
    }
    // iOS-apps-on-Mac spawn WebKit helpers from the iOSSupport runtime; those
    // can never belong to this app.
    if haystack.contains("/System/iOSSupport/") {
        return None;
    }

    if haystack.contains("com.apple.WebKit.WebContent") {
        Some("webkit-webcontent")
    } else if haystack.contains("com.apple.WebKit.Networking") {
        Some("webkit-networking")
    } else if haystack.contains("com.apple.WebKit.GPU") {
        Some("webkit-gpu")
    } else {
        Some("webkit")
    }
}

fn process_name(process: &Process) -> String {
    process.name().to_string_lossy().to_string()
}

fn process_command(process: &Process) -> String {
    process
        .cmd()
        .iter()
        .map(|part| part.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ")
}

fn resource_totals(processes: &[ProcessSnapshot]) -> ResourceTotalsSnapshot {
    let app_owned: Vec<&ProcessSnapshot> = processes
        .iter()
        .filter(|process| {
            process.process_type.starts_with("native")
                || process.process_type.starts_with("app-webkit")
        })
        .collect();
    let app_webkit_mb = round_one_decimal(
        processes
            .iter()
            .filter(|process| process.process_type.starts_with("app-webkit"))
            .map(|process| process.memory_mb)
            .sum(),
    );
    let system_webkit_mb = round_one_decimal(
        processes
            .iter()
            .filter(|process| process.process_type.starts_with("system-webkit"))
            .map(|process| process.memory_mb)
            .sum(),
    );
    let attribution_confidence = if app_webkit_mb > 0.0 {
        "app-owned-parent-chain".to_string()
    } else if system_webkit_mb > 0.0 {
        "system-webkit-only-no-child-helpers".to_string()
    } else {
        "native-only".to_string()
    };

    ResourceTotalsSnapshot {
        cpu: round_one_decimal(app_owned.iter().map(|process| process.cpu).sum()),
        memory_mb: round_one_decimal(app_owned.iter().map(|process| process.memory_mb).sum()),
        native_memory_mb: round_one_decimal(
            processes
                .iter()
                .filter(|process| process.process_type.starts_with("native"))
                .map(|process| process.memory_mb)
                .sum(),
        ),
        webkit_memory_mb: app_webkit_mb,
        system_webkit_memory_mb: system_webkit_mb,
        process_count: app_owned.len(),
        attribution_confidence,
    }
}

fn bytes_to_mb(bytes: u64) -> f64 {
    (bytes as f64 / 1024.0 / 1024.0 * 10.0).round() / 10.0
}

fn round_one_decimal(value: f64) -> f64 {
    (value * 10.0).round() / 10.0 + 0.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lightweight_sample_reports_only_self_with_valid_rss_and_cpu() {
        let mut sampler = SelfProcessSampler::default();
        sampler.capture();
        let sample = sampler.capture();
        assert_eq!(sample.processes.len(), 1);
        assert_eq!(sample.processes[0].pid, std::process::id());
        assert!(sample.main.rss_mb > 0.0);
        #[cfg(target_os = "macos")]
        assert!(sample.main.physical_footprint_mb.unwrap() > 0.0);
        assert!(sample.totals.cpu.is_finite() && !sample.totals.cpu.is_sign_negative());
        assert_eq!(sample.totals.webkit_memory_mb.to_bits(), 0.0_f64.to_bits());
    }

    #[test]
    fn full_snapshot_reuses_fresh_inventory_and_refreshes_at_expiry() {
        let mut cache = FullSnapshotCache::default();
        let now = Instant::now();
        let mut cached = capture_lightweight_performance_snapshot();
        cached.timestamp = "cached-inventory".to_string();
        cache.latest = Some((now, cached));

        let reused = cache.capture(now + Duration::from_secs(14), FULL_SNAPSHOT_TTL);
        assert_eq!(reused.timestamp, "cached-inventory");
        assert!(cache.system.processes().is_empty());

        let refreshed = cache.capture(now + FULL_SNAPSHOT_TTL, FULL_SNAPSHOT_TTL);
        assert_ne!(refreshed.timestamp, "cached-inventory");
        assert_eq!(
            cache.latest.as_ref().unwrap().1.timestamp,
            refreshed.timestamp
        );
    }

    #[test]
    fn classifies_webkit_xpc_processes() {
        assert_eq!(
            classify_webkit_process("com.apple.WebKit.WebContent", ""),
            Some("webkit-webcontent")
        );
        assert_eq!(
            classify_webkit_process(
                "",
                "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking"
            ),
            Some("webkit-networking")
        );
        assert_eq!(
            classify_webkit_process("com.apple.WebKit.GPU", ""),
            Some("webkit-gpu")
        );
    }

    #[test]
    fn ignores_non_webkit_processes() {
        assert_eq!(classify_webkit_process("kiji-app", ""), None);
        assert_eq!(classify_webkit_process("Safari", ""), None);
    }

    #[test]
    fn ignores_ios_support_webkit_processes() {
        assert_eq!(
            classify_webkit_process(
                "",
                "/System/iOSSupport/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent"
            ),
            None
        );
    }

    #[test]
    fn sums_resource_totals_by_process_group() {
        let totals = resource_totals(&[
            ProcessSnapshot {
                pid: 1,
                name: "kiji-app".to_string(),
                process_type: "native".to_string(),
                cpu: 10.0,
                memory_mb: 100.0,
            },
            ProcessSnapshot {
                pid: 2,
                name: "com.apple.WebKit.WebContent".to_string(),
                process_type: "app-webkit-webcontent".to_string(),
                cpu: 5.0,
                memory_mb: 500.0,
            },
            ProcessSnapshot {
                pid: 3,
                name: "com.apple.WebKit.WebContent".to_string(),
                process_type: "system-webkit-webcontent".to_string(),
                cpu: 20.0,
                memory_mb: 900.0,
            },
        ]);

        assert_eq!(totals.cpu, 15.0);
        assert_eq!(totals.memory_mb, 600.0);
        assert_eq!(totals.native_memory_mb, 100.0);
        assert_eq!(totals.webkit_memory_mb, 500.0);
        assert_eq!(totals.system_webkit_memory_mb, 900.0);
        assert_eq!(totals.process_count, 2);
        assert_eq!(totals.attribution_confidence, "app-owned-parent-chain");
    }
}
