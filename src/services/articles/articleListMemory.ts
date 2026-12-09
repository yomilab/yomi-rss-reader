import type { ListFeedMetadata } from '@/lib/tauriClient/contracts';
import type { Feed } from '@/services/feeds/types';
import type { Article, ArticleFeedPresentation } from '@/types/article';

type InternedFeedMetadata = Pick<Article, 'feedUrl'> & ArticleFeedPresentation;

/** One entry per library feed is enough; cap above any realistic feed count. */
const MAX_INTERNED_FEED_METADATA_ENTRIES = 512;

const internedFeedMetadataById = new Map<string, InternedFeedMetadata>();

const rememberInternedFeedMetadata = (feedId: string, metadata: InternedFeedMetadata): InternedFeedMetadata => {
  internedFeedMetadataById.delete(feedId);
  internedFeedMetadataById.set(feedId, metadata);

  while (internedFeedMetadataById.size > MAX_INTERNED_FEED_METADATA_ENTRIES) {
    const oldestKey = internedFeedMetadataById.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    internedFeedMetadataById.delete(oldestKey);
  }

  return metadata;
};

function internFeedMetadata(feedId: string, incoming: InternedFeedMetadata): InternedFeedMetadata {
  const existing = internedFeedMetadataById.get(feedId);
  const matches = existing
    && existing.feedUrl === incoming.feedUrl
    && existing.feedTitle === incoming.feedTitle
    && existing.feedEmoji === incoming.feedEmoji
    && existing.feedFavicon === incoming.feedFavicon
    && existing.feedFaviconStored === incoming.feedFaviconStored
    && existing.feedFaviconColor === incoming.feedFaviconColor
    && existing.feedFaviconHasTransparency === incoming.feedFaviconHasTransparency
    && existing.feedFaviconBgLight === incoming.feedFaviconBgLight
    && existing.feedFaviconBgDark === incoming.feedFaviconBgDark
    && existing.feedImage === incoming.feedImage;
  return rememberInternedFeedMetadata(feedId, matches ? existing : incoming);
}

/**
 * Intern one authoritative metadata object per feed on the page. A cleared
 * favicon, emoji or image replaces any value retained from a previous page.
 */
export function internListFeedMetadata(feedId: string, feed: ListFeedMetadata): InternedFeedMetadata {
  return internFeedMetadata(feedId, {
    feedUrl: feed.url,
    feedTitle: feed.title,
    feedEmoji: feed.emoji ?? undefined,
    feedFavicon: feed.favicon ?? undefined,
    feedFaviconStored: feed.faviconStored,
    feedFaviconColor: feed.faviconColor ?? undefined,
    feedFaviconHasTransparency: feed.faviconHasTransparency ?? undefined,
    feedFaviconBgLight: feed.faviconBgLight ?? undefined,
    feedFaviconBgDark: feed.faviconBgDark ?? undefined,
    feedImage: feed.feedImage ?? undefined,
  });
}

export function internArticleFeedMetadata(article: Article): Article {
  return {
    ...article,
    ...internFeedMetadata(article.feedId, {
      feedUrl: article.feedUrl,
      feedTitle: article.feedTitle,
      feedEmoji: article.feedEmoji,
      feedFavicon: article.feedFavicon,
      feedFaviconStored: article.feedFaviconStored,
      feedFaviconColor: article.feedFaviconColor,
      feedFaviconHasTransparency: article.feedFaviconHasTransparency,
      feedFaviconBgLight: article.feedFaviconBgLight,
      feedFaviconBgDark: article.feedFaviconBgDark,
      feedImage: article.feedImage,
    }),
  };
}

/**
 * Drop metadata fields that article rows never render. Keep podcast/saved-link
 * fields needed when opening an article from the list.
 */
export function slimArticleForList(article: Article): Article {
  const {
    updatedDate: _updatedDate,
    summary: _summary,
    guid: _guid,
    thumbnail: _thumbnail,
    images: _images,
    categories: _categories,
    authors: _authors,
    savedDate: _savedDate,
    ...listArticle
  } = article;

  return { ...listArticle, content: '' };
}

export function prepareArticleForList(article: Article): Article {
  return slimArticleForList(internArticleFeedMetadata(article));
}

export function prepareArticlesForList(articles: Article[]): Article[] {
  if (articles.length === 0) {
    return articles;
  }

  const prepared: Article[] = new Array(articles.length);
  for (let index = 0; index < articles.length; index += 1) {
    prepared[index] = prepareArticleForList(articles[index]);
  }
  return prepared;
}

export function seedArticleFeedMetadataFromFeed(feed: Pick<
  Feed,
  | 'id'
  | 'url'
  | 'title'
  | 'favicon'
  | 'faviconHasTransparency'
  | 'faviconBgLight'
  | 'faviconBgDark'
  | 'image'
>): void {
  rememberInternedFeedMetadata(feed.id, {
    feedUrl: feed.url,
    feedTitle: feed.title,
    feedFavicon: feed.favicon,
    feedFaviconHasTransparency: feed.faviconHasTransparency,
    feedFaviconBgLight: feed.faviconBgLight,
    feedFaviconBgDark: feed.faviconBgDark,
    feedImage: feed.image,
  });
}

export function removeArticleFeedMetadata(feedId: string): void {
  internedFeedMetadataById.delete(feedId);
}

export function clearArticleListMemoryCaches(): void {
  internedFeedMetadataById.clear();
}

export function getInternedFeedMetadataCount(): number {
  return internedFeedMetadataById.size;
}

/** Test-only alias */
export function getInternedFeedMetadataCountForTests(): number {
  return getInternedFeedMetadataCount();
}
