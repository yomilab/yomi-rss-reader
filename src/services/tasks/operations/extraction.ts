import { extractArticleContentFromHtml } from '@/services/articles/articleExtractionService';
import { fetchText } from './fetchText';
import type {
  SavedArticlesBulkUrlFetchTaskPayload, SavedArticlesBulkUrlFetchTaskResult,
  SavedArticlesUrlFetchTaskPayload, SavedArticlesUrlFetchTaskResult,
} from '../helperTaskContracts';

const fetchHtmlForUrl = async (url: string, signal: AbortSignal): Promise<string> => {
  if (signal.aborted) {
    throw new DOMException('Task aborted', 'AbortError');
  }

  if (window.kijiAPI?.fetchHtmlSafe) {
    const result = await window.kijiAPI.fetchHtmlSafe(url);
    if (result.resourceType !== 'html' || !result.html) {
      throw new Error(`Non-HTML content type: ${result.contentType}`);
    }
    return result.html;
  }

  return fetchText(url, signal);
};

export const fetchUrlMetadataTask = async (
  payload: SavedArticlesUrlFetchTaskPayload,
  signal: AbortSignal,
): Promise<SavedArticlesUrlFetchTaskResult> => {
  const { url, parser } = payload;
  const html = await fetchHtmlForUrl(url, signal);
  if (signal.aborted) throw new DOMException('Task aborted', 'AbortError');
  const result = await extractArticleContentFromHtml(url, html, parser);

  if (!result) {
    throw new Error('Failed to parse article');
  }

  return {
    url: result.url,
    title: result.title,
    author: result.author,
    datePublished: result.datePublished,
    content: result.content,
    excerpt: result.excerpt,
    leadImageUrl: result.leadImageUrl,
    domain: result.domain,
  };
};

export const fetchBulkUrlMetadataTask = async (
  payload: SavedArticlesBulkUrlFetchTaskPayload,
  signal: AbortSignal,
): Promise<SavedArticlesBulkUrlFetchTaskResult> => {
  const { urls, concurrency = 3, parser } = payload;
  const results: SavedArticlesUrlFetchTaskResult[] = [];
  const queue = [...urls];

  const workers = Array(Math.min(concurrency, urls.length)).fill(null).map(async () => {
    while (queue.length > 0 && !signal.aborted) {
      const nextUrl = queue.shift();
      if (!nextUrl) break;

      try {
        const metadata = await fetchUrlMetadataTask({ url: nextUrl, parser }, signal);
        results.push(metadata);
      } catch (error) {
        console.warn(`Failed to fetch metadata for ${nextUrl} in bulk task:`, error);
      }
    }
  });

  await Promise.all(workers);
  return { results };
};
