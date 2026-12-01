import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractCliImageAttachments } from '../src/media-attachments.js';

function makePng(width = 640, height = 360): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

describe('CLI @<image> attachment parser', () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it('stages valid workspace @image references, emits terminal indicators, and warns on non-vision models', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cli-img-'));
    const ws = path.join(tmpDir, 'ws');
    const home = path.join(tmpDir, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(ws, 'mockup.png'), makePng(1280, 720));
    fs.writeFileSync(path.join(ws, 'fake.png'), 'plain text not png');

    const res = await extractCliImageAttachments({
      input: '请分析 @mockup.png 和 @fake.png 以及 @../outside.png',
      workspaceRoot: ws,
      homeDir: home,
      supportsVision: false,
    });

    expect(res.attachments).toHaveLength(1);
    expect(res.attachments[0]?.mediaType).toBe('image/png');
    expect(res.attachments[0]?.width).toBe(1280);
    expect(res.attachments[0]?.height).toBe(720);
    expect(res.indicators).toEqual(['[图片: mockup.png 1280×720]']);
    expect(res.warnings.some((w) => w.includes('fake.png'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('不支持视觉输入'))).toBe(true);
  });
});
