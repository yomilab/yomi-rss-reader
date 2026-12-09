import { slimArticleForList } from '@/services/articles/articleListMemory';
import { savedArticlesManager, type SavedArticleCursor } from '@/services/articles/savedArticlesManager';
import type { Article, SavedArticle } from '@/types/article';
import { savedArticlesSyncEventBus } from '@/services/saved/sync/savedArticlesSyncEventBus';

class SavedArticlesService {
  /**
   * Load articles for Saved smart view from saved storage only.
   */
  async getSavedViewArticles(): Promise<Article[]> {
    return (await this.querySavedViewArticles()).articles;
  }

  /**
   * Query articles for Saved smart view with pagination.
   */
  async querySavedViewArticles(
    limit?: number,
    offset?: number,
    searchText?: string,
    includeTotal?: boolean,
    searchEpoch?: string,
    cursor?: SavedArticleCursor,
  ) {
    const result = await savedArticlesManager.querySavedArticles(
      limit,
      offset,
      searchText,
      includeTotal,
      searchEpoch,
      cursor,
    );
    return {
      articles: result.articles.map((savedArticle) => {
        const article = this.toListArticle(savedArticle);
        const searchSnippet = result.searchSnippets[savedArticle.id];
        return searchSnippet ? { ...article, searchSnippet } : article;
      }),
      total: result.total,
      cancelled: result.cancelled,
      hasMore: result.hasMore,
      nextCursorDate: result.nextCursorDate,
      nextCursorId: result.nextCursorId,
    };
  }

  async saveArticle(article: Article): Promise<SavedArticle> {
    const savedArticle = await savedArticlesManager.saveArticle(article);
    savedArticlesSyncEventBus.publish({
      type: 'saved',
      savedArticleId: savedArticle.id,
      title: savedArticle.title || null,
    });
    return savedArticle;
  }

  async unsaveArticle(savedArticleId: string, articleTitle?: string | null): Promise<void> {
    await savedArticlesManager.unsaveArticle(savedArticleId);
    savedArticlesSyncEventBus.publish({
      type: 'unsaved',
      savedArticleId,
      title: articleTitle || null,
    });
  }

  /** One saved snapshot as a Saved-view list row (null when it is gone). */
  async getSavedViewArticle(savedArticleId: string): Promise<Article | null> {
    const savedArticle = await savedArticlesManager.getSavedArticle(savedArticleId);
    return savedArticle ? this.toListArticle(savedArticle) : null;
  }

  async findSavedArticle(articleHash: string, articleUrl?: string): Promise<SavedArticle | null> {
    return savedArticlesManager.findSavedArticle(articleHash, articleUrl);
  }

  async updateLastReadAt(articleHash: string, articleUrl?: string, lastReadAt: string = new Date().toISOString()): Promise<void> {
    const savedArticle = await savedArticlesManager.findSavedArticle(articleHash, articleUrl);
    if (!savedArticle) return;
    await savedArticlesManager.updateLastReadAt(savedArticle.id, lastReadAt);
  }

  private toListArticle(savedArticle: SavedArticle): Article {
    const isFeedLinked = !!savedArticle.feedId && savedArticle.feedId !== 'clipboard' && savedArticle.feedId !== 'saved';

    return slimArticleForList({
      hash: savedArticle.articleHash,
      title: savedArticle.title,
      description: savedArticle.description,
      content: '',
      link: savedArticle.link,
      author: savedArticle.author,
      publishedDate: savedArticle.publishedDate,
      fetchedDate: savedArticle.savedDate,
      feedId: savedArticle.feedId || 'saved',
      feedUrl: savedArticle.feedUrl || savedArticle.link || '',
      feedTitle: savedArticle.feedTitle,
      feedEmoji: savedArticle.feedEmoji,
      feedFaviconStored: savedArticle.feedFaviconStored,
      feedFaviconColor: savedArticle.feedFaviconColor,
      feedFavicon: savedArticle.feedFavicon,
      feedFaviconHasTransparency: savedArticle.feedFaviconHasTransparency,
      feedFaviconBgLight: savedArticle.feedFaviconBgLight,
      feedFaviconBgDark: savedArticle.feedFaviconBgDark,
      feedImage: savedArticle.feedImage,
      leadImage: savedArticle.leadImage,
      audioUrl: savedArticle.audioUrl,
      audioMimeType: savedArticle.audioMimeType,
      audioDuration: savedArticle.audioDuration,
      previewImage: savedArticle.previewImage,
      enclosures: savedArticle.enclosures,
      duration: savedArticle.duration,
      episodeNumber: savedArticle.episodeNumber,
      seasonNumber: savedArticle.seasonNumber,
      read: true,
      starred: false,
      saved: true,
      savedArticleId: savedArticle.id,
      savedDate: savedArticle.savedDate,
      lastReadAt: savedArticle.lastReadAt,
      isFeedLinked,
    });
  }
}

export const savedArticlesService = new SavedArticlesService();
