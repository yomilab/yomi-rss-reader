import type { DiagnosticsContract } from "./contracts";
import { invokeCommand, invokeContract } from "./core";

export async function logWriteEntry(
  request: DiagnosticsContract["logWriteEntry"]["request"],
): Promise<DiagnosticsContract["logWriteEntry"]["response"]> {
  return invokeCommand<DiagnosticsContract["logWriteEntry"]["response"]>("diagnostics_log_write_entry", {
    entry: request,
  });
}

export async function logGetPath(): Promise<DiagnosticsContract["logGetPath"]["response"]> {
  return invokeContract<DiagnosticsContract["logGetPath"]>("diagnostics_log_get_path");
}

export async function performanceSnapshot(
  request?: DiagnosticsContract["performanceSnapshot"]["request"],
): Promise<DiagnosticsContract["performanceSnapshot"]["response"]> {
  return invokeContract<DiagnosticsContract["performanceSnapshot"]>(
    "diagnostics_performance_snapshot",
    request,
  );
}

export async function robustnessCounters(): Promise<
  DiagnosticsContract["robustnessCounters"]["response"]
> {
  return invokeContract<DiagnosticsContract["robustnessCounters"]>(
    "diagnostics_robustness_counters",
  );
}

export async function exportBundle(): Promise<DiagnosticsContract["exportBundle"]["response"]> {
  return invokeContract<DiagnosticsContract["exportBundle"]>("diagnostics_export_bundle");
}
