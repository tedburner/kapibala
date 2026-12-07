import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HookRegistry } from '../src/extensibility/hooks/registry.js';
import {
  AnthropicProvider,
  type CanonicalMessage,
  type ImageBlock,
  MAX_IMAGE_BYTES,
  OpenAICompatibleProvider,
  OpenAIResponsesProvider,
  SimpleModelRouter,
  SummaryService,
  ToolExecutor,
  ToolRegistry,
  UnicodeTokenEstimator,
  estimateImageTokens,
  readFileTool,
  sniffImageMetadata,
} from '../src/index.js';
import { summarySafeMessage, validateProtocolContent } from '../src/models/protocol-state.js';

/** 构造最小合法 PNG 缓冲区（含完整签名与 IHDR 宽高字节）。 */
function makePng(width = 160, height = 90): Buffer {
  const buf = Buffer.alloc(33);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR chunk length = 13
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

/** 构造最小合法 JPEG 缓冲区（含 SOI + APP0 + SOF0 宽高 + EOI）。 */
function makeJpeg(width = 640, height = 480): Buffer {
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xe0, // APP0
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length = 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // components
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
}

/** 构造最小合法 GIF89a 缓冲区。 */
function makeGif(width = 320, height = 240): Buffer {
  const buf = Buffer.alloc(14);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

/** 构造最小合法 WebP（VP8 / VP8L / VP8X）缓冲区。 */
function makeWebp(kind: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(24, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write(kind, 12, 'ascii');
  buf.writeUInt32LE(12, 16);
  if (kind === 'VP8 ') {
    buf[23] = 0x9d;
    buf[24] = 0x01;
    buf[25] = 0x2a;
    buf.writeUInt16LE(width, 26);
    buf.writeUInt16LE(height, 28);
  } else if (kind === 'VP8L') {
    buf[20] = 0x2f;
    const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
    buf.writeUInt32LE(packed >>> 0, 21);
  } else {
    const w = width - 1;
    const h = height - 1;
    buf[24] = w & 0xff;
    buf[25] = (w >> 8) & 0xff;
    buf[26] = (w >> 16) & 0xff;
    buf[27] = h & 0xff;
    buf[28] = (h >> 8) & 0xff;
    buf[29] = (h >> 16) & 0xff;
  }
  return buf;
}

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('M4.1 magic-byte sniffer, token budget and summary isolation', () => {
  it('sniffs PNG, JPEG, GIF and WebP (VP8/VP8L/VP8X) dimensions from real headers', () => {
    expect(sniffImageMetadata(makePng(1280, 720))).toMatchObject({
      mediaType: 'image/png',
      width: 1280,
      height: 720,
    });
    expect(sniffImageMetadata(makeJpeg(1920, 1080))).toMatchObject({
      mediaType: 'image/jpeg',
      width: 1920,
      height: 1080,
    });
    expect(sniffImageMetadata(makeGif(320, 240))).toMatchObject({
      mediaType: 'image/gif',
      width: 320,
      height: 240,
    });
    expect(sniffImageMetadata(makeWebp('VP8 ', 800, 600))).toMatchObject({
      mediaType: 'image/webp',
      width: 800,
      height: 600,
    });
    expect(sniffImageMetadata(makeWebp('VP8L', 512, 256))).toMatchObject({
      mediaType: 'image/webp',
      width: 512,
      height: 256,
    });
    expect(sniffImageMetadata(makeWebp('VP8X', 1024, 768))).toMatchObject({
      mediaType: 'image/webp',
      width: 1024,
      height: 768,
    });
  });

  it('rejects fake extensions, PDF magic bytes, truncated headers and oversized buffers', () => {
    expect(() => sniffImageMetadata(Buffer.from('not really a png'))).toThrow();
    expect(() => sniffImageMetadata(Buffer.from('<html><body>hi</body></html>'))).toThrow();
    expect(() => sniffImageMetadata(Buffer.from('%PDF-1.7\n1 0 obj'))).toThrow();
    expect(() => sniffImageMetadata(Buffer.alloc(0))).toThrow();
    expect(() =>
      sniffImageMetadata(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toThrow();

    const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    makePng(10, 10).copy(oversized, 0);
    expect(() => sniffImageMetadata(oversized)).toThrow();
  });

  it('estimates image tokens with bounded pixel budget without counting Base64 text', () => {
    expect(estimateImageTokens({ width: 750, height: 100 })).toBe(100);
    expect(estimateImageTokens({ width: 4000, height: 3000 })).toBe(1600);
    expect(estimateImageTokens({})).toBe(1500);

    const hugeBase64 = 'A'.repeat(200_000);
    const imgBlock: ImageBlock = {
      type: 'image',
      mediaType: 'image/png',
      data: hugeBase64,
      byteLength: 150_000,
      width: 750,
      height: 100,
      name: 'ui.png',
    };
    const estimator = new UnicodeTokenEstimator();
    const est = estimator.estimate({
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'check' }, imgBlock],
        },
      ],
    });
    expect(est.history).toBeLessThan(300);

    const toolEst = estimator.estimate({
      messages: [
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolUseId: 'call_1',
              content: '[Image file: ui.png]',
              attachments: [imgBlock],
            },
          ],
        },
      ],
    });
    expect(toolEst.history).toBeLessThan(300);
  });

  it('replaces ImageBlock and ToolResultBlock attachments with compact stubs in summaries', async () => {
    const hugeBase64 = 'B'.repeat(40_000);
    const imgBlock: ImageBlock = {
      type: 'image',
      mediaType: 'image/png',
      data: hugeBase64,
      byteLength: 30_000,
      width: 1280,
      height: 720,
      name: 'mockup.png',
    };
    const msg: CanonicalMessage = {
      id: 'm1',
      role: 'user',
      content: [{ type: 'text', text: 'look at this' }, imgBlock],
    };
    const safe = summarySafeMessage(msg);
    expect(safe.content.every((b) => b.type === 'text')).toBe(true);
    const serializedSafe = JSON.stringify(safe);
    expect(serializedSafe).toContain('[Attached image: mockup.png (image/png, 1280x720)]');
    expect(serializedSafe).not.toContain('BBBBBBBB');

    const capturedPrompts: string[] = [];
    const router = new SimpleModelRouter(
      {
        id: 'summary-mock',
        name: 'Summary Mock',
        provider: 'openai-compatible',
        baseURL: 'https://example.test/v1',
        apiKeyEnv: 'TEST_KEY',
        modelName: 'mock',
        contextWindow: 32000,
      },
      {
        name: 'mock',
        async *create(req) {
          capturedPrompts.push(JSON.stringify(req.messages));
          yield {
            type: 'text_delta',
            text: JSON.stringify({
              schemaVersion: 1,
              goal: 'Inspect mockup',
              constraints: [],
              decisions: [],
              completedWork: ['Viewed mockup'],
              pendingWork: [],
              references: ['m1'],
              unknownEffects: [],
            }),
          };
          yield {
            type: 'message_stop',
            finishReason: 'stop',
            usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
          };
        },
        assembleToolResults: () => [],
      },
    );

    const service = new SummaryService({ router, projectRoot: os.tmpdir() });
    await service.generate([
      msg,
      {
        id: 'm2',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'mockup.png' } }],
      },
      {
        id: 'm3',
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolUseId: 't1',
            content: '[Image file: mockup.png]',
            attachments: [imgBlock],
          },
        ],
      },
    ]);

    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain('Attached image: mockup.png');
    expect(capturedPrompts[0]).not.toContain('BBBBBBBB');
  });

  it('validates ImageBlock and ToolResultBlock attachments in validateProtocolContent', () => {
    const validSha = 'a'.repeat(64);
    expect(() =>
      validateProtocolContent([
        {
          type: 'image',
          mediaType: 'image/png',
          blobSha256: validSha,
          byteLength: 1024,
          width: 100,
          height: 100,
          name: 'ok.png',
        },
      ]),
    ).not.toThrow();

    expect(() =>
      validateProtocolContent([
        {
          type: 'image',
          mediaType: 'image/png',
          byteLength: 1024,
        },
      ]),
    ).toThrow();
  });
});

