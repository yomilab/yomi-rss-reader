export interface MediaThumbnail {
  url: string;
  width?: number;
  height?: number;
}

export interface Enclosure {
  url: string;
  type?: string | null;
  length?: number;
  duration?: number;
}

export interface Author {
  name: string;
  email?: string;
  uri?: string;
}

export interface ArticleMediaMetadata {
  leadImage?: string;
  audioUrl?: string;
  audioDuration?: number;
  audioMimeType?: string;
  previewImage?: string;
  enclosures?: Enclosure[];
  duration?: number;
  episodeNumber?: number;
  seasonNumber?: number;
}

export interface ArticleFeedPresentation {
  feedTitle?: string;
  feedEmoji?: string;
  feedFavicon?: string;
  feedFaviconStored?: boolean;
  feedFaviconColor?: string;
  feedFaviconHasTransparency?: boolean;
  feedFaviconBgLight?: string;
  feedFaviconBgDark?: string;
  feedImage?: string;
}

export interface Article extends ArticleMediaMetadata, ArticleFeedPresentation {
  hash: string;
  title: string;
  description: string;
  content: string;
  link?: string;
  author?: string;
  publishedDate?: string;
  fetchedDate: string;
  feedId: string;
  feedUrl: string;
  /** SQLite's raw sort key for the source that produced this list row. */
  listSortDate?: string | null;
  read: boolean;
  lastReadAt?: string;
  starred: boolean;
  saved: boolean;
  savedArticleId?: string;
  savedDate?: string;
  isFeedLinked?: boolean;
  updatedDate?: string;
  summary?: string;
  guid?: string;
  thumbnail?: MediaThumbnail;
  images?: string[];
  categories?: string[];
  authors?: Author[];
  /** Search results only: excerpt of the article text around the match, shown in
   * place of the description when the match is only in the text. */
  searchSnippet?: string;
}

export interface ArticleHighlight {
  id: string;
  text: string;
  color?: string;
  note?: string;
  createdDate: string;
}

export interface SavedArticle extends ArticleMediaMetadata, ArticleFeedPresentation {
  id: string;
  articleHash: string;
  title: string;
  description: string;
  content: string;
  link?: string;
  author?: string;
  publishedDate?: string;
  savedDate: string;
  lastReadAt?: string;
  feedId: string;
  feedUrl: string;
  highlights: ArticleHighlight[];
  notes?: string;
}
