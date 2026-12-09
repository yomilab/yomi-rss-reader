import { invoke } from '@tauri-apps/api/core';

export interface KijiE2eConfig {
  dir: string;
  feedUrl: string;
  feedId: string;
  schedulerIntervalMs: number;
  opmlPath?: string | null;
  bootstrap?: string;
  autoConfirm?: boolean;
}

interface E2eHarnessConfigResponse {
  dir: string;
  feedUrl: string;
  feedId: string;
  schedulerIntervalMs: number;
  opmlPath?: string | null;
  bootstrap?: string;
  autoConfirm?: boolean;
}

let cachedConfig: KijiE2eConfig | null | undefined;
let configRequest: Promise<KijiE2eConfig | null> | undefined;

function normalizeConfig(config: E2eHarnessConfigResponse): KijiE2eConfig {
  return {
    dir: config.dir,
    feedUrl: config.feedUrl,
    feedId: config.feedId,
    schedulerIntervalMs: config.schedulerIntervalMs,
    opmlPath: config.opmlPath ?? null,
    bootstrap: config.bootstrap ?? 'feed',
    autoConfirm: config.autoConfirm ?? false,
  };
}

export async function readE2eConfigFromBackend(): Promise<KijiE2eConfig | null> {
  try {
    const response = await invoke<E2eHarnessConfigResponse | null>('e2e_get_config');
    if (!response?.dir) {
      return null;
    }
    return normalizeConfig(response);
  } catch {
    return null;
  }
}

export function getE2eConfig(): KijiE2eConfig | null {
  if (cachedConfig !== undefined) {
    return cachedConfig;
  }

  const raw = (globalThis as Record<string, unknown>).__KIJI_E2E__;
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const config = raw as Partial<KijiE2eConfig>;
  if (typeof config.dir !== 'string' || config.dir.length === 0) {
    return null;
  }

  return {
    dir: config.dir,
    feedUrl: typeof config.feedUrl === 'string' ? config.feedUrl : '',
    feedId: typeof config.feedId === 'string' ? config.feedId : 'e2e-feed',
    schedulerIntervalMs: typeof config.schedulerIntervalMs === 'number'
      ? config.schedulerIntervalMs
      : Number(config.schedulerIntervalMs ?? 500),
    opmlPath: typeof config.opmlPath === 'string' ? config.opmlPath : null,
    bootstrap: typeof config.bootstrap === 'string' ? config.bootstrap : 'feed',
    autoConfirm: config.autoConfirm === true,
  };
}

export async function resolveE2eConfig(): Promise<KijiE2eConfig | null> {
  if (cachedConfig !== undefined) {
    return cachedConfig;
  }
  const fromWindow = getE2eConfig();
  if (fromWindow) {
    cachedConfig = fromWindow;
    (globalThis as Record<string, unknown>).__KIJI_E2E__ = fromWindow;
    return fromWindow;
  }

  configRequest ??= readE2eConfigFromBackend().then((fromBackend) => {
    cachedConfig = getE2eConfig() ?? fromBackend;
    if (cachedConfig) {
      (globalThis as Record<string, unknown>).__KIJI_E2E__ = cachedConfig;
    }
    return cachedConfig;
  });
  return configRequest;
}

export function waitForE2eConfig(_timeoutMs = 30_000): Promise<KijiE2eConfig | null> {
  return resolveE2eConfig();
}

export async function writeE2eEvent(
  name: string,
  payload: Record<string, unknown> = {},
): Promise<void> {
  if (cachedConfig === null) {
    return;
  }
  const config = cachedConfig ?? await resolveE2eConfig();
  if (!config) {
    return;
  }

  await invoke('e2e_write_event', {
    name,
    payloadJson: JSON.stringify(payload),
  });
}
