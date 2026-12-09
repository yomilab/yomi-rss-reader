import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { RefObject } from 'react';
import { useArticleListLayoutResize } from '@/components/MainArea/hooks/useArticleListLayoutResize';
import { LAYOUT_COLUMN_RESIZING_CLASS, endLayoutColumnResize } from '@/services/ui/layoutColumnResize';
import { settingsManager } from '@/services/settings';

vi.mock('@/services/settings', () => ({
  settingsManager: {
    getArticleListWidth: vi.fn().mockResolvedValue(350),
    setArticleListWidth: vi.fn().mockResolvedValue(undefined),
  },
}));

const createMouseEvent = (button = 0) => ({
  button,
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
});

describe('useArticleListLayoutResize', () => {
  const articleListRef = { current: document.createElement('div') } as RefObject<HTMLDivElement>;

  beforeEach(() => {
    endLayoutColumnResize();
  });

  afterEach(() => {
    endLayoutColumnResize();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('locks text selection when the 3-column list border is dragged', () => {
    const { result } = renderHook(() => useArticleListLayoutResize({
      articleListRef,
      layout: '3-column',
    }));
    const event = createMouseEvent(0);

    act(() => {
      result.current.handleBorderMouseDown(event);
    });

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(result.current.isDragging).toBe(true);
    expect(document.body.classList.contains(LAYOUT_COLUMN_RESIZING_CLASS)).toBe(true);
  });

  it('does not lock selection in 2-column layout where the list handle is hidden', () => {
    const { result } = renderHook(() => useArticleListLayoutResize({
      articleListRef,
      layout: '2-column',
    }));
    const event = createMouseEvent(0);

    act(() => {
      result.current.handleBorderMouseDown(event);
    });

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(result.current.isDragging).toBe(false);
    expect(document.body.classList.contains(LAYOUT_COLUMN_RESIZING_CLASS)).toBe(false);
  });

  it('releases the lock on mouseup after a 3-column drag', () => {
    const { result } = renderHook(() => useArticleListLayoutResize({
      articleListRef,
      layout: '3-column',
    }));

    act(() => {
      result.current.handleBorderMouseDown(createMouseEvent(0));
    });
    expect(document.body.classList.contains(LAYOUT_COLUMN_RESIZING_CLASS)).toBe(true);

    act(() => {
      document.dispatchEvent(new MouseEvent('mouseup'));
    });

    expect(result.current.isDragging).toBe(false);
    expect(document.body.classList.contains(LAYOUT_COLUMN_RESIZING_CLASS)).toBe(false);
  });

  it('updates once per frame and persists the latest width once even before the next frame', () => {
    const element = articleListRef.current;
    const bounds = vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 0, 350, 600));
    const frames: FrameRequestCallback[] = [];
    const cancelFrame = vi.fn();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    vi.mocked(settingsManager.setArticleListWidth).mockClear();
    const { result, unmount } = renderHook(() => useArticleListLayoutResize({ articleListRef, layout: '3-column' }));

    act(() => {
      result.current.handleBorderMouseDown(createMouseEvent());
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: 420 }));
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: 440 }));
    });
    expect(bounds).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
    expect(result.current.widthStyle?.width).toBe('350px');
    act(() => frames[0](0));
    expect(result.current.widthStyle?.width).toBe('400px');

    act(() => {
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: 490 }));
      document.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(2);
    expect(result.current.widthStyle?.width).toBe('450px');
    expect(settingsManager.setArticleListWidth).toHaveBeenCalledExactlyOnceWith(450);
    unmount();
  });
});
