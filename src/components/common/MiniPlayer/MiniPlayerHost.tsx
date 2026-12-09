import React from 'react';

import { useFeedOverlayActions } from '@/contexts/FeedContext';
import { MiniPlayer } from './MiniPlayer';

/** Connects the mini player to the article deck in the main window. */
export const MiniPlayerHost = React.memo(function MiniPlayerHost() {
  const { selectArticle } = useFeedOverlayActions();
  return <MiniPlayer onOpenArticle={selectArticle} />;
});
