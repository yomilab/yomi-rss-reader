import { sourceSelectionBus } from '@/services/feeds/sourceSelectionBus';
import type { SourceSelectionReadyPayload } from '@/services/feeds/sourceSelectionTypes';
import { sidebarSwitchTrace } from '@/services/performance/sidebarSwitchTrace';
import { recordRobustnessDuration, recordRobustnessEvent } from '@/services/diagnostics/robustnessMetrics';
import { waitForAnimationFrames } from '@/utils/waitForAnimationFrames';

/** Wall-clock cap shared by the local page and the network refresh. */
export const SOURCE_SELECTION_PAINT_GATE_MAX_WAIT_MS = 140;
/** Coalesce rapid source hops within the same paint budget. */
export const SOURCE_SELECTION_MIN_REFRESH_DELAY_MS = 64;

const paintGates = new WeakMap<AbortSignal, {
  startedAt: number;
  result: ReturnType<typeof waitForAnimationFrames>;
}>();

function getPaintGate(token: number, signal: AbortSignal) {
  let gate = paintGates.get(signal);
  if (gate) return gate;

  const startedAt = performance.now();
  sidebarSwitchTrace.mark(token, 'paint-gate-scheduled');
  const result = waitForAnimationFrames({
    timeoutMs: SOURCE_SELECTION_PAINT_GATE_MAX_WAIT_MS,
    frameCount: 2,
    signal,
  }).then((outcome) => {
    if (signal.aborted) return 'aborted';
    if (outcome === 'timeout') recordRobustnessEvent('paintGate.fallbackStart');

    const waitMs = performance.now() - startedAt;
    recordRobustnessDuration('paintGate.waitMs', waitMs);
    sidebarSwitchTrace.markDuration(token, 'paint-gate', waitMs);
    sidebarSwitchTrace.mark(token, 'paint-gate-painted');
    return outcome;
  });
  gate = { startedAt, result };
  paintGates.set(signal, gate);
  return gate;
}

export async function waitForArticleListPaintGate(token: number, signal: AbortSignal): Promise<boolean> {
  return (await getPaintGate(token, signal).result) !== 'aborted' && !signal.aborted;
}

export async function scheduleSourceRefreshAfterPaint(
  payload: SourceSelectionReadyPayload,
  signal: AbortSignal,
  onRefreshRequested: (payload: SourceSelectionReadyPayload) => void,
): Promise<void> {
  sourceSelectionBus.publishLocalReady(payload);
  const { startedAt, result } = getPaintGate(payload.token, signal);
  const outcome = await result;
  if (outcome === 'aborted' || signal.aborted) {
    sourceSelectionBus.publishRefreshAborted(payload.token, payload.sourceKey, 'paint-gate-aborted');
    return;
  }

  const debounceMs = SOURCE_SELECTION_MIN_REFRESH_DELAY_MS - (performance.now() - startedAt);
  if (outcome === 'frame' && debounceMs > 0) {
    await new Promise<void>((resolve) => {
      const finish = () => {
        window.clearTimeout(timerId);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timerId = window.setTimeout(finish, debounceMs);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  if (signal.aborted) {
    sourceSelectionBus.publishRefreshAborted(payload.token, payload.sourceKey, 'debounce-aborted');
    return;
  }

  sidebarSwitchTrace.mark(payload.token, 'refresh-debounced');
  sourceSelectionBus.publishRefreshRequested(payload);
  if (!signal.aborted) onRefreshRequested(payload);
}
