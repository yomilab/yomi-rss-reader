import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { createDeferredUnsubscribe } from '@/services/tauri/tauriEventSubscription';
import { logger } from '@/services/logger';

interface UseSecondaryWindowPayloadOptions<T> {
  eventName: string;
  loadPayload: () => Promise<T>;
  logCategory: string;
  emptyMessage: string;
  /** Fail the payload load if it takes longer than this many milliseconds. */
  timeoutMs?: number;
}

export class PayloadLoadTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms while loading window payload.`);
    this.name = 'PayloadLoadTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }

  let timeoutId: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutId = window.setTimeout(() => {
          reject(new PayloadLoadTimeoutError(timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) {
      window.clearTimeout(timeoutId);
    }
  }
}

export function useSecondaryWindowPayload<T>({
  eventName,
  loadPayload,
  logCategory,
  emptyMessage,
  timeoutMs,
}: UseSecondaryWindowPayloadOptions<T>) {
  const [payload, setPayload] = useState<T | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const loadPayloadRef = useRef(loadPayload);
  const timeoutMsRef = useRef(timeoutMs);
  const reloadRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    loadPayloadRef.current = loadPayload;
  }, [loadPayload]);

  useEffect(() => {
    timeoutMsRef.current = timeoutMs;
  }, [timeoutMs]);

  const retry = useCallback(() => {
    reloadRef.current?.();
  }, []);

  useEffect(() => {
    let mounted = true;
    let generation = 0;

    const load = () => {
      if (!mounted) return;
      const request = ++generation;
      setErrorMessage(null);
      setIsLoading(true);

      const payloadRequest = Promise.resolve().then(() => loadPayloadRef.current());
      void withTimeout(payloadRequest, timeoutMsRef.current ?? 0)
        .then((nextPayload) => {
          if (!mounted || generation !== request) return;
          setPayload(nextPayload);
          setIsLoading(false);
        })
        .catch((error: unknown) => {
          if (!mounted || generation !== request) return;
          const message = error instanceof Error ? error.message : String(error);
          logger.error(logCategory, emptyMessage, { error: message });
          setPayload(null);
          setErrorMessage(message);
          setIsLoading(false);
        });
    };

    reloadRef.current = load;
    const subscription = listen(eventName, load);
    const removeOpenListener = createDeferredUnsubscribe(subscription);
    // Register first so a reopen cannot fall between the first read and the listener.
    void subscription.then(load, load);

    return () => {
      mounted = false;
      reloadRef.current = null;
      removeOpenListener();
    };
  }, [emptyMessage, eventName, logCategory]);

  return { payload, errorMessage, isLoading, retry };
}