describe('M4.2 Provider image encoding, non-vision degradation, and read_file images', () => {
  const originalFetch = globalThis.fetch;
  let tempDir: string | undefined;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  const samplePng = makePng(200, 100);
  const sampleBase64 = samplePng.toString('base64');
  const sampleSha = '1'.repeat(64);
  const sampleImage: ImageBlock = {
    type: 'image',
    mediaType: 'image/png',
    blobSha256: sampleSha,
    byteLength: samplePng.byteLength,
    width: 200,
    height: 100,
    name: 'screen.png',
  };

  it('encodes user images, image-only text fallback, and tool_result array in AnthropicProvider', async () => {
    let sentBody: Record<string, any> | undefined;
    globalThis.fetch = vi.fn(async (_url, init) => {
      sentBody = JSON.parse(String(init?.body));
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    }) as typeof fetch;

    const provider = new AnthropicProvider({
      baseURL: 'https://api.anthropic.com/v1',
      apiKey: 'test-key',
      modelName: 'claude-sonnet-4-6',
      supportsVision: true,
    });

    for await (const _ev of provider.create({
      supportsVision: true,
      resolveImageBlob: async (sha) => (sha === sampleSha ? samplePng : undefined),
      messages: [
        { role: 'user', content: [sampleImage] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.png' } }],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolUseId: 'tu_1',
              content: '[Image file: a.png]',
              attachments: [sampleImage],
            },
          ],
        },
      ],
    })) {
      // consume stream
    }

    expect(sentBody?.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '(see attached image)' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: sampleBase64 },
        },
      ],
    });
    const toolResultWire = sentBody?.messages[2]?.content?.[0];
    expect(toolResultWire.type).toBe('tool_result');
    expect(Array.isArray(toolResultWire.content)).toBe(true);
    expect(toolResultWire.content[0]).toEqual({ type: 'text', text: '[Image file: a.png]' });
    expect(toolResultWire.content[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: sampleBase64 },
    });
  });

  it('encodes input_image for user and function_call_output in OpenAIResponsesProvider', async () => {
    let sentBody: Record<string, any> | undefined;
    globalThis.fetch = vi.fn(async (_url, init) => {
      sentBody = JSON.parse(String(init?.body));
      const doneEvent = {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'item_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'seen' }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      };
      return sseResponse([`event: response.completed\ndata: ${JSON.stringify(doneEvent)}\n\n`]);
    }) as typeof fetch;

    const provider = new OpenAIResponsesProvider({
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      modelName: 'gpt-5.4',
      supportsVision: true,
    });

    for await (const _ev of provider.create({
      supportsVision: true,
      resolveImageBlob: async (sha) => (sha === sampleSha ? samplePng : undefined),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'describe' }, sampleImage] },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_r1', name: 'read_file', input: { path: 'a.png' } },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolUseId: 'call_r1',
              content: '[Image file: a.png]',
              attachments: [sampleImage],
            },
          ],
        },
      ],
    })) {
      // consume stream
    }

    const userItem = sentBody?.input[0];
    expect(userItem.role).toBe('user');
    expect(userItem.content).toContainEqual({
      type: 'input_image',
      detail: 'auto',
      image_url: `data:image/png;base64,${sampleBase64}`,
    });
    const fnOut = sentBody?.input.find((i: any) => i.type === 'function_call_output');
    expect(Array.isArray(fnOut.output)).toBe(true);
    expect(fnOut.output[1]).toEqual({
      type: 'input_image',
      detail: 'auto',
      image_url: `data:image/png;base64,${sampleBase64}`,
    });
  });

  it('closes all role:tool messages before synthetic user image_url in OpenAICompatibleProvider and degrades on non-vision models', async () => {
    const capturedBodies: Array<Record<string, any>> = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"done"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as typeof fetch;

    const visionProvider = new OpenAICompatibleProvider({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      modelName: 'qwen-vl',
      supportsVision: true,
    });

    const history: CanonicalMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'compare both' }, sampleImage] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.png' } },
          { type: 'tool_use', id: 'c2', name: 'read_file', input: { path: 'b.png' } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'c1',
            content: '[Image file: a.png]',
            attachments: [sampleImage],
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'c2',
            content: '[Image file: b.png]',
            attachments: [{ ...sampleImage, name: 'b.png' }],
          },
        ],
      },
    ];

    for await (const _ev of visionProvider.create({
      supportsVision: true,
      resolveImageBlob: async () => samplePng,
      messages: history,
    })) {
      // consume
    }

    const visionMsgs = capturedBodies[0].messages;
    expect(Array.isArray(visionMsgs[0].content)).toBe(true);
    expect(visionMsgs[0].content[1]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${sampleBase64}` },
    });
    // Both role: 'tool' messages must close consecutively with pure string content
    expect(visionMsgs[2].role).toBe('tool');
    expect(typeof visionMsgs[2].content).toBe('string');
    expect(visionMsgs[3].role).toBe('tool');
    expect(typeof visionMsgs[3].content).toBe('string');
    // Followed immediately by ONE synthetic role: 'user' carrying both image_url parts
    expect(visionMsgs[4].role).toBe('user');
    expect(Array.isArray(visionMsgs[4].content)).toBe(true);
    expect(visionMsgs[4].content.filter((p: any) => p.type === 'image_url')).toHaveLength(2);

    // Non-vision model (e.g. deepseek-flash) degrades all images to text stubs
    const deepseekProvider = new OpenAICompatibleProvider({
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: 'test-key',
      modelName: 'deepseek-chat',
      supportsVision: false,
    });
    for await (const _ev of deepseekProvider.create({
      supportsVision: false,
      resolveImageBlob: async () => samplePng,
      messages: history,
    })) {
      // consume
    }

    const nonVisionBody = JSON.stringify(capturedBodies[1]);
    expect(nonVisionBody).not.toContain('image_url');
    expect(nonVisionBody).not.toContain(sampleBase64);
    expect(nonVisionBody).toContain('图片已省略');
    expect(capturedBodies[1].messages).toHaveLength(4);
  });

  it('read_file attaches verified PNG for vision models, omits attachment for non-vision, and rejects fake PNG', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m4-read-'));
    const validPath = path.join(tempDir, 'ui.png');
    const fakePath = path.join(tempDir, 'fake.png');
    fs.writeFileSync(validPath, samplePng);
    fs.writeFileSync(fakePath, '%PDF-1.7 fake content');

    const registry = new ToolRegistry();
    registry.register(readFileTool);
    const staged: ImageBlock[] = [];

    const visionExec = new ToolExecutor({
      tools: registry,
      hooks: new HookRegistry(),
      rootDir: tempDir,
      mode: 'Auto',
      supportsVision: true,
      stageImageBlob: async (bytes, meta) => {
        const block: ImageBlock = {
          type: 'image',
          mediaType: 'image/png',
          blobSha256: sampleSha,
          byteLength: bytes.byteLength,
          width: 200,
          height: 100,
          name: meta?.name,
        };
        staged.push(block);
        return block;
      },
    });

    const okResult = await visionExec.executeOne({
      type: 'tool_use',
      id: 'read_ok',
      name: 'read_file',
      input: { path: 'ui.png' },
    });
    expect(okResult.isError).toBe(false);
    expect(okResult.content).toContain('image/png');
    expect(okResult.content).toContain('200x100');
    expect(okResult.attachments).toHaveLength(1);
    expect(okResult.attachments?.[0]?.blobSha256).toBe(sampleSha);
    expect(staged).toHaveLength(1);

    const nonVisionExec = new ToolExecutor({
      tools: registry,
      hooks: new HookRegistry(),
      rootDir: tempDir,
      mode: 'Auto',
      supportsVision: false,
    });
    const degradedResult = await nonVisionExec.executeOne({
      type: 'tool_use',
      id: 'read_novision',
      name: 'read_file',
      input: { path: 'ui.png' },
    });
    expect(degradedResult.isError).toBe(false);
    expect(degradedResult.content).toContain('200x100');
    expect(degradedResult.attachments).toBeUndefined();

    const fakeResult = await visionExec.executeOne({
      type: 'tool_use',
      id: 'read_fake',
      name: 'read_file',
      input: { path: 'fake.png' },
    });
    expect(fakeResult.isError).toBe(true);
  });

  it('M3: rejects WebP VP8X dimensions exceeding 65535 while accepting 65535x65535', () => {
    expect(sniffImageMetadata(makeWebp('VP8X', 65535, 65535))).toMatchObject({
      mediaType: 'image/webp',
      width: 65535,
      height: 65535,
    });
    expect(() => sniffImageMetadata(makeWebp('VP8X', 65536, 100))).toThrowError(
      expect.objectContaining({ code: 'IMAGE_INVALID_HEADER' }),
    );
    expect(() => sniffImageMetadata(makeWebp('VP8X', 100, 65536))).toThrowError(
      expect.objectContaining({ code: 'IMAGE_INVALID_HEADER' }),
    );
  });

  it('M8: Level-1 ContextManager pruning reclaims image attachments from short read_file tool_result blocks', async () => {
    const { ContextManager } = await import('../src/context/manager.js');
    const hugeBase64 = 'C'.repeat(80_000);
    const imgBlock: ImageBlock = {
      type: 'image',
      mediaType: 'image/png',
      data: hugeBase64,
      byteLength: 60_000,
      width: 1280,
      height: 720,
      name: 'shot.png',
    };

    const history: CanonicalMessage[] = [
      {
        id: 'u1',
        interactionId: 'run-1',
        role: 'user',
        content: [{ type: 'text', text: 'read shot.png' }],
      },
      {
        id: 'a1',
        interactionId: 'run-1',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'call_img_1',
            name: 'read_file',
            source: 'builtin',
            input: { path: 'shot.png' },
          },
        ],
      },
      {
        id: 't1',
        interactionId: 'run-1',
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'call_img_1',
            content: '[Image file: shot.png]',
            attachments: [imgBlock],
          },
        ],
      },
      {
        id: 'a2',
        interactionId: 'run-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'I see the image.' }],
      },
      {
        id: 'u2',
        interactionId: 'run-2',
        role: 'user',
        content: [{ type: 'text', text: 'next turn 2' }],
      },
      {
        id: 'a3',
        interactionId: 'run-2',
        role: 'assistant',
        content: [{ type: 'text', text: 'reply 2' }],
      },
      {
        id: 'u3',
        interactionId: 'run-3',
        role: 'user',
        content: [{ type: 'text', text: 'next turn 3' }],
      },
    ];

    const manager = new ContextManager({
      conversationId: 'conv-img-prune',
      projectRoot: os.tmpdir(),
      builtInToolNames: () => new Set(['read_file', 'glob', 'grep']),
    });
    manager.finishInteraction({ interactionId: 'run-1', status: 'completed' });
    manager.finishInteraction({ interactionId: 'run-2', status: 'completed' });

    const profile = {
      id: 'tight-vision',
      name: 'Tight Vision',
      provider: 'openai-compatible' as const,
      baseURL: 'https://example.test/v1',
      apiKeyEnv: 'TEST_KEY',
      modelName: 'mock',
      // Small window so image attachment (~1150 tokens) exceeds 80% threshold and triggers Level-1 pruning
      contextWindow: 1600,
      maxOutputTokens: 200,
    };

    const gen = manager.prepare(
      history,
      { messages: history, systemPrompt: 'sys' },
      profile,
      'run-3',
    );
    let prepared: { messages: CanonicalMessage[] } | undefined;
    while (true) {
      const step = await gen.next();
      if (step.done) {
        prepared = step.value;
        break;
      }
    }

    const prunedInReq = prepared!.messages
      .flatMap((m) => m.content)
      .find((b) => b.type === 'tool_result' && b.toolUseId === 'call_img_1');
    expect(prunedInReq?.type).toBe('tool_result');
    if (prunedInReq?.type === 'tool_result') {
      expect(prunedInReq.content).toContain('已剪枝');
      expect(prunedInReq.content).toContain('可重读');
      expect(prunedInReq.attachments).toBeUndefined();
    }

    const projected = manager.project(history);
    const prunedInProject = projected
      .flatMap((m) => m.content)
      .find((b) => b.type === 'tool_result' && b.toolUseId === 'call_img_1');
    expect(prunedInProject?.type).toBe('tool_result');
    if (prunedInProject?.type === 'tool_result') {
      expect(prunedInProject.content).toContain('已剪枝');
      expect(prunedInProject.content).toContain('可重读');
      expect(prunedInProject.attachments).toBeUndefined();
    }
  });
});
