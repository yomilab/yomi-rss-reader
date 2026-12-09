import type { Article } from '@/types/article';
import { getInternedFeedMetadataCount } from '@/services/articles/articleListMemory';
import { getE2eConfig, resolveE2eConfig } from '@/services/e2e/e2eHarness';
import {
  logRendererSessionMemoryAttribution,
  type RendererSessionMemoryAttribution,
} from '@/services/diagnostics/webKitAttribution';

const SESSION_MEMORY_SAMPLE_INTERVAL_MS = 300_000;
const E2E_SAMPLE_INTERVAL_MS = 60_000;

interface RendererSessionMemoryState extends Pick<RendererSessionMemoryAttribution,
  'articlesTotalCount' | 'articleViewOpen' | 'articleListScrollActive' | 'searchActive'> {
  articles: readonly Article[];
}

export function estimateSerializedArticleListKb(articles: readonly Article[]): number {
  if (articles.length === 0) {
    return 0;
  }

  if (articles.length <= 24) {
    return Math.round(JSON.stringify(articles).length / 1024);
  }

  const sampleIndexes = new Set<number>([
    0,
    Math.floor(articles.length / 4),
    Math.floor(articles.length / 2),
    Math.floor((articles.length * 3) / 4),
    articles.length - 1,
  ]);

  let sampleBytes = 0;
  for (const index of sampleIndexes) {
    sampleBytes += JSON.stringify(articles[index]).length;
  }

  const averageRowBytes = sampleBytes / sampleIndexes.size;
  return Math.round((averageRowBytes * articles.length) / 1024);
}

export function startRendererSessionMemoryDiagnostics(
  getState: () => RendererSessionMemoryState,
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  let e2eActive = getE2eConfig() !== null;
  let lastSnapshot: RendererSessionMemoryAttribution | undefined;
  // FeedContext publishes list revisions as new arrays. Keep their identity
  // without retaining older article rows between samples.
  let lastList: WeakSet<readonly Article[]> | undefined;
  const sample = (): void => {
    const { articles, ...state } = getState();
    const loadedArticleCount = articles.length;
    const internFeedCount = getInternedFeedMetadataCount();
    const listUnchanged = lastList?.has(articles) && lastSnapshot?.loadedArticleCount === loadedArticleCount;
    if (
      !e2eActive && listUnchanged && lastSnapshot
      && state.articlesTotalCount === lastSnapshot.articlesTotalCount
      && internFeedCount === lastSnapshot.internFeedCount
      && state.articleViewOpen === lastSnapshot.articleViewOpen
      && state.articleListScrollActive === lastSnapshot.articleListScrollActive
      && state.searchActive === lastSnapshot.searchActive
    ) {
      return;
    }

    const estimatedSerializedListKb = listUnchanged && lastSnapshot
      ? lastSnapshot.estimatedSerializedListKb
      : estimateSerializedArticleListKb(articles);
    if (!listUnchanged) {
      lastList = new WeakSet([articles]);
    }
    lastSnapshot = { ...state, loadedArticleCount, internFeedCount, estimatedSerializedListKb };
    logRendererSessionMemoryAttribution(lastSnapshot);
  };

  sample();
  let timerId: number | null = window.setInterval(
    sample,
    e2eActive ? E2E_SAMPLE_INTERVAL_MS : SESSION_MEMORY_SAMPLE_INTERVAL_MS,
  );
  if (!e2eActive) {
    void resolveE2eConfig().then((config) => {
      if (config && timerId !== null) {
        e2eActive = true;
        window.clearInterval(timerId);
        timerId = window.setInterval(sample, E2E_SAMPLE_INTERVAL_MS);
      }
    });
  }
  return () => {
    if (timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  };
}
