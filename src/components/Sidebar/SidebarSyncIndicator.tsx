import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SyncIndicator } from './SyncIndicator';
import { useFeedSavedListEmpty, useFeedUI } from '@/contexts/FeedContext';
import { useFeedRefreshActivity } from '@/hooks/useFeedRefreshActivity';
import { useUserMessageChannel } from '@/hooks/useUserMessageChannel';
import { getAllFeedMetadataCached } from '@/services/feeds/feedMetadataCache';
import { SIDEBAR_INDICATOR_CHANNEL } from '@/services/ui/sidebarIndicatorService';
import { sidebarIndicatorOngoing } from '@/services/ui/sidebarIndicatorText';
import { isInteractiveStationRefreshInProgress, type InteractiveRefreshScopeKind } from '@/services/feeds/feedRefreshActivity';

const MIN_SYNC_DURATION_MS = 500;

export interface FeedRefreshStatusInput {
  displayFeedCount: number;
  isBackgroundFeedRefreshing: boolean;
  interactiveRefreshScopeTotal: number;
  interactiveRefreshCompleted: number;
  interactiveRefreshScopeKind?: InteractiveRefreshScopeKind | null;
  interactiveRefreshScopeLabel?: string;
}

export const formatFeedRefreshStatus = (input: FeedRefreshStatusInput): string => {
  // Never format queue depth (`displayFeedCount`) — it mirrors the internal cap.
  void input.displayFeedCount;
  const label = input.interactiveRefreshScopeLabel?.trim() ?? '';
  const kind = input.interactiveRefreshScopeKind ?? null;
  const total = input.interactiveRefreshScopeTotal;
  const completed = input.interactiveRefreshCompleted;

  if (kind === 'station' && label) {
    if (total > 1 && completed > 0) {
      return sidebarIndicatorOngoing('syncing', { completed, total }, { itemName: label });
    }
    return sidebarIndicatorOngoing('syncing', undefined, { itemName: label });
  }

  if (kind === 'feed' && label) {
    return sidebarIndicatorOngoing('refreshing', undefined, { itemName: label });
  }

  if (total > 1 && completed > 0) {
    return sidebarIndicatorOngoing('syncing', { completed, total }, { subject: 'feeds' });
  }

  if (total > 1 && completed === 0) {
    return sidebarIndicatorOngoing('syncing', undefined, { subject: 'feeds' });
  }

  if (input.isBackgroundFeedRefreshing) {
    return sidebarIndicatorOngoing('syncing', undefined, { subject: 'feeds' });
  }

  return sidebarIndicatorOngoing('syncing', undefined, { subject: 'feeds' });
};

