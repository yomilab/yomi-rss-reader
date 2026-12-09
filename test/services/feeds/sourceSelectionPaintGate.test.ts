import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sourceSelectionBus } from '@/services/feeds/sourceSelectionBus';
import type { FeedSourceRefreshPayload } from '@/services/feeds/sourceSelectionTypes';
import {
  SOURCE_SELECTION_MIN_REFRESH_DELAY_MS,
  SOURCE_SELECTION_PAINT_GATE_MAX_WAIT_MS,
  scheduleSourceRefreshAfterPaint,
  waitForArticleListPaintGate,
} from '@/services/feeds/sourceSelectionPaintGate';
import { SourceSwitchLifecycle } from '@/services/feeds/sourceSwitchLifecycle';
import { getRobustnessSnapshot, resetRobustnessMetricsForTests } from '@/services/diagnostics/robustnessMetrics';

const feedPayload = (token: number): FeedSourceRefreshPayload => ({
  kind: 'feed',
  token,
  sourceKey: 'feed:feed-a',
  intent: 'switch',
  refreshOptions: {},
  feedId: 'feed-a',
  feedQuery: { feedIds: ['feed-a'], limit: 100 },
});

describe('sourceSelectionPaintGate', () => {
  let lifecycle: SourceSwitchLifecycle;
  let frames: Map<number, FrameRequestCallback>;
  let cancelFrame: ReturnType<typeof vi.fn<(id: number) => void>>;

  function fireFrame() {
    const next = frames.entries().next().value!;
    const [id, callback] = next;
    frames.delete(id);
    callback(performance.now());
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    resetRobustnessMetricsForTests();
    lifecycle = new SourceSwitchLifecycle();
    frames = new Map();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      frameId += 1;
      frames.set(frameId, callback);
      return frameId;
    }));
    cancelFrame = vi.fn((id: number) => { frames.delete(id); });
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
  });

  afterEach(() => {
    lifecycle.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shares one bounded deadline between the local page and the refresh with no frames', async () => {
    const token = lifecycle.begin();
    const signal = lifecycle.currentSignal!;
    const painted = waitForArticleListPaintGate(token, signal);
    const lateFrame = frames.get(1)!;
    const refresh = vi.fn();

    await vi.advanceTimersByTimeAsync(30);
    const scheduled = scheduleSourceRefreshAfterPaint(feedPayload(token), signal, refresh);
    expect(vi.getTimerCount()).toBe(1);
    expect(frames.size).toBe(1);
    await vi.advanceTimersByTimeAsync(SOURCE_SELECTION_PAINT_GATE_MAX_WAIT_MS - 31);
    expect(refresh).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(painted).resolves.toBe(true);
    await scheduled;
    expect(SOURCE_SELECTION_PAINT_GATE_MAX_WAIT_MS).toBeLessThan(180);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(feedPayload(token));
    expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(0);

    lateFrame(performance.now());
    await expect(waitForArticleListPaintGate(token, signal)).resolves.toBe(true);
    expect(frames.size).toBe(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(getRobustnessSnapshot().counters['paintGate.fallbackStart']).toBe(1);
  });

  it('clears the single deadline immediately after the second frame and ignores its callback if already queued', async () => {
    const setTimer = vi.spyOn(window, 'setTimeout');
    const clearTimer = vi.spyOn(window, 'clearTimeout');
    const token = lifecycle.begin();
    const ready = vi.fn();
    const scheduled = scheduleSourceRefreshAfterPaint(feedPayload(token), lifecycle.currentSignal!, ready);

    await vi.advanceTimersByTimeAsync(16);
    fireFrame();
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(1);
    await vi.advanceTimersByTimeAsync(16);
    fireFrame();
    expect(clearTimer).toHaveBeenCalledWith(setTimer.mock.results[0].value);
    const runLateDeadline = setTimer.mock.calls[0][0] as () => void;
    runLateDeadline();

    await vi.advanceTimersByTimeAsync(SOURCE_SELECTION_MIN_REFRESH_DELAY_MS);
    await scheduled;
    expect(ready).toHaveBeenCalledTimes(1);
    expect(getRobustnessSnapshot().counters['paintGate.fallbackStart']).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['supersession', 'unmount'] as const)('cancels both handles immediately on %s', async (cause) => {
    const token = lifecycle.begin();
    const signal = lifecycle.currentSignal!;
    const oldReady = vi.fn();
    const events: string[] = [];
    const unsubscribe = sourceSelectionBus.subscribe((event) => { events.push(event.type); });
    const painted = waitForArticleListPaintGate(token, signal);
    const scheduled = scheduleSourceRefreshAfterPaint(feedPayload(token), signal, oldReady);
    expect(events).toEqual(['source-local-ready']);
    fireFrame();
    const lateFrame = frames.get(2)!;

    if (cause === 'supersession') lifecycle.begin();
    else lifecycle.dispose();

    expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(2);
    expect(vi.getTimerCount()).toBe(0);
    await expect(painted).resolves.toBe(false);
    await scheduled;
    lateFrame(performance.now());
    await vi.runAllTimersAsync();
    expect(events).toEqual(['source-local-ready', 'source-refresh-aborted']);
    expect(oldReady).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('clears the debounce when a painted selection is replaced', async () => {
    const token = lifecycle.begin();
    const oldReady = vi.fn();
    const scheduled = scheduleSourceRefreshAfterPaint(feedPayload(token), lifecycle.currentSignal!, oldReady);
    fireFrame();
    fireFrame();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(1);

    const next = lifecycle.begin();
    expect(vi.getTimerCount()).toBe(0);
    const newReady = vi.fn();
    const successor = scheduleSourceRefreshAfterPaint(feedPayload(next), lifecycle.currentSignal!, newReady);
    await vi.runAllTimersAsync();
    await Promise.all([scheduled, successor]);
    expect(oldReady).not.toHaveBeenCalled();
    expect(newReady).toHaveBeenCalledExactlyOnceWith(feedPayload(next));
  });
});
