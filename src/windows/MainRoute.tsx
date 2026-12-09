import { App } from '@/App';
import { AppMenuBar } from '@/components/AppMenuBar/AppMenuBar';
import { TrafficLights } from '@/components/TrafficLights/TrafficLights';
import { FeedProvider } from '@/contexts/FeedContext';
import { FeedE2eCollectionHost } from '@/hooks/FeedE2eCollectionHost';
import { useFeedSchedulerLifecycle } from '@/hooks/useAppEffects';
import { isInAppMenuBarOs, readDocumentOs } from '@/services/ui/appMenuModel';

export default function MainRoute() {
  useFeedSchedulerLifecycle();
  const showInAppMenuBar = isInAppMenuBarOs(readDocumentOs());
  return (
    <FeedProvider>
      <FeedE2eCollectionHost />
      <div className={showInAppMenuBar ? 'app-window-shell has-app-menu-bar' : 'app-window-shell'}>
        {showInAppMenuBar ? <AppMenuBar /> : null}
        <div className="app-window-body">
          <TrafficLights hideOnInAppMenuBarOs />
          <App />
        </div>
      </div>
    </FeedProvider>
  );
}
