import { describe, expect, it, vi } from 'vitest';

const record = (hash: string) => ({
  hash,
  feedId: 'feed-1',
  title: `Title ${hash}`,
  description: 'Feed summary',
  content: '',
  link: null,
  author: null,
  publishedDate: '2026-10-20T08:00:00.000Z',
  fetchedDate: '2026-10-20T08:00:00.000Z',
  read: false,
  starred: false,
  saved: false,
  savedArticleId: null,
  lastReadAt: null,
  metadata: null,
  feedUrl: 'https://example.com/rss',
  feedTitle: 'Example',
  feedFavicon: null,
  feedFaviconHasTransparency: null,
  feedFaviconBgLight: null,
  feedFaviconBgDark: null,
  feedImage: null,
});

const { queryMock, faviconsMock } = vi.hoisted(() => ({ queryMock: vi.fn(), faviconsMock: vi.fn() }));

vi.mock('@/lib/tauriClient', async (importOriginal) => {
  const { tauriClient } = await importOriginal<typeof import('@/lib/tauriClient')>();
  return {
    tauriClient: {
      ...tauriClient,
      articles: { ...tauriClient.articles, query: queryMock },
      feeds: { ...tauriClient.feeds, getFavicons: faviconsMock },
    },
  };
});

import { resetSidebarFaviconCacheForTests } from '@/services/favicons/sidebarFaviconCache';
import { query } from '@/stores/articleStore';

describe('articleStore.query search snippets', () => {
  it('attaches the article-text excerpt only to rows the search returned one for', async () => {
    queryMock.mockResolvedValueOnce({
      articles: [record('title-match'), record('body-match')],
      total: 0,
      hasMore: false,
      cancelled: false,
      searchSnippets: { 'body-match': '...the pelican lands on the pier...' },
    });

    const result = await query({ searchText: 'pelican', limit: 50 });

    expect(result.articles.map((article) => article.searchSnippet)).toEqual([
      undefined,
      '...the pelican lands on the pier...',
    ]);
    expect(result.articles[1].description).toBe('Feed summary');
  });

  it('leaves rows untouched when the response has no snippets', async () => {
    queryMock.mockResolvedValueOnce({
      articles: [record('plain')],
      total: 1,
      hasMore: false,
      cancelled: false,
    });

    const result = await query({ limit: 50 });

    expect(result.articles[0]).not.toHaveProperty('searchSnippet');
  });

  it('expands the shared feed dictionary and carries the raw SQLite date across pages and icon clears', async () => {
    const feed = {
      title: 'Viewing Subscription',
      url: 'https://example.com/viewing',
      emoji: '🎧',
      favicon: 'data:image/png;base64,shared',
      faviconStored: true,
      faviconColor: '#332211',
      faviconHasTransparency: false,
      faviconBgLight: null,
      faviconBgDark: null,
      feedImage: null,
    };
    queryMock.mockResolvedValueOnce({
      articles: [record('first'), record('second')],
      total: 0,
      hasMore: true,
      sortDates: ['2026-10-23T00:00:00Z', '2026-10-22T00:00:00.010Z'],
      feedMetaById: { 'feed-1': feed },
    });
    const page = await query({ sort: { field: 'fetchedDate', order: 'desc' }, includeTotal: false, limit: 2 });
    expect(page.hasMore).toBe(true);
    expect(page.articles[1]).toMatchObject({
      feedTitle: feed.title,
      feedUrl: feed.url,
      feedEmoji: feed.emoji,
      feedFavicon: page.articles[0].feedFavicon,
      listSortDate: '2026-10-22T00:00:00.010Z',
    });

    queryMock.mockResolvedValueOnce({
      articles: [record('after'), { ...record('orphan'), feedId: 'deleted', feedFavicon: 'data:orphan' }],
      total: 0,
      hasMore: false,
      feedMetaById: { 'feed-1': { ...feed, emoji: null, favicon: null, faviconStored: false } },
    });
    const next = await query({
      sort: { field: 'fetchedDate', order: 'desc' },
      cursor: { effectiveDate: page.articles[1].listSortDate!, hash: 'second' },
    });
    expect(queryMock).toHaveBeenLastCalledWith(expect.objectContaining({
      cursorDate: '2026-10-22T00:00:00.010Z',
      cursorHash: 'second',
      sortField: 'fetched_date',
    }));
    expect(next.articles[0].feedFavicon).toBeUndefined();
    expect(next.articles[0].feedEmoji).toBeUndefined();
    expect(next.articles[1].feedFavicon).toBe('data:orphan');
  });

  it('uses the shared favicon cache when the caller omits feed blobs', async () => {
    resetSidebarFaviconCacheForTests();
    faviconsMock.mockResolvedValueOnce([{ id: 'feed-1', favicon: 'data:cached' }]);
    const page = {
      articles: [record('first'), record('second')],
      total: 2,
      hasMore: false,
      feedMetaById: {
        'feed-1': {
          title: 'Example',
          url: 'https://example.com/rss',
          emoji: null,
          faviconStored: true,
          faviconColor: null,
          faviconHasTransparency: null,
          faviconBgLight: null,
          faviconBgDark: null,
          feedImage: null,
        },
      },
    };
    queryMock.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    try {
      for (let request = 0; request < 2; request += 1) {
        const result = await query({ omitFeedFavicons: true, limit: 2 });
        expect(result.articles.map((article) => article.feedFavicon)).toEqual(['data:cached', 'data:cached']);
      }
      expect(queryMock).toHaveBeenLastCalledWith(expect.objectContaining({ omitFeedFavicons: true }));
      expect(faviconsMock).toHaveBeenCalledTimes(1);
      expect(faviconsMock).toHaveBeenCalledWith({ ids: ['feed-1'] });
    } finally {
      resetSidebarFaviconCacheForTests();
    }
  });
});
