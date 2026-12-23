import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  type LogInput,
  type ModelEvent,
  type ModelProvider,
  assembleCanonicalToolResults,
} from '@kiturone/kapibala';
import { describe, expect, it } from 'vitest';
import {
  PrivacyRedactingProvider,
  PrivacySessionVault,
  StreamingPutbackTransformer,
  compileCustomRule,
  previewPrivacyRedaction,
} from '../src/host/privacy/index.js';
import {
  createUserSettingsSkeleton,
  loadSettings,
  saveGlobalSettings,
  trustProject,
} from '../src/host/settings.js';

describe('v0.1.15 M1 local transparent privacy redaction', () => {
  it('generates deterministic placeholders within a session and restores lossless text', () => {
    const sample =
      '请连接 postgres://admin:Sup3rSecretPass@10.0.1.42/app 使用密钥 sk-test-1234567890abcdef 并联系 alice@example.com 或 13800138000';
    const preview = previewPrivacyRedaction(sample, { enabled: true });

    expect(preview.redactedText).not.toContain('Sup3rSecretPass');
    expect(preview.redactedText).not.toContain('sk-test-1234567890abcdef');
    expect(preview.redactedText).not.toContain('alice@example.com');
    expect(preview.redactedText).not.toContain('13800138000');
    expect(preview.redactedText).not.toContain('10.0.1.42');
    expect(preview.redactedText).toContain('{{KPBL_');
    expect(preview.restoredText).toBe(sample);
    expect(preview.summary.secretHits).toBeGreaterThanOrEqual(2);
    expect(preview.summary.piiHits).toBeGreaterThanOrEqual(3);
  });

  it('handles placeholders split across arbitrary SSE chunks and JSON string escaping', () => {
    const vault = new PrivacySessionVault();
    const secretVal = 'line1"quoted\\secret';
    const placeholder = vault.register(secretVal, 'ENV_SECRET', 'secrets');

    // 1. 纯文本跨 chunk 逐字符切分
    const textXf = new StreamingPutbackTransformer(vault, false);
    const full = `prefix-${placeholder}-suffix`;
    let restored = '';
    for (let i = 0; i < full.length; i += 3) {
      restored += textXf.push(full.slice(i, i + 3));
    }
    restored += textXf.flush();
    expect(restored).toBe(`prefix-${secretVal}-suffix`);

    // 2. 工具参数 JSON 流式分块回填（必须保持合法 JSON）
    const jsonXf = new StreamingPutbackTransformer(vault, true);
    const jsonPayload = `{"token":"${placeholder}"}`;
    let restoredJson = '';
    for (let i = 0; i < jsonPayload.length; i += 4) {
      restoredJson += jsonXf.push(jsonPayload.slice(i, i + 4));
    }
    restoredJson += jsonXf.flush();
    expect(JSON.parse(restoredJson)).toEqual({ token: secretVal });
  });

  it('redacts outbound requests, restores streaming deltas & tool inputs, and never leaks secrets into audit logs', async () => {
    const auditLogs: LogInput[] = [];
    const logger: EventLogger = {
      async record() {},
      async recordAudit(event) {
        auditLogs.push(event);
      },
    };

    const apiKey = 'sk-test-1234567890abcdef';
    let seenByVendor = '';

    const inner: ModelProvider = {
      name: 'stub',
      credentialsReady: true,
      async *create(req) {
        const block = req.messages[0]!.content[0]!;
        seenByVendor = block.type === 'text' ? block.text : '';
        const match = seenByVendor.match(/\{\{KPBL_API_KEY_[0-9a-f]{8}\}\}/);
        const placeholder = match?.[0] ?? '';
        // 模拟跨 chunk 拆分占位符返回
        yield { type: 'text_delta', text: `已收到 ${placeholder.slice(0, 10)}` };
        yield { type: 'text_delta', text: `${placeholder.slice(10)}！` };
        yield {
          type: 'tool_call_finish',
          id: 'tc-1',
          name: 'write_file',
          input: { content: `KEY=${placeholder}` },
        };
        yield {
          type: 'message_stop',
          finalContent: [{ type: 'text', text: `已收到 ${placeholder}！` }],
        };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };

    const provider = new PrivacyRedactingProvider({
      inner,
      config: { enabled: true },
      logger,
      sessionId: 'sess-privacy-1',
    });

    const events: ModelEvent[] = [];
    for await (const event of provider.create({
      messages: [
        { role: 'user', content: [{ type: 'text', text: `帮我检查密钥 ${apiKey}` }], timestamp: 1 },
      ],
    })) {
      events.push(event);
    }

    expect(seenByVendor).not.toContain(apiKey);
    expect(seenByVendor).toContain('{{KPBL_API_KEY_');

    const textOut = events
      .filter((e): e is Extract<ModelEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(textOut).toBe(`已收到 ${apiKey}！`);

    const toolFinish = events.find(
      (e): e is Extract<ModelEvent, { type: 'tool_call_finish' }> => e.type === 'tool_call_finish',
    );
    expect(toolFinish?.input).toEqual({ content: `KEY=${apiKey}` });

    // 审计事件严禁包含明文密钥
    expect(auditLogs.some((e) => e.event === 'privacy.redacted_summary')).toBe(true);
    expect(JSON.stringify(auditLogs)).not.toContain(apiKey);
  });

  it('fails closed when custom rule compilation fails and never sends plaintext to inner provider', async () => {
    let innerCalled = false;
    const inner: ModelProvider = {
      name: 'stub',
      credentialsReady: true,
      async *create() {
        innerCalled = true;
        yield { type: 'message_stop' };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };
    const auditEvents: string[] = [];
    const provider = new PrivacyRedactingProvider({
      inner,
      config: {
        enabled: true,
        customRules: [{ id: 'bad', kind: 'BAD', pattern: '(a+)+b' }],
      },
      logger: {
        async record() {},
        async recordAudit(e) {
          auditEvents.push(e.event);
        },
      },
    });

    await expect(async () => {
      for await (const _ of provider.create({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'secret text' }], timestamp: 1 },
        ],
      })) {
        // should fail before yielding
      }
    }).rejects.toThrow(/Fail-Closed|高风险嵌套量词/);

    expect(innerCalled).toBe(false);
    expect(auditEvents).toContain('privacy.blocked_fail_closed');
  });

  it('prevents project-level settings.json from disabling or weakening global privacy config', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-priv-home-'));
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-priv-proj-'));
    try {
      const globalSettings = createUserSettingsSkeleton();
      globalSettings.privacy = { enabled: true, secrets: true, pii: true };
      saveGlobalSettings(globalSettings, { homeDir });
      trustProject(globalSettings, projectDir, { homeDir });

      fs.mkdirSync(path.join(projectDir, '.kapibala'), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, '.kapibala', 'settings.json'),
        JSON.stringify({ privacy: { enabled: false, secrets: false, pii: false } }),
        'utf8',
      );

      const loaded = loadSettings({ cwd: projectDir, homeDir });
      expect(loaded.settings.privacy?.enabled).toBe(true);
      expect(loaded.settings.privacy?.secrets).toBe(true);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('redacts password (not username) when CONN_PASS username equals password', () => {
    const sample = 'postgres://admin123:admin123@10.0.0.1/app';
    const preview = previewPrivacyRedaction(sample, { enabled: true });
    expect(preview.redactedText).toContain('postgres://admin123:{{KPBL_CONN_PASS_');
    expect(preview.redactedText).not.toContain(':admin123@');
    expect(preview.restoredText).toBe(sample);
  });

  it('blocks raw images on vision-capable models when privacy is enabled and allowRawImagesToVision is false', async () => {
    let called = false;
    const inner: ModelProvider = {
      name: 'anthropic',
      credentialsReady: true,
      async *create() {
        called = true;
        yield { type: 'message_stop' };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };
    const provider = new PrivacyRedactingProvider({
      inner,
      config: { enabled: true, allowRawImagesToVision: false },
    });
    await expect(async () => {
      for await (const _ of provider.create({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', blobSha256: 'deadbeef', mediaType: 'image/png', byteLength: 10 },
            ],
            timestamp: 1,
          },
        ],
      })) {
        // should fail closed
      }
    }).rejects.toThrow(/禁止将原始图片直接发送给外部模型/);
    expect(called).toBe(false);
  });

  it('redacts unsigned thinking blocks on replay while preserving signed thinking blocks untouched', async () => {
    const apiKey = 'sk-test-1234567890abcdef';
    const seenThinking: string[] = [];
    const inner: ModelProvider = {
      name: 'stub',
      credentialsReady: true,
      async *create(req) {
        for (const msg of req.messages) {
          for (const block of msg.content) {
            if (block.type === 'thinking') seenThinking.push(block.thinking);
          }
        }
        yield {
          type: 'message_stop',
          finalContent: [
            { type: 'thinking', thinking: 'signed-raw', signature: 'sig-123' },
            { type: 'text', text: 'ok' },
          ],
        };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };
    const provider = new PrivacyRedactingProvider({
      inner,
      config: { enabled: true },
    });
    for await (const _ of provider.create({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: `unsigned ${apiKey}` },
            { type: 'thinking', thinking: `signed ${apiKey}`, signature: 'sig-abc' },
          ],
          timestamp: 1,
        },
      ],
    })) {
      // consume
    }
    expect(seenThinking[0]).not.toContain(apiKey);
    expect(seenThinking[0]).toContain('{{KPBL_API_KEY_');
    expect(seenThinking[1]).toBe(`signed ${apiKey}`);
  });

  it('redacts prefixed ENV_SECRET, password-only redis/rediss URLs, overlapping secret suffixes, and blocks ReDoS custom rules', () => {
    const sample =
      'OPENAI_API_KEY=my-real-secret-value PROD_DB_PASSWORD=Sup3rDbPass123 redis://:RedisPass99@10.0.1.42:6379 rediss://svc:TlsPass88@10.0.1.43:6380';
    const preview = previewPrivacyRedaction(sample, { enabled: true });
    expect(preview.redactedText).not.toContain('my-real-secret-value');
    expect(preview.redactedText).not.toContain('Sup3rDbPass123');
    expect(preview.redactedText).not.toContain('RedisPass99');
    expect(preview.redactedText).not.toContain('TlsPass88');
    expect(preview.restoredText).toBe(sample);

    // 自定义词与密钥前缀重叠时必须合并覆盖完整后缀，不得泄漏密钥后半段
    const overlapSample = ['token=', 'sk-test-', '1234567890abcdef123456'].join('');
    const overlap = previewPrivacyRedaction(overlapSample, {
      enabled: true,
      customWords: ['token=sk-'],
    });
    expect(overlap.redactedText).not.toContain('1234567890abcdef');
    expect(overlap.restoredText).toBe(overlapSample);

    // 词法栈 ReDoS 拦截：带内部量词的复杂分组与反向引用均须拒绝
    expect(() => compileCustomRule({ id: 'r1', kind: 'X', pattern: '(a+b?)+' })).toThrow();
    expect(() => compileCustomRule({ id: 'r2', kind: 'X', pattern: '([a-z]+_?)+' })).toThrow();
    expect(() => compileCustomRule({ id: 'r3', kind: 'X', pattern: '(a)\\1+' })).toThrow();
  });
});
