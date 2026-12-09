import { lazy, Suspense, useEffect } from 'react';
import { keybindingService } from '@/services/shortcuts/shortcutService';
import type { EmojiSubmenuProps } from './EmojiSubmenu';

const EmojiSubmenu = lazy(() => import('./EmojiSubmenu').then(({ EmojiSubmenu }) => ({ default: EmojiSubmenu })));

export function LazyEmojiSubmenu({ onClose, ...props }: EmojiSubmenuProps & { onClose: () => void }) {
  const { isOpen, anchorEl } = props;
  useEffect(() => {
    if (!isOpen || !anchorEl) return;
    // Escape should dismiss the submenu even while the offline picker loads.
    return keybindingService.register({
      type: 'keydown',
      capture: true,
      priority: 1600,
      handler: (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      },
    });
  }, [anchorEl, isOpen, onClose]);

  if (!isOpen || !anchorEl) return null;
  return (
    <Suspense fallback={null}>
      <EmojiSubmenu {...props} />
    </Suspense>
  );
}
