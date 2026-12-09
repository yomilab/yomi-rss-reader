import { useLayoutEffect, useRef } from 'react';

/** One moving highlight, clipped to the static placeholder shapes in its pane. */
export function SkeletonShimmer() {
  const overlayRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const pane = overlay?.parentElement;
    if (!overlay || !pane) return;

    const updateClip = () => {
      const bounds = pane.getBoundingClientRect();
      const path: string[] = [];
      for (const shape of pane.querySelectorAll('.skeleton-placeholder')) {
        const rect = shape.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.top >= bounds.bottom || rect.bottom <= bounds.top) continue;
        const x = Math.round(rect.left - bounds.left);
        const y = Math.round(rect.top - bounds.top);
        const right = Math.round(rect.right - bounds.left);
        const bottom = Math.round(rect.bottom - bounds.top);
        const radius = Math.min(
          (right - x) / 2,
          (bottom - y) / 2,
          parseFloat(getComputedStyle(shape).borderTopLeftRadius) || 0,
        );
        path.push(
          `M${x + radius} ${y}H${right - radius}Q${right} ${y} ${right} ${y + radius}`
          + `V${bottom - radius}Q${right} ${bottom} ${right - radius} ${bottom}`
          + `H${x + radius}Q${x} ${bottom} ${x} ${bottom - radius}V${y + radius}Q${x} ${y} ${x + radius} ${y}Z`,
        );
      }
      overlay.style.clipPath = path.length ? `path("${path.join('')}")` : 'inset(50%)';
    };

    if (typeof ResizeObserver === 'undefined') {
      updateClip();
      return;
    }
    const observer = new ResizeObserver(updateClip);
    observer.observe(pane);
    if (pane.firstElementChild) observer.observe(pane.firstElementChild);
    return () => observer.disconnect();
  }, []);

  return <span ref={overlayRef} className="skeleton-shimmer" aria-hidden="true" />;
}
