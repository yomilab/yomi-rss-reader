import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FeedProvider, useFeed } from '@/contexts/FeedContext';
import type { Article } from '@/types/article';
import { tagsManager } from '@/services/tags/tagsManager';
import { convertFeedItemsToArticles } from '@/services/articles/articleConverter';
import { feedsManager } from '@/services/feeds/feedsManager';
import { feedsFetcher } from '@/services/feeds/feedsFetcher';
import { feedScheduler } from '@/services/scheduler/feedSchedulerService';
import { isNativeFeedIngestionEnabled } from '@/services/scheduler/nativeSchedulerCycle';
import * as nativeFeedRefresh from '@/services/scheduler/nativeFeedRefresh';
import * as articleStore from '@/stores/articleStore';
import * as feedStore from '@/stores/feedStore';
import { feedNetworkDataResult } from '../helpers/feedNetworkFetchMock';
import { clearFeedMetadataCacheForTests } from '@/services/feeds/feedMetadataCache';
import { clearTagFeedIdsCacheForTests } from '@/services/tags/tagFeedIdsCache';
import { logger } from '@/services/logger';
import { feedLibraryMutationBus } from '@/services/ui/feedLibraryMutationBus';
import { sourceSelectionBus } from '@/services/feeds/sourceSelectionBus';
import {
  getRobustnessSnapshot,
  resetRobustnessMetricsForTests,
  type RobustnessCounterKey,
} from '@/services/diagnostics/robustnessMetrics';

const robustnessCount = (key: RobustnessCounterKey) => getRobustnessSnapshot().counters[key];

vi.mock('@/stores/articleStore', () => ({
  beginSearch: vi.fn().mockResolvedValue('1'),
  cancelSearch: vi.fn().mockResolvedValue(undefined),
  query: vi.fn(),
  store: vi.fn(),
  getUnreadCount: vi.fn(),
  getArticleCount: vi.fn(),
  syncFeedCountsBatch: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/stores/feedStore', () => {
  const getAll = vi.fn();
  return {
    getCount: vi.fn(),
    getById: vi.fn(),
    getAll,
    listSidebarSnapshot: vi.fn(async () => ({
      feeds: await getAll(),
      stations: [],
    })),
    tags: {
      listWithFeedIds: vi.fn().mockResolvedValue([]),
      listFeedIds: vi.fn().mockResolvedValue([]),
    },
  };
});

vi.mock('@/services/feeds/feedsFetcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/feeds/feedsFetcher')>();
  return {
    ...actual,
    feedsFetcher: {
      fetchFeed: vi.fn(),
      fetchFeedNetworkWithCache: vi.fn(),
      fetchFeedWithCache: vi.fn(),
    },
  };
});

vi.mock('@/services/articles/articleConverter', () => ({
  convertFeedItemsToArticles: vi.fn(),
}));

vi.mock('@/services/feeds/feedsManager', () => ({
  feedsManager: {
    getAllFeeds: vi.fn(),
    getFeedById: vi.fn(),
    getFeedByUrl: vi.fn(),
    updateFeed: vi.fn(),
  },
}));

vi.mock('@/services/tags/tagsManager', () => ({
  tagsManager: {
    getFeedsByTag: vi.fn(),
  },
}));

vi.mock('@/services/scheduler/nativeSchedulerCycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/scheduler/nativeSchedulerCycle')>();
  return {
    ...actual,
    isNativeFeedIngestionEnabled: vi.fn(() => false),
  };
});

vi.mock('@/services/favicons/faviconRefreshService', () => ({
  maybeRefreshFavicon: vi.fn(),
}));

