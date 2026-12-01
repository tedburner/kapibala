import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextInspector } from '../src/host/context/inspector.js';
import { executeHookCommand } from '../src/host/hooks/runner.js';
import { BlobStore } from '../src/host/media/blob-store.js';
import { toWireErrorCode } from '../src/protocol/errors.js';
import { DEFAULT_LIMITS } from '../src/protocol/version.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makePng(width: number, height: number, fillByte: number): Buffer {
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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.7 review remediation — host & protocol regressions', () => {
  it('maps IMAGE_INVALID_HEADER, HOOK_BLOCKED, and permissions/hooks errors to structured WireErrorCodes', () => {
    expect(
      toWireErrorCode(Object.assign(new Error('bad header'), { code: 'IMAGE_INVALID_HEADER' })),
    ).toBe('INVALID_PARAMS');
    expect(
      toWireErrorCode(Object.assign(new Error('too many'), { code: 'IMAGE_LIMIT_EXCEEDED' })),
    ).toBe('RESOURCE_LIMIT');
    expect(toWireErrorCode(Object.assign(new Error('blocked'), { code: 'HOOK_BLOCKED' }))).toBe(
      'INVALID_REQUEST',
    );
    expect(toWireErrorCode(new Error('PROJECT_UNTRUSTED: not trusted'))).toBe('TRUST_REQUIRED');
    expect(toWireErrorCode(new Error('PERMISSION_DIGEST_MISMATCH: changed'))).toBe(
      'OPERATION_CONFLICT',
    );
    expect(toWireErrorCode(new Error('HOOKS_DIGEST_MISMATCH: changed'))).toBe('OPERATION_CONFLICT');
    expect(toWireErrorCode(new Error('PERMISSIONS_CONFIG_BUSY: locked'))).toBe('SESSION_BUSY');
    expect(toWireErrorCode(new Error('HOOK_NOT_FOUND: missing'))).toBe('INVALID_PARAMS');
  });

  it('caps ContextInspector browserItems and stepTrends safely below the 1 MiB Wire frame limit', async () => {
    const root = makeTempDir('kpbl-ctx-cap-');
    const projectedHistory = Array.from({ length: 650 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: [
        { type: 'text' as const, text: `Turn ${i}: ${'你好世界测试上下文体积限制'.repeat(60)}` },
      ],
      timestamp: Date.now() + i,
    }));
    const records = Array.from({ length: 300 }, (_, i) => ({
      type: 'usage',
      recordId: `u-${i}`,
      payload: {
        attemptId: `a-${i}`,
        role: 'primary',
        modelId: 'deepseek-flash',
        usage: {
          promptTokens: 1000 + i * 10,
          completionTokens: 50,
          totalTokens: 1050 + i * 10,
        },
      },
    }));

    const fakeSession = {
      getStats: () => ({
        totalTurns: 300,
        totalTokens: { promptTokens: 50_000, completionTokens: 10_000, totalTokens: 60_000 },
      }),
      inspectContextAnatomy: () => ({
        conversationId: 'sess-huge',
        profile: {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          provider: 'openai-compatible' as const,
          baseURL: 'https://api.deepseek.com/v1',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          modelName: 'deepseek-chat',
          contextWindow: 1_000_000,
        },
        baseSystemPrompt: 'Base system prompt',
        instructionSources: [],
        skillCatalogText: '',
        visibleTools: [],
        projectedHistory,
        rawHistory: projectedHistory,
        records,
        snapshot: {
          estimate: { system: 100, tools: 0, messages: 50_000, overhead: 10, total: 50_110 },
        },
        stats: {
          totalTurns: 300,
          totalTokens: { promptTokens: 50_000, completionTokens: 10_000, totalTokens: 60_000 },
        },
      }),
    };

    const inspector = new ContextInspector();
    const res = await inspector.inspectManagedSession({
      session: fakeSession as never,
      projectRoot: root,
      redact: (t) => t,
    });

    const wireBytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    expect(wireBytes).toBeLessThan(DEFAULT_LIMITS.maxFrameBytes - 64_000);
    expect(res.stepTrends.length).toBeLessThanOrEqual(200);
    expect(res.browserItems.length).toBeLessThanOrEqual(400);
    expect(res.ioSummary.userPrompts).toBe(325);
  });

  it('protects concurrent in-flight multi-image BlobStore staging and rejects prototype keys', async () => {
    const home = makeTempDir('kpbl-blob-race-');
    const store = new BlobStore({ homeDir: home, maxTotalBytes: 220 });

    // Reject Object.prototype keys like 'toString'
    expect(() => store.resolveBlobPath('a'.repeat(64), 'toString' as never)).toThrow();

    // Concurrent multi-image staging (3 × 64 bytes = 192 <= 220) must leave all 3 intact
    const [a, b, c] = await Promise.all([
      store.stageBytes(makePng(10, 10, 11), { name: '1.png' }),
      store.stageBytes(makePng(10, 10, 22), { name: '2.png' }),
      store.stageBytes(makePng(10, 10, 33), { name: '3.png' }),
    ]);
    expect(fs.existsSync(store.resolveBlobPath(a.blobSha256!, 'image/png'))).toBe(true);
    expect(fs.existsSync(store.resolveBlobPath(b.blobSha256!, 'image/png'))).toBe(true);
    expect(fs.existsSync(store.resolveBlobPath(c.blobSha256!, 'image/png'))).toBe(true);
  });

  it('bails out of executeHookCommand immediately when AbortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const root = makeTempDir('kpbl-hook-abort-');
    const marker = path.join(root, 'should-not-exist.txt');

    const res = await executeHookCommand(
      {
        id: 'pre-aborted',
        event: 'PreToolUse',
        scope: 'global',
        command: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"`,
        timeoutMs: 5_000,
        enabled: true,
      },
      {
        event: 'PreToolUse',
        projectRoot: root,
        executionRoot: root,
        sessionId: 'sess-1',
      },
      {
        shell: {
          kind: process.platform === 'win32' ? 'powershell' : 'bash',
          executable: process.platform === 'win32' ? 'powershell.exe' : '/bin/bash',
          executableDigest: 'test-digest',
          cwd: root,
        },
        signal: controller.signal,
      },
    );

    expect(res.outcome).toBe('error');
    expect(fs.existsSync(marker)).toBe(false);
  });
});
