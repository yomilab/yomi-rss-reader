import { tauriClient } from '@/lib/tauriClient';

export const fetchText = async (url: string, signal?: AbortSignal): Promise<string> => {
  if (signal?.aborted) {
    throw new DOMException('Task aborted', 'AbortError');
  }

  return tauriClient.feeds.fetch({ url });
};