vi.mock('@/services/logger', () => ({
  logger: {
    setPersistToFile: vi.fn(),
    getLogsPath: vi.fn().mockResolvedValue(null),
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const createArticle = (hash: string, feedId: string): Article => ({
  hash,
  title: `Article ${hash}`,
  description: `Description ${hash}`,
  content: `<p>${hash}</p>`,
  fetchedDate: '2026-02-25T00:00:00.000Z',
  feedId,
  feedUrl: `https://${feedId}.example.com/rss.xml`,
  read: false,
  starred: false,
  saved: false,
  feedTitle: `Feed ${feedId}`,
  publishedDate: '2026-02-25T00:00:00.000Z',
});

const stationFeed = (id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  url: `https://${id}.example.com`,
  title: id,
  lastFetched: new Date(0),
  consecutiveFailures: 0,
  lastFailedFetchAt: undefined as Date | undefined,
  ...overrides,
});

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const waitForExpectation = async (
  expectation: () => void,
  timeoutMs = 1500,
  intervalMs = 10
) => {
  const startedAt = Date.now();
  let latestError: unknown;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      expectation();
      return;
    } catch (error) {
      latestError = error;
    }

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    });
  }

  throw latestError;
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('FeedContext selectTag', () => {
  let latestContext: ReturnType<typeof useFeed> | null = null;
  let root: Root;
  let container: HTMLDivElement;
  let consoleWarnSpy: vi.SpyInstance;
  let suppressFeedsForNextCycleSpy: vi.SpyInstance;
  let boostManySpy: vi.SpyInstance;

  const Probe: React.FC = () => {
    latestContext = useFeed();
    return null;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetRobustnessMetricsForTests();
    clearFeedMetadataCacheForTests();
    clearTagFeedIdsCacheForTests();
    latestContext = null;
    vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => {
      const id = window.setTimeout(() => {
        callback({
          didTimeout: false,
          timeRemaining: () => 50,
        } as IdleDeadline);
      }, 0);
      return id as unknown as number;
    });
    (feedStore.getCount as vi.Mock).mockResolvedValue(0);
    (feedStore.getById as vi.Mock).mockResolvedValue(null);
    (feedStore.getAll as vi.Mock).mockResolvedValue([]);
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });
    (articleStore.store as vi.Mock).mockResolvedValue(0);
    (articleStore.getUnreadCount as vi.Mock).mockResolvedValue(0);
    (articleStore.getArticleCount as vi.Mock).mockResolvedValue(0);
    (feedsManager.getAllFeeds as vi.Mock).mockResolvedValue([]);
    (feedsManager.getFeedById as vi.Mock).mockResolvedValue(null);
    (feedsManager.updateFeed as vi.Mock).mockResolvedValue(undefined);
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockResolvedValue(feedNetworkDataResult());
    (convertFeedItemsToArticles as vi.Mock).mockResolvedValue([]);
    suppressFeedsForNextCycleSpy = vi.spyOn(feedScheduler, 'suppressFeedsForNextCycle').mockImplementation(() => {});
    boostManySpy = vi.spyOn(feedScheduler, 'boostMany').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    suppressFeedsForNextCycleSpy.mockRestore();
    boostManySpy.mockRestore();
    act(() => {
      root.unmount();
    });
    container.remove();
    consoleWarnSpy.mockRestore();
  });

  it('clears visible articles immediately when switching stations', async () => {
    const stationAArticles = [createArticle('hash-a1', 'feed-a')];
    const stationBArticles = [createArticle('hash-b1', 'feed-b')];
    const stationBFeedsDeferred = createDeferred<string[]>();

    (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
      if (tagName === 'A') return Promise.resolve(['feed-a']);
      if (tagName === 'B') return stationBFeedsDeferred.promise;
      return Promise.resolve([]);
    });
    (articleStore.query as vi.Mock).mockImplementation((query: any) => {
      const feedIds = query.feedIds || [];
      const tagName = query.tagName;
      if (tagName === 'A' || (feedIds.includes('feed-a') && !feedIds.includes('feed-b'))) {
        return Promise.resolve({ articles: stationAArticles, total: stationAArticles.length });
      }
      if (tagName === 'B' || (feedIds.includes('feed-b') && !feedIds.includes('feed-a'))) {
        return Promise.resolve({ articles: stationBArticles, total: stationBArticles.length });
      }
      if (feedIds.includes('feed-a') && feedIds.includes('feed-b')) {
        const both = [...stationAArticles, ...stationBArticles];
        return Promise.resolve({ articles: both, total: both.length });
      }
      return Promise.resolve({ articles: [], total: 0 });
    });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('A');
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    await act(async () => {
      void latestContext!.selectTag('B');
    });

    expect(latestContext!.selectedTag).toBe('B');
    expect(latestContext!.isLoadingArticles).toBe(true);
    expect(latestContext!.articles).toEqual([]);

    stationBFeedsDeferred.resolve(['feed-b']);
    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1']);
      expect(latestContext!.isLoadingArticles).toBe(false);
    });
  });

  it('ignores stale station responses when user switches quickly', async () => {
    const stationAFeedsDeferred = createDeferred<string[]>();
    const stationBArticles = [createArticle('hash-b1', 'feed-b')];

    (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
      if (tagName === 'A') return stationAFeedsDeferred.promise;
      if (tagName === 'B') return Promise.resolve(['feed-b']);
      return Promise.resolve([]);
    });
    (articleStore.query as vi.Mock).mockImplementation((query: any) => {
      const feedIds = query.feedIds || [];
      const tagName = query.tagName;
      if (tagName === 'B' || (feedIds.includes('feed-b') && !feedIds.includes('feed-a'))) {
        return Promise.resolve({ articles: stationBArticles, total: stationBArticles.length });
      }
      if (tagName === 'A' || (feedIds.includes('feed-a') && !feedIds.includes('feed-b'))) {
        return Promise.resolve({ articles: [createArticle('hash-a1', 'feed-a')], total: 1 });
      }
      return Promise.resolve({ articles: [], total: 0 });
    });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    let pendingStationARequest: Promise<void> | null = null;
    await act(async () => {
      pendingStationARequest = latestContext!.selectTag('A');
    });

    await act(async () => {
      await latestContext!.selectTag('B');
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('B');
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1']);
    });

    stationAFeedsDeferred.resolve(['feed-a']);
    await act(async () => {
      await pendingStationARequest;
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('B');
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1']);
    });
  });

  it('re-triggers fetching when clicking the same station', async () => {
    const feedA = { id: 'feed-a', url: 'https://a.example.com', lastFetched: new Date(0) };
    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
    (feedsManager.getFeedById as vi.Mock).mockResolvedValue(feedA);
    (feedStore.getById as vi.Mock).mockResolvedValue(feedA);
    (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a')]);
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(feedNetworkDataResult()), 50)));

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    // First click
    await act(async () => {
      await latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('A');
    });

    const fetchCallsAfterFirstSelect = (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mock.calls.length;

    // Second click (same tag)
    await act(async () => {
      void latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect((feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mock.calls.length).toBeGreaterThan(fetchCallsAfterFirstSelect);
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('A');
    });
  });

  it('publishes station articles after feed batches complete before the full station refresh settles', async () => {
    const feedA = { id: 'feed-a', url: 'https://a.example.com', title: 'Feed A', lastFetched: new Date(0) };
    const feedB = { id: 'feed-b', url: 'https://b.example.com', title: 'Feed B', lastFetched: new Date(0) };
    const fetchADeferred = createDeferred<ReturnType<typeof feedNetworkDataResult>>();
    const fetchBDeferred = createDeferred<ReturnType<typeof feedNetworkDataResult>>();
    const storedFeedIds = new Set<string>();
    const stationArticles: Record<string, Article[]> = {
      '': [],
      'feed-a': [createArticle('hash-a1', 'feed-a')],
      'feed-a,feed-b': [
        { ...createArticle('hash-b1', 'feed-b'), publishedDate: '2026-02-26T00:00:00.000Z' },
        createArticle('hash-a1', 'feed-a'),
      ],
    };

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a', 'feed-b']);
    (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a'), stationFeed('feed-b')]);
    (feedsManager.getFeedById as vi.Mock).mockImplementation((id: string) => {
      if (id === 'feed-a') return Promise.resolve(feedA);
      if (id === 'feed-b') return Promise.resolve(feedB);
      return Promise.resolve(null);
    });
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockImplementation((url: string) => {
      if (url === feedA.url) return fetchADeferred.promise;
      if (url === feedB.url) return fetchBDeferred.promise;
      return Promise.resolve(feedNetworkDataResult());
    });
    (convertFeedItemsToArticles as vi.Mock).mockImplementation((_items: any[], ctx: { feedId: string }) => {
      return Promise.resolve(stationArticles[ctx.feedId] ?? []);
    });
    (articleStore.store as vi.Mock).mockImplementation(async (feedId: string) => {
      storedFeedIds.add(feedId);
      return 1;
    });
    (articleStore.query as vi.Mock).mockImplementation((query: any) => {
      if (query.feedIds?.includes('feed-a') || query.tagName === 'A') {
        const key = Array.from(storedFeedIds).sort().join(',');
        return Promise.resolve({
          articles: stationArticles[key] ?? [],
          total: (stationArticles[key] ?? []).length,
        });
      }
      return Promise.resolve({ articles: [], total: 0 });
    });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      void latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('A');
      expect(latestContext!.articles).toEqual([]);
    });

    fetchADeferred.resolve(feedNetworkDataResult());
    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    fetchBDeferred.resolve(feedNetworkDataResult());
    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1', 'hash-a1']);
    });
  });

  it('defers incremental station publishes while the article view is opening', async () => {
    const feedA = { id: 'feed-a', url: 'https://a.example.com', title: 'Feed A', lastFetched: new Date(0) };
    const fetchADeferred = createDeferred<ReturnType<typeof feedNetworkDataResult>>();
    let hasStoredFeed = false;
    const refreshedArticles = [createArticle('hash-a1', 'feed-a')];

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
    (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a')]);
    (feedsManager.getFeedById as vi.Mock).mockResolvedValue(feedA);
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockReturnValue(fetchADeferred.promise);
    (convertFeedItemsToArticles as vi.Mock).mockResolvedValue(refreshedArticles);
    (articleStore.store as vi.Mock).mockImplementation(async () => {
      hasStoredFeed = true;
      return 1;
    });
    (articleStore.query as vi.Mock).mockImplementation((query: any) => {
      if (query.feedIds?.includes('feed-a') || query.tagName === 'A') {
        return Promise.resolve({
          articles: hasStoredFeed ? refreshedArticles : [],
          total: hasStoredFeed ? refreshedArticles.length : 0,
        });
      }
      return Promise.resolve({ articles: [], total: 0 });
    });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      latestContext!.setArticleViewOverlayPhase('opening');
      void latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('A');
    });

    fetchADeferred.resolve(feedNetworkDataResult());
    await waitForExpectation(() => {
      expect(articleStore.store).toHaveBeenCalledWith('feed-a', refreshedArticles);
    });
    expect(latestContext!.articles).toEqual([]);

    await act(async () => {
      latestContext!.setArticleViewOverlayPhase('open');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });
  });

  it('starts station feed refreshes as one batch', async () => {
    const feedIds = ['feed-a', 'feed-b', 'feed-c', 'feed-d'];
    const feeds = feedIds.map((id) => ({
      id,
      url: `https://${id}.example.com`,
      title: id,
      lastFetched: new Date(0),
    }));
    const fetchesByUrl = new Map(feeds.map((feed) => [feed.url, createDeferred<ReturnType<typeof feedNetworkDataResult>>()]));

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(feedIds);
    (feedStore.getAll as vi.Mock).mockResolvedValue(feedIds.map((id) => stationFeed(id)));
    (feedsManager.getFeedById as vi.Mock).mockImplementation((id: string) => (
      Promise.resolve(feeds.find((feed) => feed.id === id) ?? null)
    ));
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockImplementation((url: string) => {
      const deferred = fetchesByUrl.get(url);
      if (!deferred) {
        return Promise.resolve(feedNetworkDataResult());
      }
      return deferred.promise;
    });
    (convertFeedItemsToArticles as vi.Mock).mockResolvedValue([]);
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      void latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(4);
    });

    for (const deferred of fetchesByUrl.values()) {
      deferred.resolve(feedNetworkDataResult());
    }

    await waitForExpectation(() => {
      expect(latestContext!.selectedTag).toBe('A');
    });
  });

  it('coalesces repeated refresh requests for the same station', async () => {
    const feedA = { id: 'feed-a', url: 'https://a.example.com', title: 'Feed A', lastFetched: new Date(0) };
    const firstFetchDeferred = createDeferred<ReturnType<typeof feedNetworkDataResult>>();
    const secondFetchDeferred = createDeferred<ReturnType<typeof feedNetworkDataResult>>();

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
    (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a')]);
    (feedsManager.getFeedById as vi.Mock).mockResolvedValue(feedA);
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock)
      .mockImplementationOnce((_url: string, options?: { signal?: AbortSignal }) => new Promise<ReturnType<typeof feedNetworkDataResult>>((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        firstFetchDeferred.promise.then(
          (value) => {
            options?.signal?.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error) => {
            options?.signal?.removeEventListener('abort', onAbort);
            reject(error);
          }
        );
      }))
      .mockImplementationOnce(() => secondFetchDeferred.promise);
    (convertFeedItemsToArticles as vi.Mock).mockResolvedValue([]);
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      await latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      void latestContext!.refreshFeed();
      void latestContext!.refreshFeed();
      void latestContext!.refreshFeed();
    });

    // Cmd+R aborts the switch fetch, and the burst schedules one replacement.
    const firstSignal = vi.mocked(feedsFetcher.fetchFeedNetworkWithCache).mock.calls[0][1]?.signal;
    expect(firstSignal?.aborted).toBe(true);
    firstFetchDeferred.resolve(feedNetworkDataResult());
    await act(async () => {
      await Promise.resolve();
    });

    await waitForExpectation(() => {
      expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(2);
    });
    secondFetchDeferred.resolve(feedNetworkDataResult());
    await waitForExpectation(() => {
      expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(2);
    });
  });

  it('records a failed station fetch and uses the committed backoff on an immediate re-click', async () => {
    const failedFeed = {
      id: 'feed-a',
      url: 'https://a.example.com',
      title: 'Feed A',
      lastFetched: new Date(0),
      consecutiveFailures: 0,
      lastFailedFetchAt: undefined as Date | undefined,
    };

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
    (feedStore.getAll as vi.Mock).mockImplementation(async () => [stationFeed('feed-a', failedFeed)]);
    (feedsManager.getFeedById as vi.Mock).mockImplementation(async () => ({ ...failedFeed }));
    (feedsManager.updateFeed as vi.Mock).mockImplementation(async (_id, updates) => {
      Object.assign(failedFeed, updates);
      return { ...failedFeed };
    });
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockRejectedValueOnce(new Error('timeout'));
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      await latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(feedsManager.updateFeed).toHaveBeenCalledWith('feed-a', expect.objectContaining({
        consecutiveFailures: 1,
        lastFailedFetchAt: expect.any(Date),
      }));
    });

    const settled = vi.fn();
    const unsubscribe = sourceSelectionBus.subscribe((event) => {
      if (event.type === 'source-refresh-settled') settled();
    });
    try {
      await act(async () => { await latestContext!.selectTag('A'); });
      await waitForExpectation(() => expect(settled).toHaveBeenCalled());
      expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('retries feeds in failure backoff when switching to a different station', async () => {
    const backedOffFeed = {
      id: 'feed-a',
      url: 'https://a.example.com',
      title: 'Feed A',
      lastFetched: new Date(0),
      consecutiveFailures: 2,
      lastFailedFetchAt: new Date(),
    };

    (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
      if (tagName === 'A') {
        return Promise.resolve(['feed-a']);
      }
      if (tagName === 'B') {
        return Promise.resolve(['feed-a']);
      }
      return Promise.resolve([]);
    });
    (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a')]);
    (feedsManager.getFeedById as vi.Mock).mockResolvedValue(backedOffFeed);
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockResolvedValue(feedNetworkDataResult());
    (convertFeedItemsToArticles as vi.Mock).mockResolvedValue([]);
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      await latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      await latestContext!.selectTag('B');
    });

    await waitForExpectation(() => {
      expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(2);
    });
  });

  it('clears failure backoff after a successful station fetch', async () => {
    const recoveredFeed = {
      id: 'feed-a',
      url: 'https://a.example.com',
      title: 'Feed A',
      lastFetched: new Date(0),
      consecutiveFailures: 2,
      lastFailedFetchAt: new Date(Date.now() - (11 * 60_000)),
    };

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
    (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a')]);
    (feedsManager.getFeedById as vi.Mock).mockResolvedValue(recoveredFeed);
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockResolvedValue(feedNetworkDataResult());
    (convertFeedItemsToArticles as vi.Mock).mockResolvedValue([createArticle('hash-a1', 'feed-a')]);
    (articleStore.query as vi.Mock).mockImplementation((query: any) => {
      if (query.feedIds?.includes('feed-a') || query.tagName === 'A') {
        return Promise.resolve({ articles: [createArticle('hash-a1', 'feed-a')], total: 1 });
      }
      return Promise.resolve({ articles: [], total: 0 });
    });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      await latestContext!.selectTag('A');
    });

    await waitForExpectation(() => {
      expect(feedsManager.updateFeed).toHaveBeenCalledWith('feed-a', expect.objectContaining({
        consecutiveFailures: 0,
        lastFetched: expect.any(Date),
      }));
    });
  });

  it.each([false, true])('reconciles the station list after refresh even when no feeds insert articles (first page pending: %s)', async (firstPagePending) => {
    const feedA = { id: 'feed-a', url: 'https://a.example.com', title: 'Feed A', lastFetched: new Date(0) };
    const cachedArticles = [createArticle('hash-a1', 'feed-a')];
    const freshArticles = [
      { ...createArticle('hash-a2', 'feed-a'), publishedDate: '2026-02-26T00:00:00.000Z' },
      cachedArticles[0],
    ];
    const firstPage = createDeferred<Awaited<ReturnType<typeof articleStore.query>>>();
    const network = createDeferred<ReturnType<typeof feedNetworkDataResult>>();
    let committedArticles = cachedArticles;

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
    (feedsManager.getFeedById as vi.Mock).mockResolvedValue(feedA);
    (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a')]);
    vi.mocked(feedsFetcher.fetchFeedNetworkWithCache).mockReturnValueOnce(network.promise);
    vi.mocked(convertFeedItemsToArticles).mockResolvedValue([]);
    vi.mocked(articleStore.query)
      .mockReturnValueOnce(firstPage.promise)
      .mockImplementation(async (query) => ({
        articles: query.countOnly ? [] : committedArticles,
        total: committedArticles.length,
      }));

    const publishSettled = vi.spyOn(sourceSelectionBus, 'publishRefreshSettled');
    try {
      await act(async () => {
        root.render(<FeedProvider><Probe /></FeedProvider>);
      });
      await act(async () => { void latestContext!.selectTag('A'); });
      await waitForExpectation(() => {
        expect(articleStore.query).toHaveBeenCalledWith(expect.objectContaining({ tagName: 'A', includeTotal: false }));
        expect(feedsFetcher.fetchFeedNetworkWithCache).toHaveBeenCalledTimes(1);
      });

      const resolveFirstPage = () => firstPage.resolve({ articles: cachedArticles, total: 0, hasMore: false });
      if (!firstPagePending) {
        await act(async () => { resolveFirstPage(); });
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
        expect(latestContext!.articlesTotalKnown).toBe(true);
      }

      // An independent writer commits a row after the first page was read.
      await act(async () => {
        committedArticles = freshArticles;
        network.resolve(feedNetworkDataResult());
      });
      await waitForExpectation(() => expect(publishSettled).toHaveBeenCalledWith(expect.any(Number), 'tag:A', 0));

      if (firstPagePending) {
        expect(articleStore.query).toHaveBeenCalledTimes(1);
        await act(async () => { resolveFirstPage(); });
      }

      expect(articleStore.query).toHaveBeenCalledTimes(2);
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a2', 'hash-a1']);
      expect(latestContext!.articlesTotalCount).toBe(2);
    } finally {
      publishSettled.mockRestore();
    }
  });

  it('requests article close through the shared close lifecycle when switching stations', async () => {
    const stationAArticles = [createArticle('hash-a1', 'feed-a')];
    const stationBFeedsDeferred = createDeferred<string[]>();

    (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
      if (tagName === 'A') return Promise.resolve(['feed-a']);
      if (tagName === 'B') return stationBFeedsDeferred.promise;
      return Promise.resolve([]);
    });
    (articleStore.query as vi.Mock).mockImplementation((query: any) => {
      const tagName = query.tagName;
      const feedIds = query.feedIds || [];
      if (tagName === 'A' || feedIds.includes('feed-a')) {
        return Promise.resolve({ articles: stationAArticles, total: stationAArticles.length });
      }
      return Promise.resolve({ articles: [], total: 0 });
    });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      void latestContext!.selectTag('A');
    });
    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    await act(async () => {
      latestContext!.selectArticle('hash-a1');
      latestContext!.setArticleViewOverlayPhase('open');
    });
    await waitForExpectation(() => {
      expect(latestContext!.activeArticleHash).toBe('hash-a1');
      expect(latestContext!.articleViewOverlayPhase).toBe('open');
    });

    await act(async () => {
      void latestContext!.selectTag('B');
    });

    expect(latestContext!.articleCloseRequest).toBe(1);
    expect(latestContext!.isArticleClosing).toBe(true);
    expect(latestContext!.activeArticleHash).toBeNull();

    stationBFeedsDeferred.resolve(['feed-b']);
  });

  it('scopes suppress to foreground feeds and boosts the deferred remainder', async () => {
    const feedIds = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'];
    const feeds = feedIds.map((id) => ({
      id,
      url: `https://${id}.example.com`,
      title: id,
      lastFetched: new Date(0),
    }));

    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(feedIds);
    (feedStore.getAll as vi.Mock).mockResolvedValue(feedIds.map((id) => stationFeed(id)));
    (feedsManager.getFeedById as vi.Mock).mockImplementation((id: string) => (
      Promise.resolve(feeds.find((feed) => feed.id === id) ?? null)
    ));
    (feedsFetcher.fetchFeedNetworkWithCache as vi.Mock).mockResolvedValue(feedNetworkDataResult());
    (convertFeedItemsToArticles as vi.Mock).mockResolvedValue([]);
    (articleStore.store as vi.Mock).mockResolvedValue(0);
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });

    act(() => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
    });

    await waitForExpectation(() => expect(latestContext).not.toBeNull());

    await act(async () => {
      void latestContext!.selectTag('Daily');
    });

    // Wait for Phase B to complete: suppress fires after the foreground refresh
    // settles.
    await waitForExpectation(() => {
      expect(suppressFeedsForNextCycleSpy).toHaveBeenCalled();
    });

    // Foreground cap is 6 on switch, so suppress must cover only those 6 —
    // not all 8. The deferred 2 go to boostMany so the background cycle can
    // surface their new articles instead of being suppressed.
    expect(suppressFeedsForNextCycleSpy).toHaveBeenCalledTimes(1);
    const suppressedIds = suppressFeedsForNextCycleSpy.mock.calls[0][0] as string[];
    expect(boostManySpy).toHaveBeenCalledTimes(1);
    const boostedIds = boostManySpy.mock.calls[0][0] as string[];

    expect(suppressedIds).toHaveLength(6);
    expect(boostedIds).toHaveLength(2);
    const feedIdSet = new Set(feedIds);
    for (const id of suppressedIds) {
      expect(feedIdSet.has(id)).toBe(true);
    }
    for (const id of boostedIds) {
      expect(feedIdSet.has(id)).toBe(true);
    }
    const suppressedSet = new Set(suppressedIds);
    for (const id of boostedIds) {
      expect(suppressedSet.has(id)).toBe(false);
    }
    expect([...suppressedIds, ...boostedIds].sort()).toEqual([...feedIds].sort());
  });

  describe('native warm snapshot full reconcile', () => {
    const cachedNews = [createArticle('hash-news-old', 'feed-news')];
    const freshNews = [
      createArticle('hash-news-new', 'feed-news'),
      cachedNews[0],
    ];
    const dailyArticles = [createArticle('hash-daily', 'feed-daily')];

    const mockTwoStations = () => {
      (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
        if (tagName === 'News') return Promise.resolve(['feed-news']);
        if (tagName === 'Daily') return Promise.resolve(['feed-daily']);
        return Promise.resolve([]);
      });
      (feedStore.getAll as vi.Mock).mockResolvedValue([
        stationFeed('feed-news'),
        stationFeed('feed-daily'),
      ]);
      (feedsManager.getFeedById as vi.Mock).mockImplementation((id: string) => (
        Promise.resolve(stationFeed(id))
      ));
    };

    beforeEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(true);
      mockTwoStations();
      vi.spyOn(nativeFeedRefresh, 'runNativeFeedRefresh').mockResolvedValue({
        insertedArticles: 0,
        feedResults: [],
        insertedByFeedId: new Map(),
      });
    });

    afterEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(false);
      vi.mocked(nativeFeedRefresh.runNativeFeedRefresh).mockRestore();
    });

    const renderProvider = async () => {
      act(() => {
        root.render(
          <FeedProvider>
            <Probe />
          </FeedProvider>
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());
    };

    const queryForTag = (query: { tagName?: string; feedIds?: string[] }, tag: string, feedId: string) => (
      query.tagName === tag || (query.feedIds ?? []).includes(feedId)
    );

    it('replaces a warm News snapshot from SQLite when native boostMany inserts 0', async () => {
      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
      }) => {
        if (queryForTag(query, 'News', 'feed-news')) {
          if (query.includeTotal === true && (query.limit ?? 0) > 1) {
            return Promise.resolve({ articles: freshNews, total: freshNews.length });
          }
          return Promise.resolve({ articles: cachedNews, total: cachedNews.length });
        }
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          return Promise.resolve({ articles: dailyArticles, total: dailyArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      boostManySpy.mockClear();
      (articleStore.query as vi.Mock).mockClear();

      await act(async () => {
        void latestContext!.selectTag('News');
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual([
          'hash-news-new',
          'hash-news-old',
        ]);
      });

      expect(boostManySpy).toHaveBeenCalled();
      const pageQuery = (articleStore.query as vi.Mock).mock.calls.find((call) => {
        const q = call[0] as { includeTotal?: boolean; limit?: number };
        return q.includeTotal === true && (q.limit ?? 0) >= cachedNews.length;
      });
      expect(pageQuery).toBeDefined();
      expect((pageQuery![0] as { limit: number }).limit).toBeGreaterThanOrEqual(cachedNews.length);
    });

    it('holds scheduler resume until a Daily-sized in-flight COUNT replaces the snapshot', async () => {
      const snapshot = Array.from({ length: 360 }, (_, index) => (
        createArticle(`hash-daily-old-${index}`, 'feed-daily')
      ));
      const freshDaily = [
        createArticle('hash-daily-today', 'feed-daily'),
        ...snapshot.slice(0, 359),
      ];
      const newsArticles = [createArticle('hash-news-old', 'feed-news')];
      const fullDeferred = createDeferred<{ articles: Article[]; total: number }>();
      const resumeSpy = vi.spyOn(feedScheduler, 'resumeAfterStationSelection');

      (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
        if (tagName === 'News') return Promise.resolve(['feed-news']);
        if (tagName === 'Daily') return Promise.resolve(['feed-daily']);
        return Promise.resolve([]);
      });
      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
      }) => {
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          if (query.includeTotal === true && (query.limit ?? 0) >= 360) {
            return fullDeferred.promise;
          }
          return Promise.resolve({ articles: snapshot, total: 17463 });
        }
        if (queryForTag(query, 'News', 'feed-news')) {
          return Promise.resolve({ articles: newsArticles, total: newsArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles).toHaveLength(360);
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
      });

      resumeSpy.mockClear();

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
        expect(latestContext!.articles).toHaveLength(360);
        expect(latestContext!.articles[0]?.hash).toBe('hash-daily-old-0');
      });

      expect(resumeSpy).not.toHaveBeenCalled();

      await act(async () => {
        fullDeferred.resolve({ articles: freshDaily, total: 17550 });
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles[0]?.hash).toBe('hash-daily-today');
        expect(latestContext!.articlesTotalCount).toBe(17550);
      });
      expect(resumeSpy).toHaveBeenCalled();
      resumeSpy.mockRestore();
    });

    it('re-arms a full replace when Cmd+R cancels an in-flight warm COUNT', async () => {
      const fullDeferreds: Array<ReturnType<typeof createDeferred<{ articles: Article[]; total: number }>>> = [];
      const freshNewsOnRefresh = [
        createArticle('hash-news-today', 'feed-news'),
        cachedNews[0],
      ];

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
      }) => {
        if (queryForTag(query, 'News', 'feed-news')) {
          if (query.includeTotal === true && (query.limit ?? 0) > 1) {
            const deferred = createDeferred<{ articles: Article[]; total: number }>();
            fullDeferreds.push(deferred);
            return deferred.promise;
          }
          return Promise.resolve({ articles: cachedNews, total: cachedNews.length });
        }
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          return Promise.resolve({ articles: dailyArticles, total: dailyArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(fullDeferreds.length).toBeGreaterThanOrEqual(1);
      });

      await act(async () => {
        await latestContext!.refreshFeed();
      });

      await waitForExpectation(() => {
        expect(fullDeferreds.length).toBeGreaterThanOrEqual(2);
      });

      await act(async () => {
        fullDeferreds.forEach((deferred) => {
          deferred.resolve({ articles: freshNewsOnRefresh, total: freshNewsOnRefresh.length });
        });
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual([
          'hash-news-today',
          'hash-news-old',
        ]);
      });
    });

    it('re-arms a full replace when Cmd+R runs before the warm COUNT starts', async () => {
      const fullDeferreds: Array<ReturnType<typeof createDeferred<{ articles: Article[]; total: number }>>> = [];
      const freshNewsOnRefresh = [
        createArticle('hash-news-today', 'feed-news'),
        cachedNews[0],
      ];

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
      }) => {
        if (queryForTag(query, 'News', 'feed-news')) {
          if (query.includeTotal === true && (query.limit ?? 0) > 1) {
            const deferred = createDeferred<{ articles: Article[]; total: number }>();
            fullDeferreds.push(deferred);
            return deferred.promise;
          }
          return Promise.resolve({ articles: cachedNews, total: cachedNews.length });
        }
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          return Promise.resolve({ articles: dailyArticles, total: dailyArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      await act(async () => {
        latestContext!.setArticleViewOverlayPhase('closing');
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });
      expect(fullDeferreds.length).toBe(0);

      await act(async () => {
        await latestContext!.refreshFeed();
      });

      await act(async () => {
        latestContext!.setArticleViewOverlayPhase('closed');
      });

      await waitForExpectation(() => {
        expect(fullDeferreds.length).toBeGreaterThanOrEqual(1);
      });

      await act(async () => {
        fullDeferreds.forEach((deferred) => {
          deferred.resolve({ articles: freshNewsOnRefresh, total: freshNewsOnRefresh.length });
        });
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual([
          'hash-news-today',
          'hash-news-old',
        ]);
      });
    });

    it('does not inherit a Daily warm-full successor onto a News hop', async () => {
      const dailyFullDeferred = createDeferred<{ articles: Article[]; total: number }>();
      const dailySnapshot = [createArticle('hash-daily-old', 'feed-daily')];
      const dailyFresh = [createArticle('hash-daily-today', 'feed-daily')];

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
      }) => {
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          if (query.includeTotal === true && (query.limit ?? 0) > 1) {
            return dailyFullDeferred.promise;
          }
          return Promise.resolve({ articles: dailySnapshot, total: dailySnapshot.length });
        }
        if (queryForTag(query, 'News', 'feed-news')) {
          return Promise.resolve({ articles: cachedNews, total: cachedNews.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-daily-old']);
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      await act(async () => {
        dailyFullDeferred.resolve({ articles: dailyFresh, total: dailyFresh.length });
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
    });

    it('flushes a full page replace after overlay close, not header COUNT only', async () => {
      const fullDeferred = createDeferred<{ articles: Article[]; total: number }>();
      let newsFullQueries = 0;

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
      }) => {
        if (queryForTag(query, 'News', 'feed-news')) {
          if (query.includeTotal === true && (query.limit ?? 0) > 1) {
            newsFullQueries += 1;
            return fullDeferred.promise;
          }
          return Promise.resolve({ articles: cachedNews, total: cachedNews.length });
        }
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          return Promise.resolve({ articles: dailyArticles, total: dailyArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      await act(async () => {
        latestContext!.setArticleViewOverlayPhase('closing');
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });

      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      await act(async () => {
        latestContext!.setArticleViewOverlayPhase('closed');
      });

      await waitForExpectation(() => {
        expect(newsFullQueries).toBeGreaterThan(0);
      });

      await act(async () => {
        fullDeferred.resolve({ articles: freshNews, total: freshNews.length });
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual([
          'hash-news-new',
          'hash-news-old',
        ]);
      });
    });

    it('does not replace in-flight search hits; flushes full reconcile after search exit', async () => {
      const fullDeferred = createDeferred<{ articles: Article[]; total: number }>();
      const searchHits = [createArticle('hash-search', 'feed-news')];

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
        searchText?: string;
      }) => {
        if (query.searchText === 'needle') {
          return Promise.resolve({ articles: searchHits, total: 1 });
        }
        if (queryForTag(query, 'News', 'feed-news')) {
          if (query.includeTotal === true && (query.limit ?? 0) > 1) {
            return fullDeferred.promise;
          }
          return Promise.resolve({ articles: cachedNews, total: cachedNews.length });
        }
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          return Promise.resolve({ articles: dailyArticles, total: dailyArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });

      await act(async () => {
        await latestContext!.searchCurrentSource('needle');
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-search']);
      });

      await act(async () => {
        fullDeferred.resolve({ articles: freshNews, total: freshNews.length });
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-search']);
      });

      await act(async () => {
        await latestContext!.clearArticleListSearch();
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual([
          'hash-news-new',
          'hash-news-old',
        ]);
      });
    });

    it('keeps a load-mored warm snapshot window (limit >= 300, not 100)', async () => {
      const firstPage = Array.from({ length: 100 }, (_, index) => (
        createArticle(`hash-news-${index}`, 'feed-news')
      ));
      const secondPage = Array.from({ length: 200 }, (_, index) => (
        createArticle(`hash-news-more-${index}`, 'feed-news')
      ));
      const loaded = [...firstPage, ...secondPage];
      const freshLoaded = [createArticle('hash-news-fresh', 'feed-news'), ...loaded];
      let newsFalseTotalQueries = 0;

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
        cursor?: unknown;
      }) => {
        if (queryForTag(query, 'News', 'feed-news')) {
          if (query.includeTotal === true && (query.limit ?? 0) >= 300) {
            return Promise.resolve({ articles: freshLoaded, total: freshLoaded.length });
          }
          if (query.includeTotal === true) {
            return Promise.resolve({ articles: firstPage.slice(0, 1), total: 500 });
          }
          newsFalseTotalQueries += 1;
          if (query.cursor || newsFalseTotalQueries > 1) {
            return Promise.resolve({ articles: secondPage, total: 500 });
          }
          return Promise.resolve({ articles: firstPage, total: 0 });
        }
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          return Promise.resolve({ articles: dailyArticles, total: dailyArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles).toHaveLength(100);
      });

      await act(async () => {
        await latestContext!.loadMoreArticles();
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.length).toBeGreaterThanOrEqual(300);
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles[0]?.hash).toBe('hash-news-fresh');
      });

      const warmPageQuery = (articleStore.query as vi.Mock).mock.calls.find((call) => {
        const q = call[0] as { includeTotal?: boolean; limit?: number };
        return q.includeTotal === true && (q.limit ?? 0) >= 300;
      });
      expect(warmPageQuery).toBeDefined();
    });

    it('does not shrink a load-mored list if COUNT returns after load-more finished', async () => {
      const firstPage = Array.from({ length: 100 }, (_, index) => (
        createArticle(`hash-news-${index}`, 'feed-news')
      ));
      const secondPage = Array.from({ length: 200 }, (_, index) => (
        createArticle(`hash-news-more-${index}`, 'feed-news')
      ));
      const loaded = [...firstPage, ...secondPage];
      const freshLoaded = [createArticle('hash-news-fresh', 'feed-news'), ...loaded];
      const fullDeferred = createDeferred<{ articles: Article[]; total: number }>();
      let newsFalseTotalQueries = 0;
      let fullQueryCount = 0;

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        feedIds?: string[];
        includeTotal?: boolean;
        limit?: number;
        cursor?: unknown;
      }) => {
        if (queryForTag(query, 'News', 'feed-news')) {
          if (query.includeTotal === true && (query.limit ?? 0) >= 300) {
            return Promise.resolve({ articles: freshLoaded, total: freshLoaded.length });
          }
          if (query.includeTotal === true && (query.limit ?? 0) > 1) {
            fullQueryCount += 1;
            return fullDeferred.promise;
          }
          if (query.includeTotal === true) {
            return Promise.resolve({ articles: firstPage.slice(0, 1), total: 500 });
          }
          newsFalseTotalQueries += 1;
          if (query.cursor || newsFalseTotalQueries > 1) {
            return Promise.resolve({ articles: secondPage, total: 500 });
          }
          return Promise.resolve({ articles: firstPage, total: 0 });
        }
        if (queryForTag(query, 'Daily', 'feed-daily')) {
          return Promise.resolve({ articles: dailyArticles, total: dailyArticles.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles).toHaveLength(100);
      });

      await act(async () => {
        void latestContext!.selectTag('Daily');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Daily');
      });

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(fullQueryCount).toBeGreaterThan(0);
      });

      await act(async () => {
        await latestContext!.loadMoreArticles();
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.length).toBeGreaterThanOrEqual(300);
      });

      await act(async () => {
        fullDeferred.resolve({ articles: firstPage, total: 500 });
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles[0]?.hash).toBe('hash-news-fresh');
        expect(latestContext!.articles.length).toBeGreaterThanOrEqual(300);
      });
    });

    it('does not issue a competing includeTotal page while cold deferred SQLite owns the skeleton', async () => {
      const coldDeferred = createDeferred<{ articles: Article[]; total: number }>();
      let reconcileStyleQueryCount = 0;

      (articleStore.query as vi.Mock).mockImplementation((query: {
        tagName?: string;
        includeTotal?: boolean;
      }) => {
        if (query.tagName === 'News') {
          if (query.includeTotal === false) {
            return coldDeferred.promise;
          }
          reconcileStyleQueryCount += 1;
          return Promise.resolve({ articles: [], total: 0 });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });

      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });

      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(latestContext!.isLoadingArticles).toBe(true);
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
      });

      expect(latestContext!.isLoadingArticles).toBe(true);
      expect(reconcileStyleQueryCount).toBe(0);
      expect(boostManySpy).toHaveBeenCalled();

      await act(async () => {
        coldDeferred.resolve({ articles: cachedNews, total: cachedNews.length });
      });

      await waitForExpectation(() => {
        expect(latestContext!.isLoadingArticles).toBe(false);
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-news-old']);
      });

      expect(reconcileStyleQueryCount).toBe(0);
    });
  });

  describe('native ingestion failure backoff', () => {
    beforeEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(true);
      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-news']);
      (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-news')]);
      // Rust `record_feed_failure` already bumped the row before the renderer reads it.
      (feedsManager.getFeedById as vi.Mock).mockResolvedValue(
        stationFeed('feed-news', { consecutiveFailures: 1 }),
      );
      (feedStore.getById as vi.Mock).mockResolvedValue(stationFeed('feed-news'));
      vi.spyOn(nativeFeedRefresh, 'runNativeFeedRefresh').mockResolvedValue({
        insertedArticles: 0,
        feedResults: [{ feedId: 'feed-news', status: 'failed', error: 'timeout' }],
        insertedByFeedId: new Map(),
      });
    });

    afterEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(false);
      vi.mocked(nativeFeedRefresh.runNativeFeedRefresh).mockRestore();
    });

    const renderProvider = async () => {
      act(() => {
        root.render(
          <FeedProvider>
            <Probe />
          </FeedProvider>
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());
    };

    const failureWrites = () => (feedsManager.updateFeed as vi.Mock).mock.calls.filter(
      ([, updates]) => (updates as { consecutiveFailures?: number }).consecutiveFailures !== undefined,
    );

    it('does not re-record a native station refresh failure that Rust already persisted', async () => {
      await renderProvider();

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(latestContext!.isLoadingArticles).toBe(false);
      });

      // Same-station re-click runs the foreground (manual) native refresh.
      await act(async () => {
        void latestContext!.selectTag('News');
      });

      await waitForExpectation(() => {
        expect(nativeFeedRefresh.runNativeFeedRefresh).toHaveBeenCalledWith(expect.objectContaining({
          feedIds: ['feed-news'],
        }));
        expect(logger.warn).toHaveBeenCalledWith(
          'FeedContext',
          'Feed fetch failed from UI refresh (native recorded)',
          { feedId: 'feed-news', error: 'timeout' },
        );
      });
      expect(failureWrites()).toEqual([]);
      expect(latestContext!.isLoadingArticles).toBe(false);
      expect(robustnessCount('feedContext.nativeFailureNotReRecorded')).toBeGreaterThanOrEqual(1);
      // Frames still paint in jsdom, so the yield resolves via rAF, not its cap.
      expect(robustnessCount('frameYield.timeout')).toBeUndefined();
    });

    it('wakes a station refresh at scroll idle with a single readiness deadline', async () => {
      await renderProvider();
      await act(async () => { void latestContext!.selectTag('News'); });
      await waitForExpectation(() => expect(latestContext!.isLoadingArticles).toBe(false));
      const refresh = vi.mocked(nativeFeedRefresh.runNativeFeedRefresh);
      refresh.mockClear();
      const timeout = vi.spyOn(window, 'setTimeout');

      try {
        await act(async () => {
          latestContext!.syncArticleListViewport({ isSearchActive: false, isAtTop: false, anchorHash: null, isScrolling: true });
          void latestContext!.selectTag('News');
        });
        expect(refresh).not.toHaveBeenCalled();
        expect(timeout.mock.calls.filter(([, delay]) => delay === 500)).toHaveLength(1);

        expect(timeout.mock.calls.filter(([, delay]) => delay === 50)).toHaveLength(0);
        const idleTimerIndex = timeout.mock.calls.findIndex(([, delay]) => delay === 450);
        const finishScrolling = timeout.mock.calls[idleTimerIndex][0] as () => void;
        window.clearTimeout(timeout.mock.results[idleTimerIndex].value);
        await act(async () => { finishScrolling(); });
        const foreground = refresh.mock.calls.filter(([request]) => request.activityKind === 'foreground');
        expect(foreground).toHaveLength(1);
        expect(foreground[0][0].feedIds).toEqual(['feed-news']);
      } finally {
        timeout.mockRestore();
      }
    });

    it('does not re-record a native single-feed refresh failure', async () => {
      await renderProvider();

      await act(async () => {
        void latestContext!.selectFeed('feed-news', 'https://feed-news.example.com', 'feed-news', {
          forceNetwork: true,
        });
      });

      await waitForExpectation(() => {
        expect(nativeFeedRefresh.runNativeFeedRefresh).toHaveBeenCalledWith(expect.objectContaining({
          feedIds: ['feed-news'],
        }));
        expect(logger.warn).toHaveBeenCalledWith(
          'FeedContext',
          'Feed fetch failed from UI refresh (native recorded)',
          { feedId: 'feed-news', error: 'timeout' },
        );
        expect(latestContext!.isLoadingArticles).toBe(false);
      });
      expect(failureWrites()).toEqual([]);
      expect(robustnessCount('feedContext.nativeFailureNotReRecorded')).toBe(1);
    });

    it('publishes counts from a native foreground feed refresh without recounting or writing refresh state', async () => {
      const counts = { feedId: 'feed-news', articleCount: 31, unreadCount: 17 };
      vi.mocked(nativeFeedRefresh.runNativeFeedRefresh).mockResolvedValue({
        insertedArticles: 1,
        feedResults: [{ ...counts, status: 'changed', insertedCount: 1 }],
        insertedByFeedId: new Map([['feed-news', 1]]),
      });
      const publish = vi.spyOn(feedLibraryMutationBus, 'publishFeedsCountsUpdated');
      try {
        await renderProvider();
        await act(async () => {
          void latestContext!.selectFeed('feed-news', 'https://feed-news.example.com', 'feed-news', {
            forceNetwork: true,
          });
        });
        await waitForExpectation(() => expect(publish).toHaveBeenCalledWith([counts]));
        expect(publish).toHaveBeenCalledTimes(1);
        expect(articleStore.syncFeedCountsBatch).not.toHaveBeenCalled();
        expect(feedsManager.updateFeed).not.toHaveBeenCalled();
      } finally {
        publish.mockRestore();
      }
    });
  });

  describe('async failure containment', () => {
    const renderProvider = async () => {
      act(() => {
        root.render(
          <FeedProvider>
            <Probe />
          </FeedProvider>
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());
    };

    it('logs a station Phase B failure and still clears the switch loading state', async () => {
      const stationArticles = [createArticle('hash-a1', 'feed-a')];
      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
      // Eligibility reads the slim catalog; an IPC failure there rejects Phase B.
      (feedStore.getAll as vi.Mock).mockRejectedValue(new Error('ipc closed'));
      (articleStore.query as vi.Mock).mockResolvedValue({
        articles: stationArticles,
        total: stationArticles.length,
      });

      await renderProvider();
      await act(async () => {
        void latestContext!.selectTag('A');
      });

      await waitForExpectation(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          'FeedContext',
          'Station network refresh phase failed',
          expect.objectContaining({ sourceKey: 'tag:A' }),
        );
        expect(latestContext!.isLoadingArticles).toBe(false);
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
      });
      expect(feedsFetcher.fetchFeedNetworkWithCache).not.toHaveBeenCalled();
      expect(robustnessCount('feedContext.asyncPhaseFailed')).toBeGreaterThanOrEqual(1);
    });

    it('logs a failed smart view query and clears loading onto the empty view', async () => {
      (articleStore.query as vi.Mock).mockRejectedValue(new Error('database is locked'));

      await renderProvider();
      await act(async () => {
        void latestContext!.selectSmartView('unread');
      });

      await waitForExpectation(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          'FeedContext',
          'Smart view query failed',
          expect.objectContaining({ viewType: 'unread' }),
        );
        expect(latestContext!.selectedSmartView).toBe('unread');
        expect(latestContext!.isLoadingArticles).toBe(false);
      });
      expect(latestContext!.articles).toEqual([]);
      expect(robustnessCount('feedContext.asyncPhaseFailed')).toBeGreaterThanOrEqual(1);
    });

    it('re-stashes the header COUNT when the switch total reconcile fails', async () => {
      const fullPage = Array.from({ length: 100 }, (_, index) => createArticle(`hash-${index}`, 'feed-a'));
      let countQueries = 0;
      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-a']);
      (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-a', { lastFetched: new Date() })]);
      (articleStore.query as vi.Mock).mockImplementation((query: { countOnly?: boolean }) => {
        if (query.countOnly) {
          countQueries += 1;
          return Promise.reject(new Error('database is locked'));
        }
        return Promise.resolve({ articles: fullPage, total: fullPage.length });
      });

      await renderProvider();
      await act(async () => {
        void latestContext!.selectTag('A');
      });

      await waitForExpectation(() => {
        expect(latestContext!.articles).toHaveLength(100);
        expect(latestContext!.isLoadingArticles).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
          'FeedContext',
          'Switch header COUNT reconcile failed',
          expect.objectContaining({ sourceKey: 'tag:A' }),
        );
      });
      expect(latestContext!.articlesTotalKnown).toBe(false);
      expect(robustnessCount('feedContext.asyncPhaseFailed')).toBeGreaterThanOrEqual(1);
      const failedCounts = countQueries;

      // A later idle flush (search exit here) retries the COUNT once.
      (articleStore.query as vi.Mock).mockImplementation((query: { countOnly?: boolean }) => {
        if (query.countOnly) {
          countQueries += 1;
          return Promise.resolve({ articles: [], total: 240 });
        }
        return Promise.resolve({ articles: fullPage, total: fullPage.length });
      });
      await act(async () => {
        latestContext!.syncArticleListViewport({ isSearchActive: true, isAtTop: true, anchorHash: null });
      });
      await act(async () => {
        latestContext!.syncArticleListViewport({ isSearchActive: false, isAtTop: true, anchorHash: null });
      });

      await waitForExpectation(() => {
        expect(countQueries).toBe(failedCounts + 1);
        expect(latestContext!.articlesTotalKnown).toBe(true);
        expect(latestContext!.articlesTotalCount).toBe(240);
      });
    });
  });

  describe('occluded window (rAF never fires)', () => {
    beforeEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(true);
      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-news']);
      (feedStore.getAll as vi.Mock).mockResolvedValue([stationFeed('feed-news')]);
      vi.spyOn(nativeFeedRefresh, 'runNativeFeedRefresh').mockResolvedValue({
        insertedArticles: 0,
        feedResults: [],
        insertedByFeedId: new Map(),
      });
      vi.stubGlobal('requestAnimationFrame', () => 1);
      vi.stubGlobal('cancelAnimationFrame', () => {});
    });

    afterEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(false);
      vi.mocked(nativeFeedRefresh.runNativeFeedRefresh).mockRestore();
    });

    it('still runs the station network refresh when frames are suspended', async () => {
      act(() => {
        root.render(
          <FeedProvider>
            <Probe />
          </FeedProvider>
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());

      await act(async () => {
        void latestContext!.selectTag('News');
      });
      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('News');
        expect(latestContext!.isLoadingArticles).toBe(false);
      }, 3000);

      expect(robustnessCount('paintGate.fallbackStart')).toBe(1);
      // An idle same-station refresh can start as soon as it resolves the feed scope.
      await act(async () => {
        void latestContext!.selectTag('News');
      });

      await waitForExpectation(() => {
        expect(nativeFeedRefresh.runNativeFeedRefresh).toHaveBeenCalledWith(expect.objectContaining({
          feedIds: ['feed-news'],
        }));
      }, 3000);
      expect(robustnessCount('frameYield.timeout')).toBeUndefined();
    });
  });

  describe('initial-fetch skeleton hold & progressive reveal for never-fetched stations', () => {
    beforeEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(true);
    });

    afterEach(() => {
      (isNativeFeedIngestionEnabled as unknown as Mock).mockReturnValue(false);
    });

    it('holds skeleton and runs foreground native fetch when clicking a newly imported station without awaitInitialFetch', async () => {
      const stateHistory: Array<{ isLoadingArticles: boolean; articleCount: number }> = [];
      const nativeDeferred = createDeferred<nativeFeedRefresh.NativeFeedRefreshResult>();
      const committedRows: Article[] = [];

      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-new-1']);
      (feedStore.getAll as vi.Mock).mockResolvedValue([
        stationFeed('feed-new-1', { lastFetched: null, lastFailedFetchAt: undefined }),
      ]);
      (articleStore.query as vi.Mock).mockImplementation((query: { tagName?: string }) => {
        if (query.tagName === 'Science') {
          return Promise.resolve({ articles: [...committedRows], total: committedRows.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });
      const nativeSpy = vi.spyOn(nativeFeedRefresh, 'runNativeFeedRefresh').mockImplementation(
        async () => nativeDeferred.promise,
      );

      const HistoryProbe: React.FC = () => {
        latestContext = useFeed();
        stateHistory.push({
          isLoadingArticles: latestContext.isLoadingArticles,
          articleCount: latestContext.articles.length,
        });
        return null;
      };

      act(() => {
        root.render(
          <FeedProvider>
            <HistoryProbe />
          </FeedProvider>,
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());

      await act(async () => {
        void latestContext!.selectTag('Science');
      });

      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Science');
        expect(latestContext!.isLoadingArticles).toBe(true);
        expect(nativeSpy).toHaveBeenCalledTimes(1);
      }, 3000);

      expect(boostManySpy).not.toHaveBeenCalled();
      expect(robustnessCount('sidebarSwitch.coldInitialFetchHold')).toBe(1);
      const skeletonIndex = stateHistory.findIndex((entry) => entry.isLoadingArticles);
      expect(skeletonIndex).toBeGreaterThanOrEqual(0);
      expect(
        stateHistory.slice(skeletonIndex + 1).filter((entry) => !entry.isLoadingArticles && entry.articleCount === 0),
      ).toEqual([]);

      committedRows.push(createArticle('hash-sci-1', 'feed-new-1'));
      nativeDeferred.resolve({
        insertedArticles: 1,
        feedResults: [{ feedId: 'feed-new-1', status: 'changed', insertedCount: 1 }],
        insertedByFeedId: new Map([['feed-new-1', 1]]),
      });

      await waitForExpectation(() => {
        expect(latestContext!.isLoadingArticles).toBe(false);
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-sci-1']);
      }, 3000);

      expect(
        stateHistory.slice(skeletonIndex + 1).filter((entry) => !entry.isLoadingArticles && entry.articleCount === 0),
      ).toEqual([]);
      const durations = getRobustnessSnapshot().durations;
      expect(durations['sidebarSwitch.sqlitePageMs']?.count).toBeGreaterThanOrEqual(1);
      expect(durations['sidebarSwitch.skeletonVisibleMs']?.count).toBeGreaterThanOrEqual(1);
      expect(durations['sidebarSwitch.initialFetchWaitMs']?.count).toBeGreaterThanOrEqual(1);
      nativeSpy.mockRestore();
    });

    it('reveals articles progressively via onFeedComplete before slower feeds in the foreground batch finish', async () => {
      const nativeDeferred = createDeferred<nativeFeedRefresh.NativeFeedRefreshResult>();
      const committedRows: Article[] = [];
      let capturedOnFeedComplete: ((payload: { feedId: string; status: 'changed'; insertedCount: number }) => void) | undefined;

      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-fast', 'feed-slow']);
      (feedStore.getAll as vi.Mock).mockResolvedValue([
        stationFeed('feed-fast', { lastFetched: null, lastFailedFetchAt: undefined }),
        stationFeed('feed-slow', { lastFetched: null, lastFailedFetchAt: undefined }),
      ]);
      (articleStore.query as vi.Mock).mockImplementation((query: { tagName?: string }) => {
        if (query.tagName === 'Tech') {
          return Promise.resolve({ articles: [...committedRows], total: committedRows.length });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });
      const nativeSpy = vi.spyOn(nativeFeedRefresh, 'runNativeFeedRefresh').mockImplementation(
        async (request) => {
          capturedOnFeedComplete = request.onFeedComplete as typeof capturedOnFeedComplete;
          return nativeDeferred.promise;
        },
      );

      act(() => {
        root.render(
          <FeedProvider>
            <Probe />
          </FeedProvider>,
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());

      await act(async () => {
        void latestContext!.selectTag('Tech');
      });

      await waitForExpectation(() => {
        expect(nativeSpy).toHaveBeenCalledTimes(1);
        expect(capturedOnFeedComplete).toBeDefined();
      }, 3000);

      expect(latestContext!.isLoadingArticles).toBe(true);

      committedRows.push(createArticle('hash-fast-1', 'feed-fast'));
      act(() => {
        capturedOnFeedComplete?.({ feedId: 'feed-fast', status: 'changed', insertedCount: 1 });
      });

      await waitForExpectation(() => {
        expect(latestContext!.isLoadingArticles).toBe(false);
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-fast-1']);
      }, 3000);

      nativeDeferred.resolve({
        insertedArticles: 1,
        feedResults: [
          { feedId: 'feed-fast', status: 'changed', insertedCount: 1 },
          { feedId: 'feed-slow', status: 'not-modified', insertedCount: 0 },
        ],
        insertedByFeedId: new Map([['feed-fast', 1]]),
      });

      await waitForExpectation(() => {
        expect(latestContext!.isLoadingArticles).toBe(false);
      });
      nativeSpy.mockRestore();
    });

    it('clears skeleton immediately to honest empty view for an already-fetched station with zero articles', async () => {
      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-empty']);
      (feedStore.getAll as vi.Mock).mockResolvedValue([
        stationFeed('feed-empty', { lastFetched: new Date(), lastFailedFetchAt: undefined }),
      ]);
      (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });

      act(() => {
        root.render(
          <FeedProvider>
            <Probe />
          </FeedProvider>,
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());

      await act(async () => {
        void latestContext!.selectTag('Quiet');
      });

      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Quiet');
        expect(latestContext!.isLoadingArticles).toBe(false);
        expect(latestContext!.articles).toEqual([]);
      }, 3000);

      await waitForExpectation(() => {
        expect(boostManySpy).toHaveBeenCalledWith(['feed-empty']);
      }, 3000);
      expect(robustnessCount('sidebarSwitch.coldInitialFetchHold')).toBeUndefined();
      expect(robustnessCount('sidebarSwitch.emptyWithoutRows')).toBe(1);
    });

    it('records cancelledDuringInitialFetch and aborts the foreground signal on rapid hop away', async () => {
      const nativeDeferred = createDeferred<nativeFeedRefresh.NativeFeedRefreshResult>();
      let capturedSignal: AbortSignal | undefined;

      (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) =>
        Promise.resolve(tagName === 'First' ? ['feed-first'] : ['feed-second']),
      );
      (feedStore.getAll as vi.Mock).mockResolvedValue([
        stationFeed('feed-first', { lastFetched: null, lastFailedFetchAt: undefined }),
        stationFeed('feed-second', { lastFetched: new Date(), lastFailedFetchAt: undefined }),
      ]);
      (articleStore.query as vi.Mock).mockImplementation((query: { tagName?: string }) => {
        if (query.tagName === 'Second') {
          return Promise.resolve({ articles: [createArticle('hash-second', 'feed-second')], total: 1 });
        }
        return Promise.resolve({ articles: [], total: 0 });
      });
      const nativeSpy = vi.spyOn(nativeFeedRefresh, 'runNativeFeedRefresh').mockImplementation(
        async (request) => {
          capturedSignal = request.signal;
          return nativeDeferred.promise;
        },
      );

      act(() => {
        root.render(
          <FeedProvider>
            <Probe />
          </FeedProvider>,
        );
      });
      await waitForExpectation(() => expect(latestContext).not.toBeNull());

      await act(async () => {
        void latestContext!.selectTag('First');
      });

      await waitForExpectation(() => {
        expect(robustnessCount('sidebarSwitch.coldInitialFetchHold')).toBe(1);
        expect(capturedSignal).toBeDefined();
      }, 3000);

      await act(async () => {
        void latestContext!.selectTag('Second');
      });

      await waitForExpectation(() => {
        expect(latestContext!.selectedTag).toBe('Second');
        expect(latestContext!.isLoadingArticles).toBe(false);
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-second']);
      }, 3000);

      expect(capturedSignal?.aborted).toBe(true);
      expect(robustnessCount('sidebarSwitch.cancelledDuringInitialFetch')).toBe(1);

      nativeDeferred.resolve({
        insertedArticles: 0,
        feedResults: [],
        insertedByFeedId: new Map(),
      });
      nativeSpy.mockRestore();
    });
  });
});
