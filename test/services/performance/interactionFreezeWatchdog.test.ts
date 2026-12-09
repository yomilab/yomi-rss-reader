import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@/services/logger";
import {
  buildSemanticTargetPath,
  getRecentInteractionsForFreeze,
  getRendererFreezeSeverity,
  getSafeKeyboardMetadata,
  installInteractionFreezeWatchdog,
  resetInteractionFreezeWatchdogForTests,
  shouldSuppressRendererSuspendStall,
  selectSuspectedInteraction,
  type RendererInteractionRecord,
} from "@/services/performance/interactionFreezeWatchdog";

vi.mock("@/services/logger", () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("@/services/performance/interactionPerformance", () => ({
  getActiveInteractionPerformanceRecords: vi.fn((): unknown[] => []),
  roundPerformanceValue: (value: number) => Number(value.toFixed(1)),
}));

const createRecord = (id: number, monotonicTimeMs: number): RendererInteractionRecord => ({
  id,
  eventType: "click",
  timestamp: `2026-05-28T00:00:0${id}.000Z`,
  monotonicTimeMs,
  targetPath: [],
});

describe("interactionFreezeWatchdog heartbeat", () => {
  const perfSnapshot = vi.fn().mockResolvedValue({ timestamp: "sample" });
  let nowMs: number;

  const setVisibility = (visibilityState: DocumentVisibilityState): void => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: visibilityState });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  const beatAfter = async (gapMs: number): Promise<void> => {
    nowMs += gapMs;
    await vi.advanceTimersByTimeAsync(250);
  };

  beforeEach(() => {
    nowMs = 0;
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.stubGlobal("kijiAPI", { perfSnapshot });
    setVisibility("visible");
  });

  afterEach(() => {
    resetInteractionFreezeWatchdogForTests();
    setVisibility("visible");
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("stops callbacks while hidden or blurred and resets the baseline on return", async () => {
    installInteractionFreezeWatchdog("main");
    expect(vi.getTimerCount()).toBe(1);

    setVisibility("hidden");
    vi.mocked(performance.now).mockClear();
    expect(vi.getTimerCount()).toBe(0);
    nowMs += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(performance.now).not.toHaveBeenCalled();

    setVisibility("visible");
    expect(vi.getTimerCount()).toBe(1);
    await beatAfter(250);
    expect(logger.warn).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("blur"));
    vi.mocked(performance.now).mockClear();
    expect(vi.getTimerCount()).toBe(0);
    nowMs += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(performance.now).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("focus"));
    expect(vi.getTimerCount()).toBe(1);
    await beatAfter(250);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(perfSnapshot).not.toHaveBeenCalled();
  });

  it("ignores idle one-second timer clamping and still reports a longer foreground stall", async () => {
    installInteractionFreezeWatchdog("main");
    for (const interval of [1_000, 980, 1_060, 1_000]) {
      await beatAfter(interval);
    }
    expect(perfSnapshot).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();

    await beatAfter(2_250);
    expect(perfSnapshot).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "InteractionFreezeWatchdog", "Renderer event-loop freeze detected",
      expect.objectContaining({ severity: "beachball", stallDurationMs: 2_000 }),
    );
  });

  it("re-arms for a visible interaction, reports threshold stalls, and cools down snapshot IPC", async () => {
    installInteractionFreezeWatchdog("main");
    window.dispatchEvent(new Event("blur"));
    document.body.innerHTML = '<button data-action="select-feed"></button>';
    document.querySelector("button")?.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    expect(vi.getTimerCount()).toBe(1);

    await beatAfter(750);
    await beatAfter(1_250);
    expect(perfSnapshot).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenNthCalledWith(
      1, "InteractionFreezeWatchdog", "Renderer event-loop freeze detected",
      expect.objectContaining({
        severity: "stutter",
        stallDurationMs: 500,
        suspectedInteraction: expect.objectContaining({
          eventType: "wheel",
          targetPath: [{ tagName: "button", data: { action: "select-feed" } }],
        }),
      }),
    );
    expect(logger.warn).toHaveBeenNthCalledWith(
      2, "InteractionFreezeWatchdog", "Renderer event-loop freeze detected",
      expect.objectContaining({ severity: "freeze", stallDurationMs: 1_000, mainProcessSnapshot: null }),
    );

    // Once visible interaction goes idle, the blurred window disarms again.
    for (let index = 0; index < 9; index += 1) {
      await beatAfter(250);
    }
    expect(vi.getTimerCount()).toBe(0);

    nowMs += 10_000;
    window.dispatchEvent(new Event("focus"));
    await beatAfter(1_250);
    expect(perfSnapshot).toHaveBeenCalledTimes(2);
  });
});

describe("interactionFreezeWatchdog helpers", () => {
  afterEach(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("suppresses only long hidden-webview stalls, not visible freezes", () => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    expect(shouldSuppressRendererSuspendStall(29_999)).toBe(false);
    expect(shouldSuppressRendererSuspendStall(30_000)).toBe(true);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    expect(shouldSuppressRendererSuspendStall(30_000)).toBe(false);
    expect(shouldSuppressRendererSuspendStall(900_000)).toBe(false);
  });

  it("classifies event-loop stalls by visible freeze severity", () => {
    expect(getRendererFreezeSeverity(499)).toBeNull();
    expect(getRendererFreezeSeverity(500)).toBe("stutter");
    expect(getRendererFreezeSeverity(1_000)).toBe("freeze");
    expect(getRendererFreezeSeverity(2_000)).toBe("beachball");
    expect(getRendererFreezeSeverity(5_000)).toBe("severe");
  });

  it("builds a semantic target path from data anchors without text content", () => {
    document.body.innerHTML = `
      <div data-section="sidebar" data-component="sidebar">
        <button data-action="select-feed" data-entity-id="feed-1" aria-label="Feed row">
          Private title
        </button>
      </div>
    `;

    const button = document.querySelector("button");
    const path = buildSemanticTargetPath(button);

    expect(path[0]).toEqual({
      tagName: "button",
      ariaLabel: "Feed row",
      data: {
        action: "select-feed",
        entityId: "feed-1",
      },
    });
    expect(path[1]).toEqual({
      tagName: "div",
      data: {
        section: "sidebar",
        component: "sidebar",
      },
    });
    expect(JSON.stringify(path)).not.toContain("Private title");
  });

  it("selects the interaction nearest the beginning of the stall", () => {
    const records = [
      createRecord(1, 6_000),
      createRecord(2, 7_300),
      createRecord(3, 8_050),
    ];
    const detectedAtMs = 10_000;
    const stallDurationMs = 2_000;

    const recent = getRecentInteractionsForFreeze(records, detectedAtMs, stallDurationMs);

    expect(recent.map((record) => record.id)).toEqual([1, 2, 3]);
    expect(selectSuspectedInteraction(recent, detectedAtMs, stallDurationMs)?.id).toBe(3);
  });

  it("redacts printable keyboard input while preserving shortcut/control context", () => {
    expect(getSafeKeyboardMetadata(new KeyboardEvent("keydown", { key: "x", code: "KeyX" }))).toEqual({
      key: "Printable",
    });
    expect(
      getSafeKeyboardMetadata(new KeyboardEvent("keydown", { key: "f", code: "KeyF", metaKey: true })),
    ).toEqual({
      key: "Shortcut",
      code: "KeyF",
    });
    expect(getSafeKeyboardMetadata(new KeyboardEvent("keydown", { key: "Escape", code: "Escape" }))).toEqual({
      key: "Escape",
      code: "Escape",
    });
  });
});
