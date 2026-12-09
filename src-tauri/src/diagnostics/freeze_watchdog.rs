use super::{snapshot::capture_lightweight_performance_snapshot, state::DiagnosticsState};
use serde_json::json;
use std::{
    sync::{mpsc, Arc},
    time::{Duration, Instant, SystemTime},
};
use tauri::AppHandle;

const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(2);
const STALLED_CHECK_INTERVAL: Duration = Duration::from_secs(1);
const SUSPEND_THRESHOLD: Duration = Duration::from_secs(120);
const CLOCK_DIVERGENCE_THRESHOLD: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum FreezeSeverity {
    Freeze,
    Beachball,
    Severe,
}

impl FreezeSeverity {
    fn for_latency(latency: Duration) -> Option<Self> {
        if latency >= Duration::from_secs(5) {
            Some(Self::Severe)
        } else if latency >= Duration::from_secs(2) {
            Some(Self::Beachball)
        } else if latency >= Duration::from_secs(1) {
            Some(Self::Freeze)
        } else {
            None
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Freeze => "freeze",
            Self::Beachball => "beachball",
            Self::Severe => "severe",
        }
    }
}

struct HealthMonitor {
    checked_at: Instant,
    checked_at_wall: SystemTime,
    reported: Option<FreezeSeverity>,
}

impl HealthMonitor {
    fn new(checked_at: Instant, checked_at_wall: SystemTime) -> Self {
        Self {
            checked_at,
            checked_at_wall,
            reported: None,
        }
    }

    fn rebaseline_after_sleep(&mut self, now: Instant, wall_now: SystemTime) -> bool {
        let monotonic_gap = now.saturating_duration_since(self.checked_at);
        let wall_gap = wall_now.duration_since(self.checked_at_wall);
        self.checked_at = now;
        self.checked_at_wall = wall_now;

        let clock_jumped = monotonic_gap >= SUSPEND_THRESHOLD
            || wall_gap.map_or(true, |gap| {
                gap >= SUSPEND_THRESHOLD
                    || gap.abs_diff(monotonic_gap) >= CLOCK_DIVERGENCE_THRESHOLD
            });
        if clock_jumped {
            self.reported = None;
        }
        clock_jumped
    }

    fn observe_latency(&mut self, latency: Duration, acknowledged: bool) -> Option<FreezeSeverity> {
        let severity = FreezeSeverity::for_latency(latency);
        let report = severity.filter(|severity| Some(*severity) > self.reported);
        if acknowledged {
            self.reported = None;
        } else if report.is_some() {
            self.reported = report;
        }
        report
    }
}

pub fn start(app: AppHandle, state: Arc<DiagnosticsState>) {
    std::thread::spawn(move || {
        let (acks, acknowledged) = mpsc::channel();
        let mut monitor = HealthMonitor::new(Instant::now(), SystemTime::now());
        let mut sequence = 0_u64;
        let mut pending = None;
        loop {
            let interval = if pending.is_some() {
                STALLED_CHECK_INTERVAL
            } else {
                sequence += 1;
                let ping_id = sequence;
                let sent_at = Instant::now();
                let acks = acks.clone();
                if app
                    .run_on_main_thread(move || {
                        let _ = acks.send((ping_id, Instant::now()));
                    })
                    .is_err()
                {
                    break;
                }
                pending = Some(sent_at);
                IDLE_CHECK_INTERVAL
            };
            std::thread::sleep(interval);

            let now = Instant::now();
            if monitor.rebaseline_after_sleep(now, SystemTime::now()) {
                pending = None;
                continue;
            }

            let ack_at = acknowledged
                .try_iter()
                .find_map(|(id, ack_at)| (id == sequence).then_some(ack_at));
            let Some(sent_at) = pending else { continue };
            let latency = ack_at.unwrap_or(now).saturating_duration_since(sent_at);
            if ack_at.is_some() {
                pending = None;
            }
            // Only one ping is outstanding during a stall. A late response
            // still reports its latency if it arrived between checks.
            if let Some(severity) = monitor.observe_latency(latency, ack_at.is_some()) {
                let _ = state.log_internal(json!({
                    "level": "warn",
                    "process": "native",
                    "category": "InteractionFreezeWatchdog",
                    "event": "main-process-freeze-detected",
                    "message": "Native process event-loop freeze detected",
                    "context": {
                        "processRole": "native",
                        "severity": severity.as_str(),
                        "stallDurationMs": latency.as_millis() as u64,
                        "heartbeatIntervalMs": interval.as_millis() as u64,
                        "activeOperations": [],
                        "recentOperations": [],
                        "performance": capture_lightweight_performance_snapshot(),
                        "freezeDetected": true,
                        "requiresDebugging": true,
                    },
                }));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_monotonic_latency_at_thresholds() {
        for (ms, severity) in [
            (999, None),
            (1_000, Some(FreezeSeverity::Freeze)),
            (1_999, Some(FreezeSeverity::Freeze)),
            (2_000, Some(FreezeSeverity::Beachball)),
            (4_999, Some(FreezeSeverity::Beachball)),
            (5_000, Some(FreezeSeverity::Severe)),
        ] {
            assert_eq!(
                FreezeSeverity::for_latency(Duration::from_millis(ms)),
                severity
            );
        }
    }

    #[test]
    fn reports_each_severity_at_most_once_until_acknowledged() {
        let mut monitor = HealthMonitor::new(Instant::now(), SystemTime::now());
        for (ms, acknowledged, expected) in [
            (1_000, false, Some(FreezeSeverity::Freeze)),
            (1_900, false, None),
            (2_000, false, Some(FreezeSeverity::Beachball)),
            (4_000, false, None),
            (5_000, false, Some(FreezeSeverity::Severe)),
            (10_000, false, None),
            (12_500, true, None),
            (1_100, true, Some(FreezeSeverity::Freeze)),
        ] {
            assert_eq!(
                monitor.observe_latency(Duration::from_millis(ms), acknowledged),
                expected
            );
        }
    }

    #[test]
    fn sleep_and_wall_clock_jumps_discard_the_previous_episode() {
        let now = Instant::now();
        let wall = SystemTime::now();
        for (elapsed, wall_elapsed) in [(120, 120), (2, 35), (2, 0)] {
            let mut monitor = HealthMonitor::new(now, wall);
            monitor.reported = Some(FreezeSeverity::Severe);
            let resumed = now + Duration::from_secs(elapsed);
            let resumed_wall = wall + Duration::from_secs(wall_elapsed);
            assert!(monitor.rebaseline_after_sleep(resumed, resumed_wall));
            assert_eq!(monitor.reported, None);
            assert!(!monitor.rebaseline_after_sleep(
                resumed + IDLE_CHECK_INTERVAL,
                resumed_wall + IDLE_CHECK_INTERVAL
            ));
            assert_eq!(
                monitor.observe_latency(Duration::from_millis(10), true),
                None
            );
        }
    }
}
