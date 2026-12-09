import { loadPdfBytes } from '@/services/articles/pdfInlineService';
import { waitForAnimationFrames } from '@/utils/waitForAnimationFrames';

const PDF_RENDER_SCALE = 1.35;
const MAX_RESIDENT_CANVASES = 6;
const MAX_PIXELS_PER_PAGE = 24_000_000 / MAX_RESIDENT_CANVASES;
const MAX_CANVAS_EDGE = 4096;
const PAGE_GEOMETRY_BATCH_SIZE = 8;
const PDF_FRAME_YIELD_MS = 48;
const PDF_RENDER_FRAME_DEADLINE_MS = 100;

type PdfJsModule = typeof import('pdfjs-dist');
type PdfDocument = Awaited<ReturnType<PdfJsModule['getDocument']>['promise']>;
type PdfPage = Awaited<ReturnType<PdfDocument['getPage']>>;
type PdfLoadingTask = ReturnType<PdfJsModule['getDocument']>;

interface PagePlaceholder {
  element: HTMLDivElement;
  measured: boolean;
}

interface ResidentPage {
  canvas: HTMLCanvasElement;
  page: PdfPage;
  cancelRender: (() => void) | null;
}

interface PdfSession {
  url: string;
  controller: AbortController;
  loadingTask: PdfLoadingTask | null;
  placeholders: PagePlaceholder[];
  wanted: Set<number>;
  residents: Map<number, ResidentPage>;
  failed: Set<number>;
  rendering: boolean;
  firstPageRendered: boolean;
  layoutComplete: boolean;
  renderComplete: boolean;
  detachViewport: (() => void) | null;
}


let pdfJsModulePromise: Promise<PdfJsModule> | null = null;

async function loadPdfJsModule(): Promise<PdfJsModule> {
  if (!pdfJsModulePromise) {
    pdfJsModulePromise = (async () => {
      const pdfjs = await import('pdfjs-dist');
      const workerModule = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
      pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;
      return pdfjs;
    })();
  }
  return pdfJsModulePromise;
}

