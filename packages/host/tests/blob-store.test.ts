import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventLogger, LogInput } from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { BlobStore } from '../src/host/media/index.js';

function makePng(width: number, height: number, fillByte = 0): Buffer {
  const buf = Buffer.alloc(64, fillByte);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

describe('Host BlobStore', () => {
  let tmpHome: string | undefined;

  afterEach(() => {
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = undefined;
    }
  });

  it('deduplicates by content sha256, verifies magic bytes, and logs to core.media without Base64', async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-blob-'));
    const recorded: LogInput[] = [];
    const logger: EventLogger = {
      async record(event) {
        recorded.push(event);
      },
      async recordAudit(event) {
        recorded.push(event);
      },
    };

    const store = new BlobStore({ homeDir: tmpHome, eventLogger: logger });
    const png = makePng(320, 180, 7);
    const first = await store.stageBytes(png, { name: 'shot.png' });
    const second = await store.stageBytes(png, { name: 'shot-copy.png' });

    expect(first.blobSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(second.blobSha256).toBe(first.blobSha256);
    expect(first.width).toBe(320);
    expect(first.height).toBe(180);
    expect(first.mediaType).toBe('image/png');
    expect(first.data).toBeUndefined();

    const base64 = await store.readBase64(first.blobSha256!, 'image/png');
    expect(base64).toBe(png.toString('base64'));
    const dataUrl = await store.readDataUrl(first.blobSha256!, 'image/png');
    expect(dataUrl).toBe(`data:image/png;base64,${png.toString('base64')}`);

    // Rejects fake extension / non-image bytes
    await expect(
      store.stageBytes(Buffer.from('%PDF-1.7 fake'), { name: 'fake.png' }),
    ).rejects.toThrow();

    // Verify structured logging under core.media with no raw Base64
    expect(recorded.some((e) => e.domain === 'core.media' && e.event === 'media.blob_staged')).toBe(
      true,
    );
    const logDump = JSON.stringify(recorded);
    expect(logDump).toContain(first.blobSha256!);
    expect(logDump).not.toContain(png.toString('base64'));
  });

  it('evicts oldest blobs by LRU when total directory size exceeds maxTotalBytes', async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-blob-lru-'));
    // Each PNG is 64 bytes; quota = 140 bytes allows at most 2 blobs
    const store = new BlobStore({ homeDir: tmpHome, maxTotalBytes: 140 });

    const b1 = await store.stageBytes(makePng(10, 10, 1), { name: 'a.png' });
    const p1 = store.resolveBlobPath(b1.blobSha256!, 'image/png');
    // Backdate b1 mtime/atime so ordering is deterministic on all filesystems
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(p1, past, past);

    const b2 = await store.stageBytes(makePng(20, 20, 2), { name: 'b.png' });
    const p2 = store.resolveBlobPath(b2.blobSha256!, 'image/png');
    const mid = new Date(Date.now() - 30_000);
    fs.utimesSync(p2, mid, mid);

    const b3 = await store.stageBytes(makePng(30, 30, 3), { name: 'c.png' });
    const p3 = store.resolveBlobPath(b3.blobSha256!, 'image/png');

    expect(fs.existsSync(p1)).toBe(false);
    expect(fs.existsSync(p2)).toBe(true);
    expect(fs.existsSync(p3)).toBe(true);
  });
});
