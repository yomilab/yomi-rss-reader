import { discoverFaviconDataUrl } from '@/services/favicons/faviconDiscovery';
import { tauriClient } from '@/lib/tauriClient';
import { fetchText } from './fetchText';
import type { FaviconFetchTaskPayload, FaviconFetchTaskResult } from '../helperTaskContracts';

const fetchDataUrl = async (url: string, signal?: AbortSignal): Promise<string | null> => {
  if (signal?.aborted) {
    return null;
  }

  try {
    const response = await tauriClient.feeds.fetchDataUrl({ url });
    return response.dataUrl;
  } catch {
    return null;
  }
};

export const fetchFaviconTask = async (
  payload: FaviconFetchTaskPayload,
  signal: AbortSignal,
): Promise<FaviconFetchTaskResult> => {
  const defaultResult: FaviconFetchTaskResult = {
    feedId: payload.feedId,
    favicon: null,
  };

  let targetUrl: URL;
  try {
    targetUrl = new URL(payload.feedUrl);
  } catch {
    return defaultResult;
  }

  const favicon = await discoverFaviconDataUrl(targetUrl.toString(), {
    fetchImageDataUrl: fetchDataUrl,
    fetchText,
  }, {
    signal,
  });

  return {
    feedId: payload.feedId,
    favicon,
  };
};
