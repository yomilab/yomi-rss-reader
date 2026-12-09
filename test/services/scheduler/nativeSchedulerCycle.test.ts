import { describe, expect, it } from "vitest";
import {
  buildNativeCycleBoosts,
  buildNativeCycleOptions,
  buildNativeCycleRequest,
  getCommittedFeedCounts,
  isNativeFeedIngestionEnabled,
} from "@/services/scheduler/nativeSchedulerCycle";

describe("nativeSchedulerCycle", () => {
  it("builds run-plan options from scheduler scope and station focus", () => {
    const options = buildNativeCycleOptions(
      { onlyFeedIds: new Set(["feed-a"]) },
      new Set(["feed-a", "feed-b"]),
      new Set(["feed-b"]),
    );

    expect(options).toEqual({
      frontloadFeedIds: ["feed-a", "feed-b"],
      skipFeedIdsForThisCycle: ["feed-b"],
      onlyFeedIds: ["feed-a"],
      excludeFeedIds: undefined,
      forceRefreshFeedIds: undefined,
    });
  });

  it("builds boost payloads from the scheduler boost map", () => {
    const boosts = buildNativeCycleBoosts(
      new Map([
        ["feed-1", 1_700_000_000_000],
        ["feed-2", 1_700_000_060_000],
      ]),
    );

    expect(boosts).toEqual([
      { feedId: "feed-1", boostUntilMs: 1_700_000_000_000 },
      { feedId: "feed-2", boostUntilMs: 1_700_000_060_000 },
    ]);
  });

  it("builds native execute request with concurrency", () => {
    const request = buildNativeCycleRequest({
      boosts: new Map([["feed-1", 1_700_000_000_000]]),
      scope: { excludeFeedIds: new Set(["feed-skip"]) },
      frontloadFeedIds: new Set(["feed-1"]),
      skipFeedIdsForThisCycle: undefined,
      concurrency: 4,
      now: 1_700_000_000_000,
      cycleId: "native-3",
      background: true,
    });

    expect(request.execute).toBe(true);
    expect(request.concurrency).toBe(4);
    expect(request.nowMs).toBe(1_700_000_000_000);
    expect(request.cycleId).toBe("native-3");
    expect(request.background).toBe(true);
    expect(request.options?.excludeFeedIds).toEqual(["feed-skip"]);
  });

  it("accepts committed zero counts and detects legacy results without both counts", () => {
    expect(getCommittedFeedCounts({ feedId: "feed-1", articleCount: 4, unreadCount: 0 }))
      .toEqual({ feedId: "feed-1", articleCount: 4, unreadCount: 0 });
    expect(getCommittedFeedCounts({ feedId: "feed-2", articleCount: 4 })).toBeUndefined();
  });

  it("defaults native ingestion to enabled unless explicitly disabled", () => {
    expect(isNativeFeedIngestionEnabled()).toBe(
      import.meta.env.VITE_KIJI_NATIVE_FEED_INGESTION !== "0",
    );
  });
});
