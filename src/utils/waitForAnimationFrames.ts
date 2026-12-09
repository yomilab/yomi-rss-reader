/** WebKit can suspend frames even when the document reports that it is visible. */
export function waitForAnimationFrames({
  timeoutMs,
  frameCount = 1,
  signal,
}: {
  timeoutMs: number;
  frameCount?: number;
  signal?: AbortSignal;
}): Promise<'frame' | 'timeout' | 'aborted'> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve('aborted');
      return;
    }

    let settled = false;
    let frameId: number | null = null;
    let remaining = frameCount;
    const finish = (result: 'frame' | 'timeout' | 'aborted') => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timerId);
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      signal?.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = () => finish('aborted');
    const timerId = window.setTimeout(() => finish('timeout'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });

    const scheduleFrame = () => {
      let ran = false;
      const id = window.requestAnimationFrame(() => {
        ran = true;
        if (settled) return;
        frameId = null;
        remaining -= 1;
        if (remaining === 0) finish('frame');
        else scheduleFrame();
      });
      if (!ran) frameId = id;
    };
    if (timeoutMs > 0 && typeof window.requestAnimationFrame === 'function') scheduleFrame();
  });
}
