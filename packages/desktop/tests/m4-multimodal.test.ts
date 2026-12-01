import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DesktopHost } from '../src/agent-host/desktop-host.js';
import { projectNativeThread } from '../src/renderer/adapters/index.js';

function makePng(width = 320, height = 200): Buffer {
  const buf = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

describe('Desktop M4 multimodal image closed loop', () => {
  let tmpHome: string | undefined;
  let OmniComposer: FunctionComponent<Record<string, unknown>>;
  let TurnItem: FunctionComponent<Record<string, unknown>>;

  beforeAll(async () => {
    (globalThis as Record<string, unknown>).React = React;
    const composerEntry: string = '../src/renderer/surfaces/composer/index.js';
    const threadEntry: string = '../src/renderer/surfaces/thread/index.js';
    const composerMod = (await import(composerEntry)) as {
      OmniComposer: FunctionComponent<Record<string, unknown>>;
    };
    const threadMod = (await import(threadEntry)) as {
      TurnItem: FunctionComponent<Record<string, unknown>>;
    };
    OmniComposer = composerMod.OmniComposer;
    TurnItem = threadMod.TurnItem;
  });

  afterEach(() => {
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = undefined;
    }
  });

  it('DesktopHost stages blobs (single & chunked), rejects fake images, and serves data URLs', async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-desktop-m4-'));
    const host = new DesktopHost(tmpHome, async () => {});
    const png = makePng(640, 480);
    const b64 = png.toString('base64');

    const staged = (await host.dispatch('media.stageBlob', {
      base64: b64,
      name: 'ui.png',
    })) as ViewImageAttachment;
    expect(staged.mediaType).toBe('image/png');
    expect(staged.width).toBe(640);
    expect(staged.height).toBe(480);
    expect(staged.blobSha256).toMatch(/^[a-f0-9]{64}$/);

    // Chunked upload produces identical sha256
    const uploadId = '11111111-1111-4111-8111-111111111111';
    const mid = Math.ceil(b64.length / 2);
    const c0 = (await host.dispatch('media.stageBlobChunk', {
      uploadId,
      index: 0,
      total: 2,
      chunk: b64.slice(0, mid),
      name: 'ui-chunk.png',
    })) as { done: boolean };
    expect(c0.done).toBe(false);
    const c1 = (await host.dispatch('media.stageBlobChunk', {
      uploadId,
      index: 1,
      total: 2,
      chunk: b64.slice(mid),
    })) as { done: boolean; attachment?: ViewImageAttachment };
    expect(c1.done).toBe(true);
    expect(c1.attachment?.blobSha256).toBe(staged.blobSha256);

    const readRes = (await host.dispatch('media.readBlobDataUrl', {
      blobSha256: staged.blobSha256,
      mediaType: 'image/png',
    })) as { dataUrl: string | null };
    expect(readRes.dataUrl).toBe(`data:image/png;base64,${b64}`);

    // Fake PNG rejected
    await expect(
      host.dispatch('media.stageBlob', {
        base64: Buffer.from('%PDF-1.7 fake').toString('base64'),
        name: 'fake.png',
      }),
    ).rejects.toThrow();
  });

  it('renders thumbnail chip + non-vision amber banner on deepseek-flash and hides banner on vision model', () => {
    const sampleAttachment: ViewImageAttachment = {
      blobSha256: 'a'.repeat(64),
      mediaType: 'image/png',
      byteLength: 1024,
      width: 800,
      height: 600,
      name: 'design.png',
    };
    const deepseek = {
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      modelName: 'deepseek-chat',
      providerKey: 'deepseek',
      supportsVision: false,
    };
    const visionModel = {
      id: 'claude-sonnet',
      name: 'Claude Sonnet',
      modelName: 'claude-sonnet-4-6',
      providerKey: 'anthropic',
      supportsVision: true,
    };

    const nonVisionHtml = renderToStaticMarkup(
      createElement(OmniComposer, {
        models: [deepseek, visionModel],
        selectedModel: deepseek,
        imageAttachments: [
          { attachment: sampleAttachment, previewUrl: 'data:image/png;base64,AAAA' },
        ],
        onSend: () => {},
        onSelectModel: () => {},
      }),
    );
    expect(nonVisionHtml).toContain('data-testid="composer-image-chip"');
    expect(nonVisionHtml).toContain('design.png');
    expect(nonVisionHtml).toContain('800×600');
    expect(nonVisionHtml).toContain('data-testid="composer-non-vision-banner"');
    expect(nonVisionHtml).toContain('DeepSeek Flash');
    expect(nonVisionHtml).toContain('Claude Sonnet');

    const visionHtml = renderToStaticMarkup(
      createElement(OmniComposer, {
        models: [deepseek, visionModel],
        selectedModel: visionModel,
        imageAttachments: [
          { attachment: sampleAttachment, previewUrl: 'data:image/png;base64,AAAA' },
        ],
        onSend: () => {},
        onSelectModel: () => {},
      }),
    );
    expect(visionHtml).toContain('data-testid="composer-image-chip"');
    expect(visionHtml).not.toContain('data-testid="composer-non-vision-banner"');
  });

  it('projects user image blocks into UnifiedTurn and renders thumbnails inside TurnItem', () => {
    const sampleAttachment: ViewImageAttachment = {
      blobSha256: 'b'.repeat(64),
      mediaType: 'image/png',
      byteLength: 2048,
      width: 640,
      height: 360,
      name: 'shot.png',
    };
    const thread = projectNativeThread({
      workspaceId: 'ws-1',
      workspaceName: 'demo',
      conversationId: 'conv-1',
      presentation: {
        identity: { conversationId: 'conv-1', branchId: 'main', viewEpoch: 1 },
        sequence: 1,
        messages: [
          {
            id: 'm1',
            role: 'user',
            state: 'completed',
            persisted: true,
            blocks: [
              { id: 'b1', kind: 'text', text: '看看这张图', state: 'completed', revision: 0 },
              {
                id: 'b2',
                kind: 'image',
                text: 'shot.png',
                state: 'completed',
                revision: 0,
                image: sampleAttachment,
              },
            ],
          },
        ],
        pendingMessages: [],
        order: ['m1'],
        expanded: {},
        notices: [],
      },
    });
    expect(thread.turns[0]?.userMessage?.images).toHaveLength(1);
    const html = renderToStaticMarkup(
      createElement(TurnItem, {
        turn: thread.turns[0],
      }),
    );
    expect(html).toContain('shot.png');
    expect(html).toContain('640×360');
  });

  it('DesktopHost caches readDataUrl across sequential chunk reads and OmniComposer blocks image-only submit for external harness', async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-desktop-m4-cache-'));
    const host = new DesktopHost(tmpHome, async () => {});
    try {
      // Build a > 500k base64 PNG (> 380 KiB raw) so media.readBlobDataUrl returns chunked responses
      const bigPng = Buffer.alloc(420_000, 0x41);
      makePng(1200, 800).copy(bigPng, 0);
      const staged = (await host.dispatch('media.stageBlob', {
        base64: bigPng.toString('base64'),
        name: 'large.png',
      })) as ViewImageAttachment;

      const blobStoreSpy = vi.spyOn(
        (
          host as unknown as {
            blobStore: { readDataUrl: (...args: unknown[]) => Promise<string | null> };
          }
        ).blobStore,
        'readDataUrl',
      );
      const firstChunk = (await host.dispatch('media.readBlobDataUrl', {
        blobSha256: staged.blobSha256,
        mediaType: 'image/png',
        chunkIndex: 0,
      })) as { dataUrl: string | null; totalChunks?: number; chunk?: string };
      expect(firstChunk.totalChunks).toBeGreaterThan(1);
      expect(firstChunk.chunk?.length).toBeGreaterThan(0);

      const secondChunk = (await host.dispatch('media.readBlobDataUrl', {
        blobSha256: staged.blobSha256,
        mediaType: 'image/png',
        chunkIndex: 1,
      })) as { dataUrl: string | null; totalChunks?: number; chunk?: string };
      expect(secondChunk.chunk?.length).toBeGreaterThan(0);
      // Cached in memory: underlying BlobStore.readDataUrl only hit disk once
      expect(blobStoreSpy).toHaveBeenCalledTimes(1);
    } finally {
      await host.disconnect();
    }

    // External harness session with only staged image and empty draft must keep submit button disabled
    const extHtml = renderToStaticMarkup(
      createElement(OmniComposer, {
        selectedHarness: { id: 'ext-claude', name: 'Claude Code', transport: 'acp' },
        draft: '',
        imageAttachments: [
          {
            attachment: {
              blobSha256: 'c'.repeat(64),
              mediaType: 'image/png',
              byteLength: 512,
              width: 100,
              height: 100,
              name: 'ext.png',
            },
            previewUrl: 'data:image/png;base64,AAAA',
          },
        ],
        onSend: () => {},
      }),
    );
    expect(extHtml).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="发送"|<button[^>]*aria-label="发送"[^>]*disabled=""/,
    );
  });
});
