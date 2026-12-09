import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('writeE2eEvent', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.mocked(invoke).mockReset();
    vi.stubGlobal('__KIJI_E2E__', undefined);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('uses zero IPC or serialization once the normal config has resolved to null', async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    const { resolveE2eConfig, writeE2eEvent } = await import('@/services/e2e/e2eHarness');
    expect(await resolveE2eConfig()).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.mocked(invoke).mockClear();

    const toJSON = vi.fn();
    await writeE2eEvent('first', { toJSON });
    await writeE2eEvent('second', { toJSON });
    expect(invoke).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('shares one in-flight config read and continues to write events in E2E sessions', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ dir: '/test', feedUrl: '', feedId: 'test-feed', schedulerIntervalMs: 500 });
    const { waitForE2eConfig, writeE2eEvent } = await import('@/services/e2e/e2eHarness');
    await Promise.all([
      waitForE2eConfig(),
      writeE2eEvent('first', { count: 1 }),
      writeE2eEvent('second', { count: 2 }),
    ]);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenNthCalledWith(1, 'e2e_get_config');
    expect(invoke).toHaveBeenCalledWith('e2e_write_event', { name: 'first', payloadJson: '{"count":1}' });
    expect(invoke).toHaveBeenCalledWith('e2e_write_event', { name: 'second', payloadJson: '{"count":2}' });
  });
});
