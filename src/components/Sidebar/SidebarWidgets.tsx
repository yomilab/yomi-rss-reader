import React from 'react';
import { Refresh as RefreshIcon, Add as AddIcon } from '@/components/common/Icons';
import { useFeedCollectionActions, useFeedNavigation } from '@/contexts/FeedContext';
import { TOOLTIPS } from '@/config/tooltips';
import { useFeedRefreshActivity } from '@/hooks/useFeedRefreshActivity';
import { isInteractiveStationRefreshInProgress } from '@/services/feeds/feedRefreshActivity';
import { SHORTCUT_LABELS, withShortcutHint } from '@/services/shortcuts/shortcutService';
import { UpdatePromptButton } from './UpdatePromptButton';
import './SidebarWidgets.css';

interface SidebarWidgetsProps {
  onAddFeed: () => void;
}

function SidebarRefreshIcon() {
  const activity = useFeedRefreshActivity();
  const spinning = activity.isAnyFeedRefreshing || isInteractiveStationRefreshInProgress(activity);
  return (
    <span className={`icon ${spinning ? 'is-spinning' : ''}`}>
      <RefreshIcon sx={{ fontSize: 'var(--widget-button-icon-size)' }} />
    </span>
  );
}

export const SidebarWidgets = React.memo(function SidebarWidgets({ onAddFeed }: SidebarWidgetsProps) {
  const { refreshFeed } = useFeedCollectionActions();
  const {
    selectedFeedId,
    selectedTag,
    selectedSmartView,
  } = useFeedNavigation();
  const handleRefresh = async () => {
    if (selectedFeedId || selectedTag || selectedSmartView) {
      await refreshFeed();
    }
  };

  const refreshTooltip = withShortcutHint(TOOLTIPS.sidebar.refresh, SHORTCUT_LABELS.REFRESH_FEED);
  const addFeedTooltip = withShortcutHint(TOOLTIPS.sidebar.addFeed, SHORTCUT_LABELS.ADD_FEED);
  const hasRefreshableSelection = Boolean(selectedFeedId || selectedTag || selectedSmartView);

  return (
    <div className="is-flex is-gap-1 is-align-items-center" data-section="sidebar-widgets">
      <button
        className="button is-text is-small has-no-drag"
        onClick={handleRefresh}
        aria-label={refreshTooltip}
        title={refreshTooltip}
        disabled={!hasRefreshableSelection}
        data-widget="refresh"
      >
        <SidebarRefreshIcon />
      </button>
      <button
        className="button is-text is-small has-no-drag"
        onClick={onAddFeed}
        aria-label={addFeedTooltip}
        title={addFeedTooltip}
        data-widget="add-feed"
      >
        <span className="icon">
          <AddIcon sx={{ fontSize: 'var(--widget-button-icon-size)' }} />
        </span>
      </button>
      <UpdatePromptButton />
    </div>
  );
});
