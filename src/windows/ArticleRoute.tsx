import { ArticleWindow } from '@/components/ArticleWindow/ArticleWindow';
import { TrafficLights } from '@/components/TrafficLights/TrafficLights';
import { useSecondaryWindowPayload } from '@/hooks/useSecondaryWindowPayload';
import './ArticleRoute.css';

export default function ArticleRoute() {
  const { payload: article, errorMessage } = useSecondaryWindowPayload({
    eventName: 'article-window:open',
    loadPayload: () => window.kijiAPI.getArticleWindowData(),
    logCategory: 'ArticleWindow',
    emptyMessage: 'Failed to load article window payload',
  });

  return (
    <>
      <TrafficLights />
      {article ? <ArticleWindow article={article} /> : (
        <main className="tauri-window-placeholder">
          <h1>{errorMessage ? 'Failed to load article' : 'Loading article'}</h1>
          <p>{errorMessage ? 'Open the article again from your library.' : 'Fetching article data…'}</p>
        </main>
      )}
    </>
  );
}
