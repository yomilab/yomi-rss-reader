import * as tauriClient from '@/lib/tauriClient/feeds';
import { raceWithAbort } from '@/utils/raceWithAbort';

const PDF_FETCH_TIMEOUT_MS = 60_000;

export type PdfInlineLoadResult =
  | { bytes: Uint8Array }
  | { aborted: true }
  | { error: string };

export function dataUrlToBytes(dataUrl: string): Uint8Array {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) {
    throw new Error('Invalid data URL');
  }

  const base64 = dataUrl.slice(commaIndex + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function formatPdfLoadError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('too large')) {
    return 'PDF is too large to display inline.';
  }
  return 'Could not load PDF.';
}

export async function loadPdfBytes(url: string, signal?: AbortSignal): Promise<PdfInlineLoadResult> {
  if (signal?.aborted) return { aborted: true };
  const requestId = `inline-pdf-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`}`;
  const abort = () => {
    void Promise.resolve().then(() => tauriClient.abortRequest({ requestId })).catch(() => {});
  };
  signal?.addEventListener('abort', abort, { once: true });

  try {
    const response = await raceWithAbort(tauriClient.fetchPdfDataUrl({
      url,
      requestId,
      timeout: PDF_FETCH_TIMEOUT_MS,
    }), signal);
    if (signal?.aborted) return { aborted: true };
    if (!response.dataUrl) {
      return { error: 'Could not load PDF.' };
    }
    const bytes = dataUrlToBytes(response.dataUrl);
    if (bytes.length === 0) {
      return { error: 'Could not load PDF.' };
    }
    return { bytes };
  } catch (error) {
    if (signal?.aborted) return { aborted: true };
    return { error: formatPdfLoadError(error) };
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