const formatSyncTime = (date: Date | null): string => {
  if (!date) return '';

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dateAtMidnight = new Date(date.getFullYear(), date.getMonth(), date.getDate());

  if (dateAtMidnight.getTime() === today.getTime()) {
    return `Today ${date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  }

  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};

interface SidebarSyncIndicatorProps {
  sidebarIndicatorText: string | null;
  exportProgressText: string | null;
  displayFeedCount: number;
  isBackgroundFeedRefreshing: boolean;
  interactiveRefreshScopeTotal: number;
  interactiveRefreshCompleted: number;
  interactiveRefreshScopeKind: InteractiveRefreshScopeKind | null;
  interactiveRefreshScopeLabel: string;
  isAnyFeedRefreshing: boolean;
  stationRefreshInProgress: boolean;
  showSyncing: boolean;
  totalFeeds: number;
  isSavedListEmpty: boolean;
  lastSyncTime: Date | null;
}

export const SidebarSyncIndicator: React.FC<SidebarSyncIndicatorProps> = ({
  sidebarIndicatorText,
  exportProgressText,
  displayFeedCount,
  isBackgroundFeedRefreshing,
  interactiveRefreshScopeTotal,
  interactiveRefreshCompleted,
  interactiveRefreshScopeKind,
  interactiveRefreshScopeLabel,
  isAnyFeedRefreshing,
  stationRefreshInProgress,
  showSyncing,
  totalFeeds,
  isSavedListEmpty,
  lastSyncTime,
}) => {
  const syncText = useMemo(() => {
    if (sidebarIndicatorText) {
      return sidebarIndicatorText;
    }

    if (exportProgressText) {
      return exportProgressText;
    }

    if (isAnyFeedRefreshing || stationRefreshInProgress) {
      return formatFeedRefreshStatus({
        displayFeedCount,
        isBackgroundFeedRefreshing,
        interactiveRefreshScopeTotal,
        interactiveRefreshCompleted,
        interactiveRefreshScopeKind,
        interactiveRefreshScopeLabel,
      });
    }

    if (showSyncing) {
      return sidebarIndicatorOngoing('syncing');
    }

    if (totalFeeds === 0) {
      return 'No feeds';
    }

    if (isSavedListEmpty) {
      return 'No articles';
    }

    return formatSyncTime(lastSyncTime);
  }, [
    exportProgressText,
    displayFeedCount,
    isBackgroundFeedRefreshing,
    isAnyFeedRefreshing,
    interactiveRefreshCompleted,
    interactiveRefreshScopeKind,
    interactiveRefreshScopeLabel,
    interactiveRefreshScopeTotal,
    lastSyncTime,
    isSavedListEmpty,
    showSyncing,
    sidebarIndicatorText,
    stationRefreshInProgress,
    totalFeeds,
  ]);

  return <SyncIndicator text={syncText} />;
};

/** Refresh activity and status text update only this part of the sidebar. */
export const SidebarSyncStatus = React.memo(function SidebarSyncStatus() {
  const { totalFeeds, feedLibraryVersion } = useFeedUI();
  const isSavedListEmpty = useFeedSavedListEmpty();
  const activity = useFeedRefreshActivity();
  const sidebarIndicatorText = useUserMessageChannel(SIDEBAR_INDICATOR_CHANNEL);
  const exportProgressText = useUserMessageChannel('export-progress');
  const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null);
  const [showSyncing, setShowSyncing] = useState(false);
  const syncStartTimeRef = useRef<number | null>(null);

  useEffect(() => {
    if (activity.isAnyFeedRefreshing && totalFeeds > 0) {
      syncStartTimeRef.current = Date.now();
      setShowSyncing(true);
      return;
    }
    if (syncStartTimeRef.current === null) return;
    const delay = Math.max(0, MIN_SYNC_DURATION_MS - (Date.now() - syncStartTimeRef.current));
    const timeout = window.setTimeout(() => {
      syncStartTimeRef.current = null;
      setShowSyncing(false);
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [activity.isAnyFeedRefreshing, totalFeeds]);

  useEffect(() => {
    if (totalFeeds === 0) {
      setLastSyncTime(null);
      return;
    }

    let cancelled = false;
    const load = async () => {
      try {
        const feeds = await getAllFeedMetadataCached();
        if (cancelled) return;
        let latest = -Infinity;
        for (const { lastFetched } of feeds) {
          if (lastFetched) {
            const time = new Date(lastFetched).getTime();
            if (time > latest) latest = time;
          }
        }
        setLastSyncTime((previous) => {
          if ((previous?.getTime() ?? -Infinity) === latest) return previous;
          return Number.isFinite(latest) ? new Date(latest) : null;
        });
      } catch (error) {
        console.error('Error loading last sync time:', error);
      }
    };
    const idle = typeof window.requestIdleCallback === 'function';
    const id = idle
      ? window.requestIdleCallback(() => { void load(); }, { timeout: 200 })
      : window.setTimeout(() => { void load(); }, 0);
    return () => {
      cancelled = true;
      if (idle) window.cancelIdleCallback(id);
      else window.clearTimeout(id);
    };
  }, [feedLibraryVersion, totalFeeds]);

  return (
    <SidebarSyncIndicator
      {...activity}
      sidebarIndicatorText={sidebarIndicatorText}
      exportProgressText={exportProgressText}
      stationRefreshInProgress={isInteractiveStationRefreshInProgress(activity)}
      showSyncing={showSyncing}
      totalFeeds={totalFeeds}
      isSavedListEmpty={isSavedListEmpty}
      lastSyncTime={lastSyncTime}
    />
  );
});
