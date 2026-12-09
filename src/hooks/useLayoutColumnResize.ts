import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { beginLayoutColumnResize, endLayoutColumnResize, type LayoutColumnResizeOwner } from '@/services/ui/layoutColumnResize';

const MIN_COLUMN_WIDTH = 250;
const MAX_COLUMN_WIDTH = 600;

export function useLayoutColumnResize({
  elementRef,
  owner,
  enabled = true,
  width,
  setWidth,
  persistWidth,
}: {
  elementRef: RefObject<HTMLElement | null>;
  owner: LayoutColumnResizeOwner;
  enabled?: boolean;
  width: number;
  setWidth: (width: number) => void;
  persistWidth: (width: number) => Promise<void>;
}) {
  const [isDragging, setIsDragging] = useState(false);
  const stopDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) setIsDragging(false);
    return () => stopDragRef.current?.();
  }, [enabled]);

  const handleBorderMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const element = elementRef.current;
    if (!enabled || !element || stopDragRef.current || !beginLayoutColumnResize(event, owner)) return;

    const startEdge = element.getBoundingClientRect().left;
    let latestWidth = width;
    let frameId: number | null = null;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      moveEvent.preventDefault();
      latestWidth = Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, moveEvent.clientX - startEdge));
      if (frameId !== null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        setWidth(latestWidth);
      });
    };

    const stop = () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', finish);
      window.removeEventListener('blur', finish);
      stopDragRef.current = null;
      endLayoutColumnResize(owner);
    };

    const finish = () => {
      stop();
      setIsDragging(false);
      setWidth(latestWidth);
      void persistWidth(latestWidth).catch((error) => {
        console.error(`Error saving ${owner} width to settings:`, error);
      });
    };

    stopDragRef.current = stop;
    setIsDragging(true);
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', finish);
    window.addEventListener('blur', finish);
  }, [elementRef, enabled, owner, persistWidth, setWidth, width]);

  return { isDragging, handleBorderMouseDown };
}
