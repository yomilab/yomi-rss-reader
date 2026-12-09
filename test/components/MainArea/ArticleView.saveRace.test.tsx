import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { Article } from '@/types/article';
import { ARTICLE_VIEW_CLOSE_ANIMATION_MS } from '@/constants';

const mocks = vi.hoisted(() => ({
  findSavedArticle: vi.fn(),
  saveArticle: vi.fn(),
  unsaveArticle: vi.fn(),
  updateSavedStatus: vi.fn(),
  fetchAndParse: vi.fn(),
  getFeedById: vi.fn(),
  sanitizeHtml: vi.fn(),
  articleProbe: vi.fn(),
  preprocessBody: vi.fn(),
  article: undefined as Article | undefined,
  overlay: {
    activeArticleHash: null as string | null,
    articleOpenTrigger: 0,
    articleCloseRequest: 0,
    articleViewOverlayPhase: 'closed',
    requestCloseArticle: vi.fn(),
    completeArticleClose: vi.fn(),
  },
}));

vi.mock('@/contexts/FeedContext', () => ({
  useFeedNavigation: () => ({ selectedSmartView: null }),
  useFeedCollectionActions: () => ({ updateArticleInList: vi.fn() }),
  useFeedOverlay: () => mocks.overlay,
  useFeedArticleInList: () => mocks.article,
}));

vi.mock('@/services/articles/articleStyleSanitizer', () => ({
  sanitizeArticleHtmlStyles: mocks.sanitizeHtml,
}));

vi.mock('@/services/articles/articleContentProcessingService', () => ({
  articleContentProcessingService: { startPreprocessTask: mocks.preprocessBody, clearCache: vi.fn() },
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'article-test' }),
}));

vi.mock('@/services/saved/savedArticlesService', () => ({
  savedArticlesService: {
    findSavedArticle: mocks.findSavedArticle,
    saveArticle: mocks.saveArticle,
    unsaveArticle: mocks.unsaveArticle,
    updateLastReadAt: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@/services/articles/articlesManager', () => ({
  articlesManager: {
    updateSavedStatus: mocks.updateSavedStatus,
    updateLastReadAt: vi.fn().mockResolvedValue(undefined),
    updateReadStatus: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@/services/feeds/feedsManager', () => ({
  feedsManager: {
    getFeedById: mocks.getFeedById,
    updateFeed: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@/services/articles/readerModeService', () => ({
  readerModeService: {
    fetchAndParse: mocks.fetchAndParse,
  },
}));

vi.mock('@/services/articles/postlightParserService', () => ({
  postlightParserService: { parseUrl: vi.fn().mockResolvedValue(null) },
}));

vi.mock('@/services/favicons/faviconFetcher', () => ({
  faviconFetcher: { fetchFavicon: vi.fn().mockResolvedValue(null) },
}));

vi.mock('@/stores/articleStore', () => ({
  getContent: vi.fn().mockResolvedValue(null),
  getSavedContent: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/components/common/ArticleContent', () => ({
  ArticleContent: () => null,
  ArticleContentSkeleton: () => null,
}));

vi.mock('@/components/MainArea/ReaderTextSizeControl', () => ({
  ReaderTextSizeControl: () => null,
}));

vi.mock('@/components/common/ArticlePdf', () => ({
  ArticlePdfViewer: () => null,
}));

vi.mock('@/hooks/useE2eArticleViewProbes', () => ({
  useE2eArticleViewProbes: mocks.articleProbe,
}));

vi.mock('@/components/MainArea/hooks/useArticleViewPerformanceMetrics', () => ({
  useArticleViewPerformanceMetrics: () => ({ handleArticleViewProfilerRender: vi.fn() }),
}));

import { ArticleView } from '@/components/MainArea/ArticleView';
import {
  getRobustnessSnapshot,
  resetRobustnessMetricsForTests,
} from '@/services/diagnostics/robustnessMetrics';

const makeArticle = (hash: string): Article => ({
  hash,
  feedId: 'feed-1',
  title: `Title ${hash}`,
  link: `https://example.com/${hash}`,
  content: '<p>Body content long enough to be saveable as basic mode HTML.</p>',
  description: '',
  pubDate: '2026-01-01T00:00:00.000Z',
  read: false,
  saved: false,
  isFeedLinked: true,
} as unknown as Article);

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
  });
};

const saveButtonAction = (container: HTMLElement) =>
  container.querySelector('[data-widget="save-article"]')?.getAttribute('data-action');