function releaseCanvasMemory(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** Owns one PDF and the canvas backing stores near the scroll viewport. */
class ArticlePdfElement extends HTMLElement {
  private root: ShadowRoot;
  private session: PdfSession | null = null;
  private loadingElement: HTMLDivElement | null = null;
  private pagesContainer: HTMLDivElement;
  private promptContainer: HTMLDivElement;

  constructor() {
    super();
    this.root = this.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        display: block;
        width: 100%;
        margin: 16px 0;
        color: var(--theme-text-secondary, #7a7a7a);
        font: inherit;
      }

      .article-pdf-pages {
        display: flex;
        flex-direction: column;
        gap: 16px;
        align-items: center;
        width: 100%;
      }

      .article-pdf-page {
        display: block;
        position: relative;
        width: 100%;
        max-width: 100%;
        border-radius: 4px;
        background: #ffffff;
        box-shadow: 0 1px 6px var(--theme-shadow, rgba(0, 0, 0, 0.1));
      }

      .article-pdf-page > canvas {
        position: absolute;
        inset: 0;
        display: block;
        width: 100%;
        height: 100%;
        border-radius: inherit;
      }

      .article-pdf-loading-overlay-host {
        width: 100%;
      }

      .article-pdf-prompt p {
        margin: 0 0 12px;
      }

      .article-pdf-open-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 8px 14px;
        border: none;
        border-radius: var(--widget-button-border-radius, 6px);
        background-color: var(--system-accent-color, var(--theme-primary-color, #4a4a49));
        color: #ffffff;
        font: inherit;
        font-size: 14px;
        line-height: 1.2;
        cursor: pointer;
      }
    `;

    this.pagesContainer = document.createElement('div');
    this.pagesContainer.className = 'article-pdf-pages';

    this.promptContainer = document.createElement('div');
    this.promptContainer.className = 'article-pdf-prompt';
    this.promptContainer.hidden = true;

    this.root.append(style, this.pagesContainer, this.promptContainer);
    this.showLoadingState();
  }

  setSource(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) {
      this.cancelPendingWork();
      return;
    }

    if (trimmed === this.session?.url) return;
    this.releaseResources();
    const session: PdfSession = {
      url: trimmed,
      controller: new AbortController(),
      loadingTask: null,
      placeholders: [],
      wanted: new Set(),
      residents: new Map(),
      failed: new Set(),
      rendering: false,
      firstPageRendered: false,
      layoutComplete: false,
      renderComplete: false,
      detachViewport: null,
    };
    this.session = session;
    this.showLoadingState();
    this.dispatchPdfEvent('article-pdf-load-start');
    void this.beginLoad(session);
  }

  cancelPendingWork(options?: { silent?: boolean }): void {
    this.releaseResources();
    if (!options?.silent && this.isConnected) this.showLoadingState();
  }

  disconnectedCallback(): void {
    this.releaseResources();
  }

  private async beginLoad(session: PdfSession): Promise<void> {
    const { controller: { signal }, url } = session;

    try {
      const [result, pdfjs] = await Promise.all([
        loadPdfBytes(url, signal),
        loadPdfJsModule(),
      ]);
      if (signal.aborted || 'aborted' in result) return;

      if ('error' in result) {
        this.failLoad(result.error);
        return;
      }

      const loadingTask = pdfjs.getDocument({ data: result.bytes });
      session.loadingTask = loadingTask;
      const pdf = await loadingTask.promise;
      if (signal.aborted) return;
      const firstPage = await pdf.getPage(1);
      if (signal.aborted) return;

      const viewport = firstPage.getViewport({ scale: 1 });
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < pdf.numPages; index += 1) {
        const element = document.createElement('div');
        element.className = 'article-pdf-page';
        element.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
        session.placeholders.push({ element, measured: index === 0 });
        fragment.appendChild(element);
      }
      this.clearLoadingState();
      this.pagesContainer.appendChild(fragment);
      this.observeViewport(session, pdf);
      void this.measurePageGeometry(session, pdf);
    } catch (error) {
      if (signal.aborted) return;
      console.error('Failed to render PDF:', error);
      this.failLoad('Could not render PDF.');
    }
  }

  private observeViewport(session: PdfSession, pdf: PdfDocument): void {
    const { signal } = session.controller;
    const scrollContainer = this.closest<HTMLElement>('.article-view-scroll');
    const scrollTarget = scrollContainer ?? window;
    const update = () => {
      const viewport = scrollContainer?.getBoundingClientRect();
      const top = Math.max(0, viewport?.top ?? 0);
      const bottom = viewport && viewport.bottom > top
        ? Math.min(window.innerHeight, viewport.bottom)
        : window.innerHeight;
      this.updateWindow(session, pdf, top, bottom);
    };

    let scheduled = false;
    const schedule = () => {
      if (scheduled || signal.aborted) return;
      scheduled = true;
      void this.yieldToUiThread(signal).then(() => {
        scheduled = false;
        if (!signal.aborted) update();
      });
    };

    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    resizeObserver?.observe(this);
    if (scrollContainer) resizeObserver?.observe(scrollContainer);
    scrollTarget.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    session.detachViewport = () => {
      resizeObserver?.disconnect();
      scrollTarget.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
    update();
  }

  private updateWindow(session: PdfSession, pdf: PdfDocument, top: number, bottom: number): void {
    const { placeholders, residents } = session;
    let low = 0;
    const last = placeholders[placeholders.length - 1];
    let high = last.element.getBoundingClientRect().height ? placeholders.length : 0;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (placeholders[middle].element.getBoundingClientRect().bottom <= top) low = middle + 1;
      else high = middle;
    }
    const first = Math.min(low, placeholders.length - 1);
    const wanted = new Set<number>([first]);
    let after = first + 1;
    while (
      after < placeholders.length
      && wanted.size < MAX_RESIDENT_CANVASES
      && placeholders[after].element.getBoundingClientRect().top < bottom
    ) {
      wanted.add(after);
      after += 1;
    }
    if (first > 0 && wanted.size < MAX_RESIDENT_CANVASES) wanted.add(first - 1);
    if (after < placeholders.length && wanted.size < MAX_RESIDENT_CANVASES) wanted.add(after);

    session.wanted = wanted;
    for (const index of residents.keys()) {
      if (!wanted.has(index)) this.evictPage(session, index);
    }
    if (!session.rendering) void this.renderWindow(session, pdf);
  }

  private async measurePageGeometry(session: PdfSession, pdf: PdfDocument): Promise<void> {
    const { signal } = session.controller;
    for (let start = 1; start < pdf.numPages && !signal.aborted; start += PAGE_GEOMETRY_BATCH_SIZE) {
      await this.yieldToUiThread(signal);
      if (signal.aborted) return;
      const end = Math.min(start + PAGE_GEOMETRY_BATCH_SIZE, pdf.numPages);
      const batch: Array<Promise<void>> = [];
      for (let index = start; index < end; index += 1) {
        if (session.placeholders[index].measured) continue;
        batch.push(pdf.getPage(index + 1).then((page) => {
          if (!signal.aborted) this.setPageGeometry(session, index, page);
        }).catch(() => {
          // Keep the estimated size if an individual page cannot be read.
        }));
      }
      await Promise.all(batch);
    }
    if (signal.aborted) return;
    session.layoutComplete = true;
    this.notifyRenderComplete(session);
  }

  private setPageGeometry(session: PdfSession, index: number, page: PdfPage): void {
    const placeholder = session.placeholders[index];
    if (placeholder.measured) return;
    const viewport = page.getViewport({ scale: 1 });
    placeholder.element.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
    placeholder.measured = true;
  }

  private async renderWindow(session: PdfSession, pdf: PdfDocument): Promise<void> {
    const { signal } = session.controller;
    session.rendering = true;
    try {
      while (!signal.aborted) {
        let next: number | undefined;
        for (const index of session.wanted) {
          if (!session.residents.has(index) && !session.failed.has(index)) {
            next = index;
            break;
          }
        }
        if (next === undefined) break;
        await this.renderPage(session, pdf, next);
        if (!signal.aborted && session.residents.size < session.wanted.size) {
          await this.yieldToUiThread(signal);
        }
      }
    } finally {
      session.rendering = false;
    }

    if (signal.aborted) return;
    if (!session.firstPageRendered) {
      this.failLoad('Could not render PDF.');
      return;
    }
    this.notifyRenderComplete(session);
  }

  private async renderPage(session: PdfSession, pdf: PdfDocument, index: number): Promise<void> {
    const { signal } = session.controller;
    let page: PdfPage | undefined;
    let resident: ResidentPage | undefined;
    try {
      page = await pdf.getPage(index + 1);
      if (signal.aborted || !session.wanted.has(index)) return;
      this.setPageGeometry(session, index, page);

      const viewport = this.resolvePageViewport(page, this.resolveRenderContainerWidth());
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      resident = { canvas, page, cancelRender: null };
      session.residents.set(index, resident);

      const context = canvas.getContext('2d');
      if (!context) throw new Error('PDF canvas context is unavailable');
      await this.renderCanvas(resident, { canvasContext: context, viewport }, signal);
      if (signal.aborted || session.residents.get(index) !== resident) return;

      session.placeholders[index].element.appendChild(canvas);
      if (!session.firstPageRendered) {
        session.firstPageRendered = true;
        this.dispatchPdfEvent('article-pdf-first-page-rendered');
      }
    } catch {
      if (!signal.aborted && session.wanted.has(index) && (!resident || session.residents.get(index) === resident)) {
        session.failed.add(index);
        if (resident) this.evictPage(session, index);
      }
    } finally {
      if (!resident && !signal.aborted) page?.cleanup();
    }
  }

  private async renderCanvas(
    resident: ResidentPage,
    options: Parameters<PdfPage['render']>[0],
    signal: AbortSignal,
  ): Promise<void> {
    let frameWait: AbortController | null = null;
    let framesStalled = false;
    let cancelled = false;
    const cancelFrameWait = () => {
      frameWait?.abort();
      frameWait = null;
    };
    const start = (intent: 'display' | 'print') => {
      const task = resident.page.render({ ...options, intent });
      resident.cancelRender = () => {
        cancelled = true;
        cancelFrameWait();
        task.cancel();
      };

      if (intent === 'display') {
        task.onContinue = (scheduleChunk: () => void) => {
          cancelFrameWait();
          const wait = new AbortController();
          frameWait = wait;
          scheduleChunk();
          // PDF.js schedules this chunk on rAF. If it stalls, cancelling the
          // task also cancels its frame, and the same canvas can be reused.
          void waitForAnimationFrames({ timeoutMs: PDF_RENDER_FRAME_DEADLINE_MS, signal: wait.signal })
            .then((result) => {
              if (result === 'timeout' && frameWait === wait) {
                framesStalled = true;
                task.cancel();
              }
            });
        };
      }
      return task.promise;
    };

    try {
      await start('display');
    } catch (error) {
      if (!framesStalled || cancelled || signal.aborted) throw error;
      // The print renderer advances its chunks without animation frames.
      await start('print');
    } finally {
      cancelFrameWait();
      resident.cancelRender = null;
    }
  }

  private notifyRenderComplete(session: PdfSession): void {
    if (!session.layoutComplete || !session.firstPageRendered || session.rendering || session.renderComplete) return;
    session.renderComplete = true;
    this.dispatchPdfEvent('article-pdf-render-complete');
  }

  private resolveRenderContainerWidth(): number {
    const hostWidth = this.getBoundingClientRect().width;
    if (hostWidth > 0) {
      return hostWidth;
    }
    const parentWidth = this.parentElement?.getBoundingClientRect().width ?? 0;
    if (parentWidth > 0) {
      return parentWidth;
    }
    return 720;
  }

  private resolvePageViewport(page: PdfPage, containerWidth: number) {
    const unscaled = page.getViewport({ scale: 1 });
    const scale = Math.min(
      PDF_RENDER_SCALE,
      Math.max(containerWidth, 320) / unscaled.width,
      MAX_CANVAS_EDGE / Math.max(unscaled.width, unscaled.height),
      Math.sqrt(MAX_PIXELS_PER_PAGE / (unscaled.width * unscaled.height)),
    );
    return page.getViewport({ scale });
  }

  private dispatchPdfEvent(type: string): void {
    this.dispatchEvent(new CustomEvent(type, {
      bubbles: true,
      composed: true,
    }));
  }

  private yieldToUiThread(signal: AbortSignal) {
    return waitForAnimationFrames({ timeoutMs: document.hidden ? 0 : PDF_FRAME_YIELD_MS, signal });
  }

  private evictPage(session: PdfSession, index: number): void {
    const resident = session.residents.get(index);
    if (!resident) return;
    session.residents.delete(index);
    try {
      resident.cancelRender?.();
    } catch {
      // The PDF.js task may have ended just before eviction.
    }
    releaseCanvasMemory(resident.canvas);
    resident.canvas.remove();
    resident.page.cleanup();
  }

  private releaseResources(): void {
    const session = this.session;
    this.session = null;
    if (session) {
      session.controller.abort();
      session.detachViewport?.();
      session.detachViewport = null;
      for (const index of session.residents.keys()) this.evictPage(session, index);
      session.placeholders = [];
      session.wanted.clear();
      void session.loadingTask?.destroy().catch(() => {});
      session.loadingTask = null;
    }
    this.clearLoadingState();
    this.pagesContainer.replaceChildren();
    this.clearPrompt();
  }

  private failLoad(message: string): void {
    this.releaseResources();
    this.showErrorState(message);
    this.dispatchPdfEvent('article-pdf-load-error');
  }

  private showLoadingState(): void {
    this.clearPrompt();
    this.clearLoadingState();

    const loading = document.createElement('div');
    loading.className = 'article-pdf-loading-overlay-host';
    loading.setAttribute('aria-busy', 'true');
    loading.setAttribute('aria-label', 'Loading PDF');
    for (let index = 0; index < 6; index += 1) {
      const block = document.createElement('div');
      block.className = 'article-pdf-page article-pdf-loading-page';
      block.style.minHeight = '420px';
      block.style.background = 'color-mix(in srgb, var(--theme-text-muted, #b5b5b5) 14%, transparent)';
      loading.appendChild(block);
    }
    this.loadingElement = loading;
    this.pagesContainer.appendChild(loading);
  }

  private clearLoadingState(): void {
    if (this.loadingElement) {
      this.loadingElement.remove();
      this.loadingElement = null;
    }
  }

  private showErrorState(message: string): void {
    const paragraph = document.createElement('p');
    paragraph.textContent = message;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'article-pdf-open-button';
    button.textContent = 'Open in browser';
    button.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('article-pdf-open-external', {
        bubbles: true,
        composed: true,
      }));
    });

    this.promptContainer.append(paragraph, button);
    this.promptContainer.hidden = false;
  }

  private clearPrompt(): void {
    this.promptContainer.replaceChildren();
    this.promptContainer.hidden = true;
  }
}

if (!customElements.get('article-pdf')) {
  customElements.define('article-pdf', ArticlePdfElement);
}

export default ArticlePdfElement;

export interface ArticlePdfElementInstance extends HTMLElement {
  setSource?: (url: string) => void;
  cancelPendingWork?: (options?: { silent?: boolean }) => void;
}
