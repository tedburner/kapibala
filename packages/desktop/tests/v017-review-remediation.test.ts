import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { queryLogsFromMainDisk } from '../src/main/main-logger.js';
import { prepareImageForStaging } from '../src/renderer/surfaces/composer/image-compress.js';
import { LogEventSchema } from '../src/shared/contracts.js';
import { safeError } from '../src/shared/rpc.js';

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

describe('v0.1.7 review remediation — desktop offline logs, media cap, and error mapping', () => {
  it('clamps oversized metadata and drops empty events in queryLogsFromMainDisk so LogEventSchema always validates', () => {
    const home = makeTempDir('kpbl-desk-log-clamp-');
    const logsDir = path.join(home, '.kapibala', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);

    const lines = [
      // Empty whitespace-only event must be dropped
      JSON.stringify({
        schemaVersion: 1,
        timestamp: `${today}T08:00:00.000Z`,
        level: 'error',
        channel: 'operation',
        event: '   \n  ',
        sessionId: 's1',
      }),
      // Oversized event (>200), domain (>64), sessionId (>256) must be clamped to schema bounds
      JSON.stringify({
        schemaVersion: 1,
        timestamp: `${today}T08:01:00.000Z`,
        level: 'warn',
        channel: 'operation',
        domain: 'd'.repeat(120),
        event: 'e'.repeat(350),
        sessionId: 's'.repeat(400),
        fields: { status: 'ok' },
      }),
    ];
    fs.writeFileSync(path.join(logsDir, `operation-${today}-001.jsonl`), `${lines.join('\n')}\n`);

    const queried = queryLogsFromMainDisk(home, { limit: 10 });
    expect(queried).toHaveLength(1);
    const parsed = LogEventSchema.parse(queried[0]);
    expect(parsed.event.length).toBeLessThanOrEqual(200);
    expect((parsed.domain ?? '').length).toBeLessThanOrEqual(64);
    expect(parsed.sessionId.length).toBeLessThanOrEqual(256);
  });

  it('rejects oversized uncompressible blobs in prepareImageForStaging and infers MIME from filename when file.type is empty', async () => {
    const fakeHuge = {
      size: 26 * 1024 * 1024,
      type: 'image/png',
      name: 'huge.png',
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Blob & { name: string };
    await expect(prepareImageForStaging(fakeHuge)).rejects.toThrow(/25 MiB/);

    const rawWebp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00]);
    const emptyTypeWebp = Object.assign(new Blob([rawWebp], { type: '' }), { name: 'hero.webp' });
    const staged = await prepareImageForStaging(emptyTypeWebp);
    expect(staged.previewUrl?.startsWith('data:image/webp;base64,')).toBe(true);
  });

  it('maps v0.1.7 permissions and hooks error codes to localized safeError messages', () => {
    expect(safeError(new Error('PROJECT_UNTRUSTED')).code).toBe('PROJECT_UNTRUSTED');
    expect(safeError(new Error('PERMISSION_DIGEST_MISMATCH')).code).toBe(
      'PERMISSION_DIGEST_MISMATCH',
    );
    expect(safeError(new Error('HOOKS_DIGEST_MISMATCH')).code).toBe('HOOKS_DIGEST_MISMATCH');
    expect(safeError(new Error('PERMISSIONS_CONFIG_BUSY')).code).toBe('PERMISSIONS_CONFIG_BUSY');
  });
});
