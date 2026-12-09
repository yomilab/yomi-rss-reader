import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PayloadLoadTimeoutError,
  useSecondaryWindowPayload,
  withTimeout,
} from '@/hooks/useSecondaryWindowPayload';

const { listen } = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));

describe('withTimeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves when the promise finishes before the timeout', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 3_000)).resolves.toBe('ok');
  });

  it('rejects with PayloadLoadTimeoutError when the timeout elapses first', async () => {
    vi.useFakeTimers();
    const pending = withTimeout(new Promise<string>(() => undefined), 3_000);
    const expectation = expect(pending).rejects.toBeInstanceOf(PayloadLoadTimeoutError);
    await vi.advanceTimersByTimeAsync(3_000);
    await expectation;
  });

  it('passes through when timeoutMs is not positive', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 0)).resolves.toBe('ok');
  });
});

it('keeps its listener through reopening and ignores a late first payload', async () => {
  let reopen: (() => void) | undefined;
  let resolveFirst: ((payload: string) => void) | undefined;
  const first = new Promise<string>((resolve) => { resolveFirst = resolve; });
  const loadPayload = vi.fn()
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce('reopened payload');
  listen.mockImplementation(async (_event: string, onOpen: () => void) => {
    reopen = onOpen;
    return () => {};
  });

  const { result } = renderHook(() => useSecondaryWindowPayload({
    eventName: 'article-window:open',
    loadPayload,
    logCategory: 'ArticleWindow',
    emptyMessage: 'Failed to load payload',
  }));

  await waitFor(() => expect(loadPayload).toHaveBeenCalledOnce());
  await act(async () => { reopen?.(); });
  expect(result.current.payload).toBe('reopened payload');
  await act(async () => { resolveFirst?.('old payload'); });
  expect(result.current.payload).toBe('reopened payload');
  expect(listen).toHaveBeenCalledOnce();
});
