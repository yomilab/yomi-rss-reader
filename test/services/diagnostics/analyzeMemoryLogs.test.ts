import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('includes historical negative-zero WebKit rows in the memory summary', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiji-memory-log-'));
  const sourceFile = 'resource-usage-2026-05-28.log';
  try {
    fs.writeFileSync(path.join(logsDir, sourceFile), [
      '[2026-05-28T00:00:00.000Z] cpu=0.00% totalMemoryMb=800.0 nativeMemoryMb=800.0 webkitMemoryMb=-0.0 systemWebkitMemoryMb=-0.0 attributionConfidence=native-only processCount=1 storageFreeGb=5.00',
      '[2026-05-28T00:05:00.000Z] cpu=0.00% totalMemoryMb=680.0 nativeMemoryMb=80.0 webkitMemoryMb=600.0 systemWebkitMemoryMb=0.0 attributionConfidence=app-owned-parent-chain processCount=2 storageFreeGb=5.00',
    ].join('\n'));
    const output = execFileSync(process.execPath, [
      'scripts/analyze-memory-logs.mjs', '--logs-dir', logsDir, '--date', '2026-05-28',
    ], { encoding: 'utf8' });

    expect(JSON.parse(output)).toMatchObject({
      resourceFiles: [sourceFile],
      samples: {
        sampleCount: 2,
        idleWebKitSampleCount: 1,
        nativeMb: { max: 800 },
        webkitMb: { max: 600 },
        peakSample: { at: '2026-05-28T00:00:00.000Z', totalMb: 800, nativeMb: 800, webkitMb: 0, sourceFile },
      },
    });
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});
