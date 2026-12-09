import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type ArticlePdfElement from '@/components/common/ArticlePdf/ArticlePdfElement';

const mocks = vi.hoisted(() => ({
  loadBytes: vi.fn(),
  getDocument: vi.fn(),
}));

vi.mock('@/services/articles/pdfInlineService', () => ({ loadPdfBytes: mocks.loadBytes }));
vi.mock('pdfjs-dist', () => ({ getDocument: mocks.getDocument, GlobalWorkerOptions: {} }));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'worker.js' }));

import '@/components/common/ArticlePdf/ArticlePdfElement';

const PAGE_COUNT = 36;
const PAGE_STEP = 96;
const PDF_URL = 'https://example.com/report.pdf';

function mountViewer() {
  const scroll = document.createElement('div');
  scroll.className = 'article-view-scroll';
  scroll.getBoundingClientRect = () => new DOMRect(0, 0, 4000, 650);
  const viewer = document.createElement('article-pdf') as ArticlePdfElement;
  viewer.getBoundingClientRect = () => new DOMRect(0, 0, 4000, PAGE_COUNT * PAGE_STEP);
  scroll.appendChild(viewer);
  document.body.appendChild(scroll);

  const originalBounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.className === 'article-pdf-page') {
      const index = Array.from(this.parentElement?.children ?? []).indexOf(this);
      return new DOMRect(0, index * PAGE_STEP - scroll.scrollTop, 4000, PAGE_STEP - 16);
    }
    return originalBounds.call(this);
  });

  return { viewer, scroll, shadow: viewer.shadowRoot! };
}

describe('inline PDF viewport rendering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.loadBytes.mockResolvedValue({ bytes: new Uint8Array([37, 80, 68, 70]) });

    const attachShadow = HTMLElement.prototype.attachShadow;
    vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement, options) {
      return attachShadow.call(this, { ...options, mode: 'open' });
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return { canvas: this } as CanvasRenderingContext2D;
    });

    let id = 0;
    // Mimic WebKit suspending rAF without reporting the window as hidden.
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => ++id));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retains placeholders for all 36 pages and bounds, evicts, and releases their live canvases', async () => {
    const rendered: HTMLCanvasElement[] = [];
    let peakCount = 0;
    let peakPixels = 0;
    const fixture = Array.from({ length: PAGE_COUNT }, (_, index) => {
      const height = index === 34 ? 3000 : 4800;
      return {
        getViewport: ({ scale }: { scale: number }) => ({ width: 3200 * scale, height: height * scale }),
        cleanup: vi.fn(),
        render: vi.fn(({ canvasContext }: { canvasContext: CanvasRenderingContext2D }) => {
          rendered.push(canvasContext.canvas);
          const live = rendered.filter((canvas) => canvas.width > 0 && canvas.height > 0);
          peakCount = Math.max(peakCount, live.length);
          peakPixels = Math.max(peakPixels, live.reduce((total, canvas) => total + canvas.width * canvas.height, 0));
          return { promise: Promise.resolve(), cancel: vi.fn() };
        }),
      };
    });
    const destroy = vi.fn().mockResolvedValue(undefined);
    mocks.getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: PAGE_COUNT, getPage: async (number: number) => fixture[number - 1] }),
      destroy,
    });

    const { viewer, scroll, shadow } = mountViewer();
    const firstPage = vi.fn();
    viewer.addEventListener('article-pdf-first-page-rendered', firstPage);
    viewer.setSource(PDF_URL);
    await vi.waitFor(() => expect(firstPage).toHaveBeenCalledTimes(1));
    await vi.runAllTimersAsync();

    const pages = () => [...shadow.querySelectorAll<HTMLDivElement>('.article-pdf-pages > .article-pdf-page')];
    expect(pages()).toHaveLength(PAGE_COUNT);
    expect(pages()[34].style.aspectRatio).toBe('3200 / 3000');
    const firstWindow = [...shadow.querySelectorAll('canvas')];
    expect(firstWindow.length).toBeGreaterThan(0);
    expect(firstWindow.length).toBeLessThanOrEqual(6);
    expect(pages()[0].querySelector('canvas')).toBe(firstWindow[0]);
    expect(fixture[20].render).not.toHaveBeenCalled();

    scroll.scrollTop = 20 * PAGE_STEP;
    scroll.dispatchEvent(new Event('scroll'));
    await vi.runAllTimersAsync();
    expect(pages()).toHaveLength(PAGE_COUNT);
    expect(pages()[20].querySelector('canvas')).toBeInTheDocument();
    expect(firstWindow.every((canvas) => !canvas.isConnected && canvas.width === 0 && canvas.height === 0)).toBe(true);
    expect(fixture[0].cleanup).toHaveBeenCalledTimes(1);

    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event('scroll'));
    await vi.runAllTimersAsync();
    expect(fixture[0].render).toHaveBeenCalledTimes(2);
    expect(firstPage).toHaveBeenCalledTimes(1);
    expect(peakCount).toBe(6);
    expect(peakPixels).toBeLessThanOrEqual(24_000_000);

    viewer.cancelPendingWork({ silent: true });
    expect(shadow.querySelectorAll('canvas')).toHaveLength(0);
    expect(rendered.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(window.cancelAnimationFrame).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts an in-flight download on disconnect and ignores the late result', async () => {
    let resolveDownload!: (result: { bytes: Uint8Array }) => void;
    mocks.loadBytes.mockReturnValue(new Promise((resolve) => { resolveDownload = resolve; }));
    const { viewer, shadow } = mountViewer();
    const loadError = vi.fn();
    viewer.addEventListener('article-pdf-load-error', loadError);
    viewer.setSource(PDF_URL);
    viewer.setSource(PDF_URL);
    expect(mocks.loadBytes).toHaveBeenCalledTimes(1);
    const signal: AbortSignal = mocks.loadBytes.mock.calls[0][1];
    viewer.remove();
    expect(signal.aborted).toBe(true);
    resolveDownload({ bytes: new Uint8Array([37, 80, 68, 70]) });
    await vi.runAllTimersAsync();
    expect(mocks.getDocument).not.toHaveBeenCalled();
    expect(loadError).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('canvas')).toHaveLength(0);
  });

  it('renders the first page when PDF.js cannot get a frame for its display task', async () => {
    const cancel = vi.fn();
    const render = vi.fn(({ intent }: { intent: string }) => {
      if (intent === 'print') return { promise: Promise.resolve(), cancel: vi.fn() };

      let reject!: (error: Error) => void;
      const task = {
        promise: new Promise((_, fail) => { reject = fail; }),
        onContinue: undefined as ((schedule: () => void) => void) | undefined,
        cancel: () => {
          cancel();
          reject(new Error('Display task cancelled'));
        },
      };
      queueMicrotask(() => task.onContinue?.(() => requestAnimationFrame(() => {})));
      return task;
    });
    const destroy = vi.fn().mockResolvedValue(undefined);
    mocks.getDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
          cleanup: vi.fn(),
          render,
        }),
      }),
      destroy,
    });

    const { viewer, shadow } = mountViewer();
    const firstPage = vi.fn();
    viewer.addEventListener('article-pdf-first-page-rendered', firstPage);
    viewer.setSource(PDF_URL);
    await vi.waitFor(() => expect(firstPage).toHaveBeenCalledTimes(1));
    expect(render.mock.calls.map(([options]) => options.intent)).toEqual(['display', 'print']);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(shadow.querySelectorAll('canvas')).toHaveLength(1);
    viewer.remove();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
