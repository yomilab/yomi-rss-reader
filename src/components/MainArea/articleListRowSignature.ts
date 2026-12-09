import type { Article } from '@/types/article';

/** Legacy row signature for callers that need a string. */
export const getArticleListRowSignature = (article: Article): string => {
  return [
    article.hash,
    article.title,
    article.description,
    article.searchSnippet ?? '',
    article.read ? '1' : '0',
    article.feedTitle ?? '',
    article.feedFavicon ?? '',
    article.feedFaviconHasTransparency ? '1' : '0',
    article.feedFaviconBgLight ?? '',
    article.feedFaviconBgDark ?? '',
    article.publishedDate ?? '',
    article.previewImage ?? '',
  ].join('|');
};

export function areArticleListRowsEqual(previous: Article, next: Article): boolean {
  if (previous === next) return true;

  return (
    previous.hash === next.hash
    && previous.title === next.title
    && previous.feedTitle === next.feedTitle
    && previous.feedEmoji === next.feedEmoji
    && previous.feedFavicon === next.feedFavicon
    && previous.feedFaviconStored === next.feedFaviconStored
    && previous.feedFaviconColor === next.feedFaviconColor
    && previous.feedFaviconHasTransparency === next.feedFaviconHasTransparency
    && previous.feedFaviconBgLight === next.feedFaviconBgLight
    && previous.feedFaviconBgDark === next.feedFaviconBgDark
    && previous.publishedDate === next.publishedDate
    && previous.description === next.description
    && previous.searchSnippet === next.searchSnippet
    && previous.previewImage === next.previewImage
    && previous.read === next.read
    && previous.starred === next.starred
    && previous.saved === next.saved
    && previous.audioUrl === next.audioUrl
    && previous.audioMimeType === next.audioMimeType
    && previous.audioDuration === next.audioDuration
    && previous.episodeNumber === next.episodeNumber
    && previous.seasonNumber === next.seasonNumber
    && previous.duration === next.duration
    && areEnclosuresEqual(previous.enclosures, next.enclosures)
  );
}

function areEnclosuresEqual(previous: Article['enclosures'], next: Article['enclosures']): boolean {
  if (previous === next) return true;
  if (!previous || !next || previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    const left = previous[index];
    const right = next[index];
    if (left.url !== right.url || left.type !== right.type || left.length !== right.length || left.duration !== right.duration) {
      return false;
    }
  }
  return true;
}
