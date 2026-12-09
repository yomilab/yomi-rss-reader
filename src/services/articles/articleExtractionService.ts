import {
  type ContentParser,
  type ContentParserAdapter,
  type ExtractedArticleContent,
  DEFAULT_CONTENT_PARSER,
  countWordsInHtml,
  isContentParser,
} from './extractors/types';

export type { ExtractedArticleContent } from './extractors/types';
export { type ContentParser, DEFAULT_CONTENT_PARSER, CONTENT_PARSER_VALUES } from './extractors/types';

const loadAdapter: Record<ContentParser, () => Promise<ContentParserAdapter>> = {
  defuddle: () => import('./extractors/defuddleAdapter').then((module) => module.defuddleAdapter),
  readability: () => import('./extractors/readabilityAdapter').then((module) => module.readabilityAdapter),
};

// A result only counts when it has readable words. Defuddle can return `<body></body>`
// for an empty page or just a `<script type="application/json">` blob for Next.js pages.
const hasReadableContent = (result: ExtractedArticleContent | null): result is ExtractedArticleContent =>
  !!result && countWordsInHtml(result.content) > 0;

/**
 * Extract structured article content from raw HTML using the user's preferred parser.
 *
 * The optional `parser` argument lets the caller route to a specific adapter; when
 * omitted we fall back to the default parser. If the chosen adapter throws or
 * returns no readable words we transparently retry with the other adapter once so a
 * single-adapter regression cannot break article fetching for the user.
 */
export const extractArticleContentFromHtml = async (
  url: string,
  html: string,
  parser?: ContentParser
): Promise<ExtractedArticleContent | null> => {
  const primary = isContentParser(parser) ? parser : DEFAULT_CONTENT_PARSER;

  try {
    const adapter = await loadAdapter[primary]();
    const result = await adapter.extract(url, html);
    if (hasReadableContent(result)) {
      return result;
    }
  } catch (error) {
    console.warn(`[articleExtraction] ${primary} adapter failed; trying alternate adapter`, error);
  }

  // Try the other registered adapter once before giving up.
  const fallback = primary === 'defuddle' ? 'readability' : 'defuddle';
  try {
    const adapter = await loadAdapter[fallback]();
    const result = await adapter.extract(url, html);
    return hasReadableContent(result) ? result : null;
  } catch (error) {
    console.warn(`[articleExtraction] ${fallback} fallback failed`, error);
    return null;
  }
};
