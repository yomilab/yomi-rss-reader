import { raceWithAbort } from '@/utils/raceWithAbort';
import {
  HELPER_TASK_KIND,
  type ArticleViewPreprocessTaskPayload,
  type FaviconFetchTaskPayload,
  type HelperTaskAnyResult,
  type HelperTaskExecutionInput,
  type OpmlParseTaskPayload,
  type SavedArticlesBulkUrlFetchTaskPayload,
  type SavedArticlesCsvParseTaskPayload,
  type SavedArticlesExportTaskPayload,
  type SavedArticlesImportTaskPayload,
  type SavedArticlesUrlFetchTaskPayload,
} from '@/services/tasks/helperTaskContracts';

// Keep the queue responsive if a caller cancels while its first module is loading.
async function loadOperation<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  const loaded = await raceWithAbort(operation, signal);
  if (signal.aborted) throw new DOMException('Task aborted', 'AbortError');
  return loaded;
}

export const runHelperTask = async (
  input: HelperTaskExecutionInput,
  signal?: AbortSignal,
): Promise<HelperTaskAnyResult> => {
  const abortSignal = signal || new AbortController().signal;

  if (abortSignal.aborted) throw new DOMException('Task aborted', 'AbortError');

  switch (input.kind) {
    case HELPER_TASK_KIND.OPML_PARSE: {
      const { parseOpmlTask } = await loadOperation(import('./operations/opml'), abortSignal);
      return parseOpmlTask(input.payload as OpmlParseTaskPayload);
    }
    case HELPER_TASK_KIND.FAVICON_FETCH: {
      const { fetchFaviconTask } = await loadOperation(import('./operations/favicon'), abortSignal);
      return fetchFaviconTask(input.payload as FaviconFetchTaskPayload, abortSignal);
    }
    case HELPER_TASK_KIND.SAVED_ARTICLES_EXPORT: {
      const { exportSavedArticlesTask } = await loadOperation(import('./operations/savedZip'), abortSignal);
      return exportSavedArticlesTask(input.payload as SavedArticlesExportTaskPayload);
    }
    case HELPER_TASK_KIND.SAVED_ARTICLES_IMPORT: {
      const { importSavedArticlesTask } = await loadOperation(import('./operations/savedZip'), abortSignal);
      return importSavedArticlesTask(input.payload as SavedArticlesImportTaskPayload);
    }
    case HELPER_TASK_KIND.SAVED_ARTICLES_CSV_PARSE: {
      const { parseGenericCsvForUrls } = await loadOperation(import('./operations/savedCsv'), abortSignal);
      return {
        urls: parseGenericCsvForUrls((input.payload as SavedArticlesCsvParseTaskPayload).csvText),
      };
    }
    case HELPER_TASK_KIND.SAVED_ARTICLES_URL_FETCH: {
      const { fetchUrlMetadataTask } = await loadOperation(import('./operations/extraction'), abortSignal);
      return fetchUrlMetadataTask(input.payload as SavedArticlesUrlFetchTaskPayload, abortSignal);
    }
    case HELPER_TASK_KIND.SAVED_ARTICLES_BULK_URL_FETCH: {
      const { fetchBulkUrlMetadataTask } = await loadOperation(import('./operations/extraction'), abortSignal);
      return fetchBulkUrlMetadataTask(
        input.payload as SavedArticlesBulkUrlFetchTaskPayload,
        abortSignal,
      );
    }
    case HELPER_TASK_KIND.ARTICLE_VIEW_PREPROCESS: {
      const { preprocessArticleViewHtml } = await loadOperation(import('@/services/articles/articleViewPreprocessTask'), abortSignal);
      return preprocessArticleViewHtml(input.payload as ArticleViewPreprocessTaskPayload, abortSignal);
    }
    default:
      throw new Error(`Unsupported helper task kind: ${input.kind}`);
  }
};