describe('ArticleView handleSaveArticle article-switch race', () => {
  beforeEach(() => {
    resetRobustnessMetricsForTests();
    mocks.findSavedArticle.mockResolvedValue(null);
    mocks.updateSavedStatus.mockResolvedValue(undefined);
    mocks.unsaveArticle.mockResolvedValue(undefined);
    mocks.getFeedById.mockResolvedValue(null);
    mocks.fetchAndParse.mockResolvedValue({ success: false, resourceType: 'html', content: null });
    mocks.sanitizeHtml.mockImplementation((html: string) => html);
    mocks.articleProbe.mockReturnValue({ onPdfFirstPageRendered: vi.fn() });
    mocks.preprocessBody.mockImplementation(async ({ html }) => ({
      promise: Promise.resolve({ html }),
      cancel: vi.fn().mockResolvedValue(undefined),
    }));
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('completes the save but does not mark the newly shown article as saved', async () => {
    const pendingSave = deferred<{ id: string }>();
    mocks.saveArticle.mockReturnValue(pendingSave.promise);
    const articleA = makeArticle('hash-a');
    const articleB = makeArticle('hash-b');

    const { container, rerender } = render(<ArticleView article={articleA} standalone />);
    await flush();
    expect(saveButtonAction(container)).toBe('save-article');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(mocks.saveArticle).toHaveBeenCalledTimes(1);
    expect(mocks.saveArticle.mock.calls[0][0].hash).toBe('hash-a');

    rerender(<ArticleView article={articleB} standalone />);
    await flush();
    expect(saveButtonAction(container)).toBe('save-article');

    await act(async () => {
      pendingSave.resolve({ id: 'saved-a' });
    });
    await flush();

    // Persistence for A still completed.
    expect(mocks.updateSavedStatus).toHaveBeenCalledWith('feed-1', 'hash-a', true, 'saved-a');
    // B's view must not flip to "saved" from A's late result.
    expect(saveButtonAction(container)).toBe('save-article');
    expect(getRobustnessSnapshot().counters['ui.saveRaceViewUpdateSkipped']).toBe(1);
  });

  it('still marks the article saved when it stays shown', async () => {
    mocks.saveArticle.mockResolvedValue({ id: 'saved-a' });
    const { container } = render(<ArticleView article={makeArticle('hash-a')} standalone />);
    await flush();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
    });
    await flush();

    expect(saveButtonAction(container)).toBe('unsave-article');
    expect(getRobustnessSnapshot().counters['ui.saveRaceViewUpdateSkipped']).toBeUndefined();
  });

  it('sanitizes each body revision once and reuses processed HTML through save and scroll updates', async () => {
    mocks.saveArticle.mockResolvedValue({ id: 'saved-a' });
    const article = makeArticle('hash-a');
    const { container, rerender } = render(<ArticleView article={article} standalone />);
    await flush();
    expect(mocks.sanitizeHtml).toHaveBeenCalledExactlyOnceWith(article.content);

    fireEvent.keyDown(window, { key: 's', bubbles: true, cancelable: true });
    await flush();
    expect(saveButtonAction(container)).toBe('unsave-article');
    const scroll = container.querySelector<HTMLElement>('.article-view-scroll')!;
    scroll.scrollTop = 50;
    fireEvent.scroll(scroll);
    expect(mocks.sanitizeHtml).toHaveBeenCalledTimes(1);
    expect(mocks.preprocessBody).toHaveBeenCalledTimes(1);

    const revision = { ...article, content: article.content.replace('Body', 'Text') };
    rerender(<ArticleView article={revision} standalone />);
    await flush();
    expect(mocks.sanitizeHtml.mock.calls).toEqual([[article.content], [revision.content]]);
    expect(mocks.preprocessBody).toHaveBeenCalledTimes(2);
  });

  it('releases the embedded reader body when the deck finishes closing', async () => {
    vi.useFakeTimers();
    const article = makeArticle('embedded');
    mocks.article = article;
    Object.assign(mocks.overlay, {
      activeArticleHash: article.hash,
      articleOpenTrigger: 1,
      articleViewOverlayPhase: 'open',
    });
    mocks.getFeedById.mockResolvedValue({ readerModeEnabled: true });
    const readerContent = { content: '<p>Reader content</p>', textContent: 'Reader content', title: article.title, length: 14, excerpt: '' };
    mocks.fetchAndParse.mockResolvedValue({ success: true, content: readerContent });
    const { rerender } = render(<ArticleView deckOpen />);
    await flush();
    expect(mocks.articleProbe).toHaveBeenLastCalledWith(expect.objectContaining({ readerContent }));

    Object.assign(mocks.overlay, { articleCloseRequest: 1, articleViewOverlayPhase: 'closing' });
    rerender(<ArticleView deckOpen={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(ARTICLE_VIEW_CLOSE_ANIMATION_MS); });
    expect(mocks.overlay.completeArticleClose).toHaveBeenCalledTimes(1);
    expect(mocks.articleProbe).toHaveBeenLastCalledWith(expect.objectContaining({ articleToShow: null, readerContent: null }));
  });
});
