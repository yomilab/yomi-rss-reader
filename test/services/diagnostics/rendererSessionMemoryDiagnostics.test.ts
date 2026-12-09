import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getInternedFeedMetadataCount } from '@/services/articles/articleListMemory';
import { startRendererSessionMemoryDiagnostics } from '@/services/diagnostics/rendererSessionMemoryDiagnostics';
import { logRendererSessionMemoryAttribution } from '@/services/diagnostics/webKitAttribution';
import { getE2eConfig, resolveE2eConfig } from '@/services/e2e/e2eHarness';
import type { Article } from '@/types/article';

vi.mock('@/services/articles/articleListMemory', () => ({ getInternedFeedMetadataCount: vi.fn() }));
vi.mock('@/services/diagnostics/webKitAttribution', () => ({ logRendererSessionMemoryAttribution: vi.fn() }));
vi.mock('@/services/e2e/e2eHarness', () => ({ getE2eConfig: vi.fn(), resolveE2eConfig: vi.fn() }));

const article: Article = {
  hash: 'article-1', title: 'Article', description: '', content: '',
  fetchedDate: '2026-05-28T00:00:00Z', feedId: 'feed-1', feedUrl: 'https://example.test/feed',
  read: false, starred: false, saved: false,
};

describe('rendererSessionMemoryDiagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(getInternedFeedMetadataCount).mockReturnValue(1);
    vi.mocked(getE2eConfig).mockReturnValue(null);
    vi.mocked(resolveE2eConfig).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('checks every five minutes and skips repeated logs and serialization for the same state', () => {
    const toJSON = vi.fn(() => article);
    const state = {
      articles: [{ ...article, toJSON }],
      articlesTotalCount: 1,
      articleViewOpen: false,
      articleListScrollActive: false,
      searchActive: false,
    };
    const readState = vi.fn(() => state);
    const stop = startRendererSessionMemoryDiagnostics(readState);

    vi.advanceTimersByTime(299_999);
    expect(readState).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600_001);
    expect(readState).toHaveBeenCalledTimes(4);
    expect(logRendererSessionMemoryAttribution).toHaveBeenCalledTimes(1);
    expect(toJSON).toHaveBeenCalledTimes(1);

    state.searchActive = true;
    vi.advanceTimersByTime(300_000);
    expect(logRendererSessionMemoryAttribution).toHaveBeenCalledTimes(2);
    expect(logRendererSessionMemoryAttribution).toHaveBeenLastCalledWith(expect.objectContaining({ searchActive: true }));
    expect(toJSON).toHaveBeenCalledTimes(1);

    state.articles = [{ ...article, toJSON }];
    vi.advanceTimersByTime(300_000);
    expect(logRendererSessionMemoryAttribution).toHaveBeenCalledTimes(3);
    expect(toJSON).toHaveBeenCalledTimes(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains minute-by-minute samples when the E2E config resolves', async () => {
    vi.mocked(resolveE2eConfig).mockResolvedValue({
      dir: '/test', feedUrl: '', feedId: 'test-feed', schedulerIntervalMs: 500,
    });
    const articles = [article];
    const stop = startRendererSessionMemoryDiagnostics(() => ({
      articles,
      articlesTotalCount: 1,
      articleViewOpen: false,
      articleListScrollActive: false,
      searchActive: false,
    }));
    await Promise.resolve();

    vi.advanceTimersByTime(120_000);
    expect(logRendererSessionMemoryAttribution).toHaveBeenCalledTimes(3);
    stop();
  });
});
