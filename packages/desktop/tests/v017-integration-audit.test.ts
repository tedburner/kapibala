import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendMainFallbackLog,
  buildDiagnosticBundleFromMainDisk,
  queryLogsFromMainDisk,
} from '../src/main/main-logger.js';
import { EN_MESSAGES } from '../src/shared/i18n/en.js';
import { ZH_CN_MESSAGES } from '../src/shared/i18n/zh-CN.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.7 integration audit — Desktop main-logger, bundle cap & i18n parity', () => {
  it('drops malformed or oversized timestamp entries in offline main disk log reader', () => {
    const home = makeTempDir('kpbl-desk-ts-');
    const logsDir = path.join(home, '.kapibala', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(
      path.join(logsDir, `operation-${today}-001.jsonl`),
      [
        JSON.stringify({
          schemaVersion: 1,
          timestamp: 'not-a-timestamp /Users/secret/key sk-1234567890abcdef',
          level: 'error',
          channel: 'operation',
          event: 'bad.timestamp',
          sessionId: 's1',
        }),
        JSON.stringify({
          schemaVersion: 1,
          timestamp: `${today}T09:00:00.000Z`,
          level: 'error',
          channel: 'operation',
          event: 'good.timestamp',
          sessionId: 's1',
        }),
      ].join('\n'),
      'utf8',
    );
    const items = queryLogsFromMainDisk(home, { channel: 'operation', limit: 20 });
    expect(items).toHaveLength(1);
    expect(items[0]?.event).toBe('good.timestamp');
  });

  it('records offline renderer errors under desktop.renderer domain and caps offline diagnostic bundles under 1 MiB', () => {
    const home = makeTempDir('kpbl-desk-bundle-');
    appendMainFallbackLog(home, {
      level: 'error',
      domain: 'desktop.renderer',
      process: 'renderer',
      event: 'renderer.offline_error',
      fields: { errorName: 'TypeError' },
    });
    const events = queryLogsFromMainDisk(home, { channel: 'operation', limit: 10 });
    expect(events[0]?.domain).toBe('desktop.renderer');
    expect(events[0]?.process).toBe('renderer');

    const bundle = buildDiagnosticBundleFromMainDisk(home, {
      appVersion: '0.1.7',
      platform: process.platform,
      arch: process.arch,
    });
    expect(Buffer.byteLength(JSON.stringify(bundle), 'utf8')).toBeLessThan(800 * 1024);
  });

  it('keeps zh-CN and en i18n keys 100% aligned including newly added settings/toast keys', () => {
    const zhKeys = Object.keys(ZH_CN_MESSAGES).sort();
    const enKeys = Object.keys(EN_MESSAGES).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(ZH_CN_MESSAGES['settings.dismissError']).toBeTruthy();
    expect(EN_MESSAGES['settings.dismissError']).toBeTruthy();
    expect(ZH_CN_MESSAGES['toast.view']).toBeTruthy();
    expect(EN_MESSAGES['toast.view']).toBeTruthy();
  });
});
