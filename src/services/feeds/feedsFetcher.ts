import type { Author, Enclosure, MediaThumbnail } from "../../types/article";
import { FEED_FETCH_TIMEOUT_MS } from "../../constants";
import { tauriClient } from "../../lib/tauriClient";
import { parseStructuredCommandError } from "../../lib/tauriClient/commandError";
import { logger } from "../logger/logger";
import {
  estimateUtf8Bytes,
  logFeedNetworkAttribution,
  type FeedParseAttribution,
} from "@/services/diagnostics/webKitAttribution";

export type { Author, Enclosure, MediaThumbnail };

export interface FeedItem {
  id: string;
  title: string;
  content: string;
  link?: string;
  author?: string;
  publishedDate?: string;
  feedId: string;
  updatedDate?: string;
  summary?: string;
  guid?: string;
  previewImage?: string;
  thumbnail?: MediaThumbnail;
  images?: string[];
  enclosures?: Enclosure[];
  categories?: string[];
  authors?: Author[];
  duration?: number;
  episodeNumber?: number;
  seasonNumber?: number;
}

export interface FeedNetworkFetchResult {
  notModified: boolean;
  data?: string;
  etag?: string;
  lastModified?: string;
}

export interface FeedFetchResult {
  notModified: boolean;
  data?: string;
  items?: FeedItem[];
  etag?: string;
  lastModified?: string;
}

export interface FeedParseResultWithDiagnostics {
  items: FeedItem[];
  diagnostics: Omit<FeedParseAttribution, "durationMs" | "workerQueueDepth" | "workerPendingCount">;
}

class FeedsFetcher {
  async fetchFeed(url: string, options?: { signal?: AbortSignal }): Promise<FeedItem[]> {
    const result = await this.fetchFeedWithCache(url, options);
    if (result.notModified || !result.items) {
      throw new Error(
        "Feed not modified, but fetchFeed requires items. Use fetchFeedWithCache instead.",
      );
    }
    return result.items;
  }

  async fetchFeedNetworkWithCache(
    url: string,
    options: { etag?: string; lastModified?: string; signal?: AbortSignal } = {},
  ): Promise<FeedNetworkFetchResult> {
    const normalizedUrl = validateFeedUrl(url);
    const requestId = `feed-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const abortListener = () => {
      // Fire-and-forget: the request may already have settled in Rust.
      void Promise.resolve()
        .then(() => tauriClient.feeds.abortRequest({ requestId }))
        .catch((error: unknown) => {
          logger.warn("FeedsFetcher", "Failed to abort feed request", { requestId, error });
        });
    };

    options.signal?.addEventListener("abort", abortListener, { once: true });
    const startedAt = performance.now();
    try {
      this.throwIfAborted(options.signal);
      let response: Awaited<ReturnType<typeof tauriClient.feeds.fetchWithCache>>;
      try {
        response = await tauriClient.feeds.fetchWithCache({
          url: normalizedUrl,
          requestId,
          etag: options.etag,
          lastModified: options.lastModified,
          timeout: FEED_FETCH_TIMEOUT_MS,
        });
      } catch (error) {
        // An aborted signal cancels the Rust request, which then rejects with
        // the raw FEED_REQUEST_CANCELLED command error. Normalise to an
        // AbortError so callers skip failure/backoff writes.
        if (options.signal?.aborted || isFeedRequestCancelledError(error)) {
          throw createFeedAbortError();
        }
        throw error;
      }
      this.throwIfAborted(options.signal);
      const durationMs = Math.round(performance.now() - startedAt);

      if (response.notModified || !response.data) {
        logFeedNetworkAttribution({
          feedUrl: normalizedUrl,
          requestId,
          notModified: true,
          responseBytes: 0,
          responseChars: 0,
          durationMs,
        });
        return {
          notModified: true,
          etag: response.etag ?? undefined,
          lastModified: response.lastModified ?? undefined,
        };
      }

      logFeedNetworkAttribution({
        feedUrl: normalizedUrl,
        requestId,
        notModified: false,
        responseBytes: response.byteLength ?? estimateUtf8Bytes(response.data),
        responseChars: response.data.length,
        durationMs: response.fetchDurationMs ?? durationMs,
      });

      return {
        notModified: false,
        data: response.data,
        etag: response.etag ?? undefined,
        lastModified: response.lastModified ?? undefined,
      };
    } finally {
      options.signal?.removeEventListener("abort", abortListener);
    }
  }

  async fetchFeedWithCache(
    url: string,
    options: { etag?: string; lastModified?: string; signal?: AbortSignal } = {},
  ): Promise<FeedFetchResult> {
    const normalizedUrl = validateFeedUrl(url);
    const networkResult = await this.fetchFeedNetworkWithCache(url, options);

    if (networkResult.notModified || !networkResult.data) {
      return {
        notModified: true,
        etag: networkResult.etag,
        lastModified: networkResult.lastModified,
      };
    }

    return {
      notModified: false,
      data: networkResult.data,
      items: await parseFeed(networkResult.data, normalizedUrl, options?.signal),
      etag: networkResult.etag,
      lastModified: networkResult.lastModified,
    };
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw createFeedAbortError();
    }
  }
}

function createFeedAbortError(): Error {
  const error = new Error("Feed fetch was aborted");
  error.name = "AbortError";
  return error;
}

function isFeedRequestCancelledError(error: unknown): boolean {
  return parseStructuredCommandError(error)?.code === "FEED_REQUEST_CANCELLED";
}

export const feedsFetcher = new FeedsFetcher();

export async function parseFeed(rawText: string, feedUrl: string, signal?: AbortSignal): Promise<FeedItem[]> {
  const parser = await import("./feedParser");
  if (signal?.aborted) throw createFeedAbortError();
  return parser.parseFeed(rawText, feedUrl);
}

function validateFeedUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error("Invalid feed URL provided");
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Feed URL must use HTTP or HTTPS");
  }
  return parsed.toString();
}
