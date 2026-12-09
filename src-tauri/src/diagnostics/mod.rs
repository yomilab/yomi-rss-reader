mod export;
mod freeze_watchdog;
mod resource_monitor;
pub mod robustness;
mod snapshot;
mod state;

pub use export::diagnostics_export_bundle;
pub use robustness::diagnostics_robustness_counters;
pub use snapshot::diagnostics_performance_snapshot;
pub use state::{diagnostics_log_get_path, diagnostics_log_write_entry, DiagnosticsState};

use std::sync::Arc;

pub fn start_background_monitoring(app: &tauri::AppHandle, state: Arc<DiagnosticsState>) {
    freeze_watchdog::start(app.clone(), Arc::clone(&state));
    resource_monitor::start(state);
}

fn diagnostics_flag(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| matches!(value.as_str(), "1" | "true"))
}
