import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { FeedProvider, useFeed } from '@/contexts/FeedContext';
import type { Article } from '@/types/article';
import { tagsManager } from '@/services/tags/tagsManager';
import * as articleStore from '@/stores/articleStore';
import * as feedStore from '@/stores/feedStore';
import { tauriClient } from '@/lib/tauriClient';
import * as tauriEvents from '@tauri-apps/api/event';
import { feedLibraryMutationBus } from '@/services/ui/feedLibraryMutationBus';
import { logger } from '@/services/logger';
import {
  getRobustnessSnapshot,
  resetRobustnessMetricsForTests,
} from '@/services/diagnostics/robustnessMetrics';

vi.mock('@tauri-apps/api/event', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tauri-apps/api/event')>();
  return { ...actual, listen: vi.fn(actual.listen) };
});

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
  const getAll = vi.fn().mockResolvedValue([]);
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
    updateFeed: vi.fn(),
  },
}));

vi.mock('@/services/tags/tagsManager', () => ({
  tagsManager: {
    getFeedsByTag: vi.fn(),
  },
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

type TestSchedulerEvent = {
  type: string;
  feedId?: string;
  newArticleCount?: number;
  updates?: ReadonlyArray<{ feedId: string; newArticleCount: number }>;
};

const schedulerHarness = vi.hoisted(() => {
  let listener: ((event: TestSchedulerEvent) => void) | null = null;
  return {
    feedScheduler: {
      on: vi.fn((nextListener: (event: TestSchedulerEvent) => void) => {
        listener = nextListener;
        return () => {
          if (listener === nextListener) {
            listener = null;
          }
        };
      }),
      pauseForStationSelection: vi.fn(),
      resumeAfterStationSelection: vi.fn(),
      releaseStationSelectionPause: vi.fn(),
      acknowledgeSidebarInteraction: vi.fn(),
      setActiveStationFocus: vi.fn(),
      clearActiveStationFocus: vi.fn(),
      suppressFeedsForNextCycle: vi.fn(),
      setRuntimeUiState: vi.fn(),
      boostMany: vi.fn(),
    },
    __emitSchedulerEvent: (event: TestSchedulerEvent) => {
      listener?.(event);
    },
  };
});

vi.mock('@/services/scheduler/feedSchedulerService', () => ({
  feedScheduler: schedulerHarness.feedScheduler,
  __emitSchedulerEvent: schedulerHarness.__emitSchedulerEvent,
}));

const __emitSchedulerEvent = schedulerHarness.__emitSchedulerEvent;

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

describe('FeedContext scheduler refresh', () => {
  let latestContext: ReturnType<typeof useFeed> | null = null;
  let root: Root;
  let container: HTMLDivElement;

  const Probe: React.FC = () => {
    latestContext = useFeed();
    return null;
  };

  const renderProvider = async () => {
    await act(async () => {
      root.render(
        <FeedProvider>
          <Probe />
        </FeedProvider>
      );
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetRobustnessMetricsForTests();
    localStorage.clear();
    latestContext = null;
    (feedStore.getCount as vi.Mock).mockResolvedValue(0);
    (feedStore.getById as vi.Mock).mockImplementation((id: string) => {
      if (id === 'feed-1') {
        return Promise.resolve({
          id: 'feed-1',
          title: 'Feed 1',
          url: 'https://feed-1.example.com/rss.xml',
          lastFetched: new Date(),
        });
      }
      if (id === 'feed-2') {
        return Promise.resolve({
          id: 'feed-2',
          title: 'Feed 2',
          url: 'https://feed-2.example.com/rss.xml',
          lastFetched: new Date(),
        });
      }
      return Promise.resolve(null);
    });
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: [], total: 0 });
    (articleStore.store as vi.Mock).mockResolvedValue(0);
    (articleStore.getUnreadCount as vi.Mock).mockResolvedValue(0);
    (articleStore.getArticleCount as vi.Mock).mockResolvedValue(0);
    (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue([]);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('refreshes the active feed when the scheduler inserts new articles', async () => {
    const initialArticles = [createArticle('hash-a1', 'feed-1')];
    const refreshedArticles = [createArticle('hash-a2', 'feed-1'), ...initialArticles];

    (articleStore.query as vi.Mock)
      .mockResolvedValueOnce({ articles: initialArticles, total: initialArticles.length })
      .mockResolvedValueOnce({ articles: refreshedArticles, total: refreshedArticles.length });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-1',
        newArticleCount: 1,
      });
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a2', 'hash-a1']);
      expect(Array.from(latestContext!.newArticleHashes)).toEqual(['hash-a2']);
      expect(latestContext!.articleListScrollRequest?.mode).toBe('top');
    });
    expect(getRobustnessSnapshot().counters['feedContext.asyncPhaseFailed']).toBeUndefined();
  });

  it('refreshes the active feed from batched native progress without recounting committed counts', async () => {
    const initialArticles = [createArticle('hash-a1', 'feed-1')];
    const refreshedArticles = [createArticle('hash-a2', 'feed-1'), ...initialArticles];

    (articleStore.query as vi.Mock)
      .mockResolvedValueOnce({ articles: initialArticles, total: initialArticles.length })
      .mockResolvedValueOnce({ articles: refreshedArticles, total: refreshedArticles.length });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    const { feedScheduler: nativeScheduler } = await vi.importActual<
      typeof import('@/services/scheduler/feedSchedulerService')
    >('@/services/scheduler/feedSchedulerService');
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    const listen = vi.mocked(tauriEvents.listen).mockImplementation(async (event, handler) => {
      handlers.set(event, handler as (event: { payload: unknown }) => void);
      return () => { handlers.delete(event); };
    });
    const feedResults = [
      { feedId: 'feed-1', status: 'changed', insertedCount: 1, articleCount: 2, unreadCount: 1 },
      { feedId: 'feed-2', status: 'changed', insertedCount: 3, articleCount: 3, unreadCount: 3 },
    ];
    const preview = vi.spyOn(tauriClient.scheduler, 'previewNativeCycle').mockImplementation(async (request) => {
      handlers.get('scheduler:native-cycle-feed')?.({ payload: { cycleId: request.cycleId, feeds: feedResults } });
      return {
        queuedCount: 2, executedFeedCount: 2, changedFeeds: 2, notModifiedFeeds: 0,
        failedFeeds: 0, insertedArticles: 4, feedResults,
      };
    });
    const unsubscribe = nativeScheduler.on(__emitSchedulerEvent);

    try {
      await act(async () => { nativeScheduler.boostMany(['feed-1', 'feed-2']); });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a2', 'hash-a1']);
        expect(Array.from(latestContext!.newArticleHashes)).toEqual(['hash-a2']);
      });
      expect(feedLibraryMutationBus.getFeedsCountsUpdated()?.feeds).toContainEqual({
        id: 'feed-1', articleCount: 2, unreadCount: 1,
      });
      expect(articleStore.syncFeedCountsBatch).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      await nativeScheduler.stop();
      preview.mockRestore();
      listen.mockReset();
    }
  });

  it('ignores a feeds-batch-updated event that does not touch the active source', async () => {
    const stationArticles = [createArticle('hash-a1', 'feed-1')];

    (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
      if (tagName === 'Station') {
        return Promise.resolve(['feed-1']);
      }
      return Promise.resolve([]);
    });
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: stationArticles, total: stationArticles.length });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectTag('Station');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feeds-batch-updated',
        updates: [{ feedId: 'feed-2', newArticleCount: 5 }],
      });
      __emitSchedulerEvent({ type: 'cycle-complete' });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    expect(articleStore.query).toHaveBeenCalledTimes(1);
  });

  it('ignores scheduler updates for feeds outside the active station', async () => {
    const stationArticles = [createArticle('hash-a1', 'feed-1')];

    (tagsManager.getFeedsByTag as vi.Mock).mockImplementation((tagName: string) => {
      if (tagName === 'Station') {
        return Promise.resolve(['feed-1']);
      }
      return Promise.resolve([]);
    });
    (articleStore.query as vi.Mock).mockResolvedValue({ articles: stationArticles, total: stationArticles.length });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectTag('Station');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-2',
        newArticleCount: 1,
      });
      __emitSchedulerEvent({ type: 'cycle-complete' });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    expect(articleStore.query).toHaveBeenCalledTimes(1);
  });

  it('keeps the visible list frozen while search is active and applies deferred inserts after search clears', async () => {
    const initialArticles = [createArticle('hash-a1', 'feed-1')];
    const refreshedArticles = [createArticle('hash-a2', 'feed-1'), ...initialArticles];

    (articleStore.query as vi.Mock)
      .mockResolvedValueOnce({ articles: initialArticles, total: initialArticles.length })
      .mockResolvedValueOnce({ articles: refreshedArticles, total: refreshedArticles.length });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    act(() => {
      latestContext!.syncArticleListViewport({
        isSearchActive: true,
        isAtTop: true,
        anchorHash: 'hash-a1',
      });
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-1',
        newArticleCount: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);

    act(() => {
      latestContext!.syncArticleListViewport({
        isSearchActive: false,
        isAtTop: true,
        anchorHash: 'hash-a1',
      });
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a2', 'hash-a1']);
      expect(Array.from(latestContext!.newArticleHashes)).toEqual(['hash-a2']);
    });
  });

  it('defers visible background refreshes until article-list scrolling is idle', async () => {
    const initialArticles = [createArticle('hash-a1', 'feed-1')];
    const refreshedArticles = [createArticle('hash-a2', 'feed-1'), ...initialArticles];
    let queryCount = 0;

    (articleStore.query as vi.Mock).mockReset();
    (articleStore.query as vi.Mock).mockImplementation(() => {
      queryCount += 1;
      if (queryCount === 1) {
        return Promise.resolve({ articles: initialArticles, total: initialArticles.length });
      }
      return Promise.resolve({ articles: refreshedArticles, total: refreshedArticles.length });
    });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    act(() => {
      latestContext!.syncArticleListViewport({
        isSearchActive: false,
        isAtTop: false,
        anchorHash: 'hash-a1',
        isScrolling: true,
      });
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-1',
        newArticleCount: 1,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a2', 'hash-a1']);
      expect(latestContext!.articleListScrollRequest).toEqual(expect.objectContaining({
        mode: 'anchor',
        anchorHash: 'hash-a1',
        preserveScrollTop: expect.any(Number),
        prependedItemCount: 1,
      }));
    });
  });

  it('clears stale scroll-idle deferral when switching article-list sources', async () => {
    const feedOneArticles = [createArticle('hash-a1', 'feed-1')];
    const feedTwoInitialArticles = [createArticle('hash-b1', 'feed-2')];
    const feedTwoRefreshedArticles = [createArticle('hash-b2', 'feed-2'), ...feedTwoInitialArticles];
    let feedTwoQueryCount = 0;

    (articleStore.query as vi.Mock).mockReset();
    (articleStore.query as vi.Mock).mockImplementation((query: { feedIds?: string[] }) => {
      if (query.feedIds?.includes('feed-1')) {
        return Promise.resolve({ articles: feedOneArticles, total: feedOneArticles.length });
      }

      if (query.feedIds?.includes('feed-2')) {
        feedTwoQueryCount += 1;
        const articles = feedTwoQueryCount === 1 ? feedTwoInitialArticles : feedTwoRefreshedArticles;
        return Promise.resolve({ articles, total: articles.length });
      }

      return Promise.resolve({ articles: [], total: 0 });
    });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    act(() => {
      latestContext!.syncArticleListViewport({
        isSearchActive: false,
        isAtTop: false,
        anchorHash: 'hash-a1',
        isScrolling: true,
      });
    });

    await act(async () => {
      await latestContext!.selectFeed('feed-2', 'https://feed-2.example.com/rss.xml', 'Feed 2');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1']);
    });

    act(() => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-2',
        newArticleCount: 1,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b2', 'hash-b1']);
    expect(feedTwoQueryCount).toBe(2);
  });

  it('only refreshes unread view when the scheduler reports new unread inserts', async () => {
    const initialArticles = [createArticle('hash-u1', 'feed-1')];
    const refreshedArticles = [createArticle('hash-u2', 'feed-2'), ...initialArticles];

    (articleStore.query as vi.Mock)
      .mockResolvedValueOnce({ articles: initialArticles, total: initialArticles.length })
      .mockResolvedValueOnce({ articles: refreshedArticles, total: refreshedArticles.length });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectSmartView('unread');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-u1']);
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-2',
        newArticleCount: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-u1']);

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-2',
        newArticleCount: 1,
      });
      __emitSchedulerEvent({ type: 'cycle-complete' });
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-u2', 'hash-u1']);
      expect(Array.from(latestContext!.newArticleHashes)).toEqual(['hash-u2']);
    });
  });

  it('does not refresh the Read view when the scheduler reports new unread inserts', async () => {
    const initialArticles = [createArticle('hash-r1', 'feed-1')];

    (articleStore.query as vi.Mock).mockResolvedValue({
      articles: initialArticles,
      total: initialArticles.length,
    });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectSmartView('read');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-r1']);
    });
    const queryCountAfterSelect = (articleStore.query as vi.Mock).mock.calls.length;

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-2',
        newArticleCount: 1,
      });
      __emitSchedulerEvent({ type: 'cycle-complete' });
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-r1']);
    expect((articleStore.query as vi.Mock).mock.calls.length).toBe(queryCountAfterSelect);
  });

  it('coalesces multiple scheduler feed updates into one visible-source reload', async () => {
    const initialArticles = [createArticle('hash-a1', 'feed-1')];
    const refreshedArticles = [
      createArticle('hash-b1', 'feed-2'),
      createArticle('hash-a2', 'feed-1'),
      ...initialArticles,
    ];

    (articleStore.query as vi.Mock)
      .mockResolvedValueOnce({ articles: initialArticles, total: initialArticles.length })
      .mockResolvedValueOnce({ articles: refreshedArticles, total: refreshedArticles.length });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectSmartView('all');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-1',
        newArticleCount: 1,
      });
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-2',
        newArticleCount: 1,
      });
      __emitSchedulerEvent({ type: 'cycle-complete' });
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1', 'hash-a2', 'hash-a1']);
      expect(articleStore.query).toHaveBeenCalledTimes(2);
    });
  });

  it('drops a stale background refresh when the user switches feeds before it applies', async () => {
    const initialFeedOneArticles = [createArticle('hash-a1', 'feed-1')];
    const refreshedFeedOneArticles = [createArticle('hash-a2', 'feed-1'), ...initialFeedOneArticles];
    const feedTwoArticles = [createArticle('hash-b1', 'feed-2')];
    const backgroundRefreshDeferred = createDeferred<{ articles: Article[]; total: number }>();

    (articleStore.query as vi.Mock).mockImplementation((query: { feedIds?: string[] }) => {
      if (query.feedIds?.includes('feed-1')) {
        if ((articleStore.query as vi.Mock).mock.calls.length === 1) {
          return Promise.resolve({ articles: initialFeedOneArticles, total: initialFeedOneArticles.length });
        }

        return backgroundRefreshDeferred.promise;
      }

      if (query.feedIds?.includes('feed-2')) {
        return Promise.resolve({ articles: feedTwoArticles, total: feedTwoArticles.length });
      }

      return Promise.resolve({ articles: [], total: 0 });
    });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-1',
        newArticleCount: 1,
      });
      await Promise.resolve();
    });

    await act(async () => {
      await latestContext!.selectFeed('feed-2', 'https://feed-2.example.com/rss.xml', 'Feed 2');
    });

    await waitForExpectation(() => {
      expect(latestContext!.selectedFeedId).toBe('feed-2');
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1']);
    });

    await act(async () => {
      backgroundRefreshDeferred.resolve({
        articles: refreshedFeedOneArticles,
        total: refreshedFeedOneArticles.length,
      });
      await Promise.resolve();
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(latestContext!.selectedFeedId).toBe('feed-2');
    expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-b1']);
    expect(latestContext!.newArticleHashes.size).toBe(0);
  });

  it.each([false, true])('reconciles a deep list after a background insert (overlap changed: %s)', async (overlapChanged) => {
    const stored = Array.from({ length: 1300 }, (_, index) => createArticle(`hash-${index}`, 'feed-1'));
    const anchor = stored[880];
    let rows = stored;
    (articleStore.query as vi.Mock).mockImplementation(async (query: {
      cursor?: { hash: string };
      limit: number;
    }) => {
      const offset = query.cursor ? rows.findIndex((row) => row.hash === query.cursor!.hash) + 1 : 0;
      return {
        articles: rows.slice(offset, offset + query.limit),
        total: rows.length,
        hasMore: offset + query.limit < rows.length,
      };
    });
    await renderProvider();
    await act(async () => {
      await latestContext!.selectSmartView('all');
    });
    await waitForExpectation(() => expect(latestContext!.articles).toHaveLength(100));
    for (let page = 1; page < 12; page += 1) {
      await act(async () => {
        await latestContext!.loadMoreArticles();
      });
    }
    expect(latestContext!.articles).toHaveLength(1200);
    act(() => {
      latestContext!.syncArticleListViewport({
        isSearchActive: false,
        isAtTop: false,
        anchorHash: anchor.hash,
        scrollTop: 8_000,
      });
    });
    vi.mocked(articleStore.query).mockClear();
    rows = [createArticle('background-new', 'feed-1'), ...stored];
    if (overlapChanged) {
      rows.splice(2, 1);
    }
    await act(async () => {
      __emitSchedulerEvent({ type: 'feed-updated', feedId: 'feed-1', newArticleCount: 1 });
      __emitSchedulerEvent({ type: 'cycle-complete' });
    });
    await waitForExpectation(() => expect(latestContext!.articles[0]?.hash).toBe('background-new'));
    expect(vi.mocked(articleStore.query).mock.calls.map(([request]) => request.limit)).toEqual(
      overlapChanged ? [200, 1201] : [200],
    );
    expect(latestContext!.articles).toContain(anchor);
    expect(latestContext!.articleListScrollRequest).toMatchObject({
      mode: 'anchor',
      anchorHash: anchor.hash,
      prependedItemCount: overlapChanged ? 0 : 1,
    });
    if (overlapChanged) {
      expect(latestContext!.articles.map((article) => article.hash)).not.toContain(stored[1].hash);
    }
  });

  it('resumes a deferred background apply after load-more finishes', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => createArticle(`hash-a${index}`, 'feed-1'));
    const pageTwo = [createArticle('hash-more', 'feed-1')];
    const refreshed = [createArticle('hash-new', 'feed-1'), ...firstPage, ...pageTwo];
    const loadMoreDeferred = createDeferred<{ articles: Article[]; total: number }>();

    (articleStore.query as vi.Mock).mockImplementation((query: {
      feedIds?: string[];
      includeTotal?: boolean;
      countOnly?: boolean;
      cursor?: { hash: string };
      limit?: number;
    }) => {
      if (!query.feedIds?.includes('feed-1')) {
        return Promise.resolve({ articles: [], total: 0 });
      }
      if (query.cursor) {
        return loadMoreDeferred.promise;
      }
      if (query.includeTotal === false) {
        return Promise.resolve({ articles: firstPage, total: 0 });
      }
      if (query.countOnly) {
        return Promise.resolve({ articles: [], total: 500 });
      }
      const limit = query.limit ?? refreshed.length;
      return Promise.resolve({ articles: refreshed.slice(0, limit), total: 501 });
    });

    await renderProvider();

    await waitForExpectation(() => expect(latestContext).not.toBeNull());
    await act(async () => {
      await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles).toHaveLength(100);
    });

    await act(async () => {
      void latestContext!.loadMoreArticles();
    });

    await waitForExpectation(() => {
      expect(articleStore.query).toHaveBeenCalledWith(expect.objectContaining({
        cursor: expect.objectContaining({ hash: 'hash-a99' }),
      }));
    });

    await act(async () => {
      __emitSchedulerEvent({
        type: 'feed-updated',
        feedId: 'feed-1',
        newArticleCount: 1,
      });
      __emitSchedulerEvent({ type: 'cycle-complete' });
      await Promise.resolve();
    });

    expect(latestContext!.articles.map((article) => article.hash)).not.toContain('hash-new');

    await act(async () => {
      loadMoreDeferred.resolve({ articles: pageTwo, total: 101 });
      await Promise.resolve();
    });

    await waitForExpectation(() => {
      expect(latestContext!.articles.map((article) => article.hash)).toContain('hash-new');
      expect(latestContext!.articles.map((article) => article.hash)).toContain('hash-more');
      expect(Array.from(latestContext!.newArticleHashes)).toContain('hash-new');
    });
  });

  describe('async failure containment', () => {
    it('keeps the scheduler flush alive after a failed background list query', async () => {
      const initialArticles = [createArticle('hash-a1', 'feed-1')];
      const refreshedArticles = [createArticle('hash-a2', 'feed-1'), ...initialArticles];

      (articleStore.query as vi.Mock)
        .mockResolvedValueOnce({ articles: initialArticles, total: initialArticles.length })
        .mockRejectedValueOnce(new Error('database is locked'))
        .mockResolvedValue({ articles: refreshedArticles, total: refreshedArticles.length });

      await renderProvider();
      await waitForExpectation(() => expect(latestContext).not.toBeNull());
      await act(async () => {
        await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
      });

      await act(async () => {
        __emitSchedulerEvent({ type: 'feed-updated', feedId: 'feed-1', newArticleCount: 1 });
        __emitSchedulerEvent({ type: 'cycle-complete' });
      });
      await waitForExpectation(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          'FeedContext',
          'Background list refresh failed',
          expect.objectContaining({ sourceKey: 'feed:feed-1' }),
        );
      });
      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);

      // The next cycle still publishes: the failure did not wedge the flush.
      await act(async () => {
        __emitSchedulerEvent({ type: 'feed-updated', feedId: 'feed-1', newArticleCount: 1 });
        __emitSchedulerEvent({ type: 'cycle-complete' });
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a2', 'hash-a1']);
      });
      // Only the one failed query counts; the successful cycle adds nothing.
      expect(getRobustnessSnapshot().counters['feedContext.asyncPhaseFailed']).toBe(1);
    });

    it('logs a failed station relevance lookup instead of rejecting the flush', async () => {
      const stationArticles = [createArticle('hash-a1', 'feed-1')];
      (tagsManager.getFeedsByTag as vi.Mock).mockResolvedValue(['feed-1']);
      (articleStore.query as vi.Mock).mockResolvedValue({
        articles: stationArticles,
        total: stationArticles.length,
      });

      await renderProvider();
      await waitForExpectation(() => expect(latestContext).not.toBeNull());
      await act(async () => {
        await latestContext!.selectTag('Tech');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1']);
        expect(latestContext!.isLoadingArticles).toBe(false);
      });

      (tagsManager.getFeedsByTag as vi.Mock).mockRejectedValueOnce(new Error('ipc closed'));
      await act(async () => {
        __emitSchedulerEvent({ type: 'feed-updated', feedId: 'feed-1', newArticleCount: 1 });
        __emitSchedulerEvent({ type: 'cycle-complete' });
      });
      await waitForExpectation(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          'FeedContext',
          'Scheduler UI flush failed',
          expect.objectContaining({ sourceKey: 'tag:Tech' }),
        );
      });
      expect(getRobustnessSnapshot().counters['feedContext.asyncPhaseFailed']).toBeGreaterThanOrEqual(1);
    });

    it('restores the non-search list when the search-exit re-query fails', async () => {
      const feedArticles = [createArticle('hash-a1', 'feed-1'), createArticle('hash-a2', 'feed-1')];
      const searchHits = [createArticle('hash-a2', 'feed-1')];
      (articleStore.query as vi.Mock).mockImplementation((query: { searchText?: string }) => (
        Promise.resolve(query.searchText
          ? { articles: searchHits, total: searchHits.length }
          : { articles: feedArticles, total: feedArticles.length })
      ));

      await renderProvider();
      await waitForExpectation(() => expect(latestContext).not.toBeNull());
      await act(async () => {
        await latestContext!.selectFeed('feed-1', 'https://feed-1.example.com/rss.xml', 'Feed 1');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1', 'hash-a2']);
        expect(latestContext!.isLoadingArticles).toBe(false);
      });

      await act(async () => {
        await latestContext!.searchCurrentSource('needle');
      });
      await waitForExpectation(() => {
        expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a2']);
      });

      (articleStore.query as vi.Mock).mockRejectedValue(new Error('database is locked'));
      await act(async () => {
        await latestContext!.clearArticleListSearch();
      });

      expect(latestContext!.articles.map((article) => article.hash)).toEqual(['hash-a1', 'hash-a2']);
      expect(latestContext!.searchStatus).toBe('idle');
      expect(logger.warn).toHaveBeenCalledWith(
        'FeedContext',
        'Search-exit list re-query failed',
        expect.objectContaining({ sourceKey: 'feed:feed-1' }),
      );
      expect(getRobustnessSnapshot().counters['feedContext.asyncPhaseFailed']).toBe(1);
    });
  });
});
