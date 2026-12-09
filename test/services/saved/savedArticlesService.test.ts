import { beforeEach, describe, expect, it, vi } from "vitest";

import { savedArticlesService } from "@/services/saved/savedArticlesService";
import { savedArticlesSyncEventBus } from "@/services/saved/sync/savedArticlesSyncEventBus";
import type { SavedArticleRecord } from "@/lib/tauriClient/contracts";
import type { Article } from "@/types/article";

const ipc = vi.hoisted(() => ({
  articlesGet: vi.fn(),
  savedQuery: vi.fn(),
  savedCreate: vi.fn(),
  savedGet: vi.fn(),
  savedDelete: vi.fn(),
}));

vi.mock("@/lib/tauriClient", () => ({
  tauriClient: {
    articles: { get: ipc.articlesGet },
    saved: {
      query: ipc.savedQuery,
      create: ipc.savedCreate,
      get: ipc.savedGet,
      deleteSaved: ipc.savedDelete,
    },
  },
}));

vi.mock("@/services/saved/sync/savedArticlesSyncEventBus", () => ({
  savedArticlesSyncEventBus: { publish: vi.fn() },
}));

const makeArticle = (): Article => ({
  hash: "hash-1",
  title: "Saved title",
  description: "Saved description",
  content: "Saved content",
  link: "https://example.com/post",
  fetchedDate: "2026-02-15T10:00:00.000Z",
  feedId: "saved",
  feedUrl: "https://example.com/post",
  read: true,
  starred: false,
  saved: true,
  savedArticleId: "saved-1",
});

const makeRecord = (overrides: Partial<SavedArticleRecord> = {}): SavedArticleRecord => ({
  id: "saved-1",
  articleHash: "hash-1",
  title: "Saved title",
  description: "Saved description",
  content: "",
  link: "https://example.com/post",
  author: null,
  publishedDate: "2026-02-14T09:30:00.000Z",
  savedDate: "2026-02-15T10:00:00.000Z",
  lastReadAt: null,
  feedId: "feed-1",
  feedUrl: null,
  feedTitle: null,
  feedFavicon: null,
  feedFaviconHasTransparency: null,
  feedFaviconBgLight: null,
  feedFaviconBgDark: null,
  feedImage: null,
  previewImage: null,
  metadata: null,
  highlights: [],
  notes: null,
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
});

describe("SavedArticlesService.querySavedViewArticles", () => {
  it("uses one slim query for linked rows and preserves feed and podcast display fields", async () => {
    const date = "2026-02-15T10:00:00.000Z";
    const records = Array.from({ length: 100 }, (_, index) => makeRecord({
      id: `saved-${index}`,
      articleHash: `hash-${index}`,
      metadata: {
        leadImage: "https://example.com/preview.jpg",
        enclosures: [{ url: "https://example.com/ep.mp3", type: "audio/mpeg" }],
        duration: 31,
        seasonNumber: 2,
        episodeNumber: 8,
      },
    }));
    ipc.savedQuery.mockResolvedValue({
      articles: records,
      total: 150,
      cancelled: false,
      hasMore: true,
      nextCursorDate: date,
      nextCursorId: "saved-99",
      feedMetaById: {
        "feed-1": {
          title: "Feed One",
          url: "https://example.com/rss",
          emoji: "🎧",
          favicon: "data:image/png;base64,feedone",
          faviconStored: true,
          faviconColor: "#332211",
          faviconHasTransparency: false,
          faviconBgLight: "#ffffff",
          faviconBgDark: "#000000",
          feedImage: "https://example.com/feed.jpg",
        },
      },
    });

    const page = await savedArticlesService.querySavedViewArticles(100, undefined, undefined, false, undefined, {
      date,
      id: "saved-previous",
    });

    expect(ipc.savedQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      limit: 100,
      includeContent: false,
      cursorDate: date,
      cursorId: "saved-previous",
    }));
    expect(ipc.articlesGet).not.toHaveBeenCalled();
    expect(ipc.savedGet).not.toHaveBeenCalled();
    expect(page).toMatchObject({ hasMore: true, nextCursorDate: date, nextCursorId: "saved-99" });
    expect(page.articles).toHaveLength(100);
    expect(page.articles.every((article) => article.content === "")).toBe(true);
    expect(page.articles[0]).toMatchObject({
      savedArticleId: "saved-0",
      isFeedLinked: true,
      feedTitle: "Feed One",
      feedUrl: "https://example.com/rss",
      feedEmoji: "🎧",
      feedFavicon: "data:image/png;base64,feedone",
      feedFaviconStored: true,
      feedFaviconColor: "#332211",
      feedFaviconHasTransparency: false,
      feedImage: "https://example.com/feed.jpg",
      previewImage: "https://example.com/preview.jpg",
      publishedDate: "2026-02-14T09:30:00.000Z",
      enclosures: [{ url: "https://example.com/ep.mp3", type: "audio/mpeg" }],
      duration: 31,
      seasonNumber: 2,
      episodeNumber: 8,
    });
  });

  it("attaches body excerpts by saved snapshot ID and preserves orphaned metadata", async () => {
    ipc.savedQuery.mockResolvedValue({
      articles: [makeRecord(), makeRecord({
        id: "body-match",
        articleHash: "body-hash",
        feedId: "deleted-feed",
        feedTitle: "Offline Feed",
        feedFavicon: "data:image/png;base64,offline",
      })],
      total: 2,
      searchSnippets: { "body-match": "...slow-cooked cassoulet with beans." },
    });

    const result = await savedArticlesService.querySavedViewArticles(50, 0, "cassoulet");
    expect(result.articles.map((article) => article.searchSnippet)).toEqual([
      undefined,
      "...slow-cooked cassoulet with beans.",
    ]);
    expect(result.articles[1]).toMatchObject({ feedTitle: "Offline Feed", feedFavicon: "data:image/png;base64,offline" });
    expect(ipc.articlesGet).not.toHaveBeenCalled();
  });
});

describe("SavedArticlesService sync events", () => {
  it("publishes folder-sync events after save", async () => {
    ipc.savedGet.mockResolvedValue(makeRecord({ content: "Saved content" }));

    const saved = await savedArticlesService.saveArticle(makeArticle());

    expect(saved.content).toBe("Saved content");
    expect(savedArticlesSyncEventBus.publish).toHaveBeenCalledWith({
      type: "saved",
      savedArticleId: "saved-1",
      title: "Saved title",
    });
  });

  it("publishes folder-sync events after unsave", async () => {
    await savedArticlesService.unsaveArticle("saved-1", "Saved title");

    expect(savedArticlesSyncEventBus.publish).toHaveBeenCalledWith({
      type: "unsaved",
      savedArticleId: "saved-1",
      title: "Saved title",
    });
  });
});
