import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  type LogInput,
  ModelError,
  type ModelEvent,
  type ModelProfile,
  type ModelProvider,
  assembleCanonicalToolResults,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeCatalogSuggestions,
  loadModelsDevCatalog,
  refreshModelsDevCatalog,
} from '../src/host/catalog/index.js';
import { pickAdvisorProfile } from '../src/host/collaboration/index.js';
import {
  VisionBridgeProvider,
  sanitizeVisionBridgeConfig,
} from '../src/host/media/vision-bridge.js';
import { createModelBinding, resolveEffectiveApiKey } from '../src/host/model-bindings.js';
import {
  AccountPoolProvider,
  addPoolAccount,
  classifyPoolFailure,
  clearBalanceCache,
  loadCredentialPools,
  queryProviderBalance,
  removePoolAccount,
  resetPoolAccountStatus,
} from '../src/host/pool/index.js';
import { BUILTIN_PROFILES, createUserSettingsSkeleton } from '../src/host/settings.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearBalanceCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.1.15 M2 account pool, balance, models.dev catalog, and Vision Bridge', () => {
  it('AccountPoolProvider fails over on 429/401, persists cooldowns, and recovers after reset', async () => {
    const homeDir = makeTempDir('kpbl-pool-');
    const a1 = addPoolAccount('deepseek', { label: 'Primary', apiKey: 'sk-primary-1' }, homeDir);
    const a2 = addPoolAccount('deepseek', { label: 'Backup', apiKey: 'sk-backup-2' }, homeDir);

    const audits: LogInput[] = [];
    const logger: EventLogger = {
      async record() {},
      async recordAudit(e) {
        audits.push(e);
      },
    };
    const usedKeys: string[] = [];

    const fallback: ModelProvider = {
      name: 'openai-compatible',
      credentialsReady: true,
      async *create() {
        yield { type: 'message_stop' };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };

    const provider = new AccountPoolProvider({
      providerGroup: 'deepseek',
      modelId: 'deepseek-flash',
      homeDir,
      logger,
      sessionId: 'sess-pool-1',
      fallbackProvider: fallback,
      createInnerProvider: (apiKey) => ({
        name: 'openai-compatible',
        credentialsReady: true,
        async *create() {
          usedKeys.push(apiKey);
          if (apiKey === 'sk-primary-1') {
            throw Object.assign(new Error('rate limit'), { status: 429, retryAfterMs: 30_000 });
          }
          yield { type: 'text_delta', text: 'backup-ok' };
          yield { type: 'message_stop' };
        },
        assembleToolResults: assembleCanonicalToolResults,
      }),
    });

    const events: ModelEvent[] = [];
    for await (const event of provider.create({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }],
    })) {
      events.push(event);
    }

    expect(usedKeys).toEqual(['sk-primary-1', 'sk-backup-2']);
    expect(events.some((e) => e.type === 'text_delta' && e.text === 'backup-ok')).toBe(true);
    expect(audits.some((e) => e.event === 'pool.account_cooled_down')).toBe(true);
    expect(audits.some((e) => e.event === 'pool.account_switched')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain('sk-primary-1');

    const stored = loadCredentialPools(homeDir).pools.deepseek!;
    expect(
      stored.accounts.find((a) => a.id === a1.id)?.modelCooldowns?.['deepseek-flash'],
    ).toBeGreaterThan(Date.now());
    expect(stored.accounts.find((a) => a.id === a2.id)?.requestCount).toBe(1);

    expect(resetPoolAccountStatus('deepseek', a1.id, homeDir)).toBe(true);
    const afterReset = loadCredentialPools(homeDir).pools.deepseek!;
    expect(afterReset.accounts.find((a) => a.id === a1.id)?.modelCooldowns).toBeUndefined();
  });

  it('queryProviderBalance returns parsed DeepSeek balance and graceful unsupported for Anthropic', async () => {
    const deepseek: ModelProfile = {
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      provider: 'openai-compatible',
      baseURL: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      modelName: 'deepseek-flash',
    };
    const res = await queryProviderBalance(deepseek, 'sk-test', {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '42.5' }] }),
          {
            status: 200,
          },
        ),
    });
    expect(res.supported).toBe(true);
    expect(res.currency).toBe('CNY');
    expect(res.availableBalance).toBe(42.5);

    const anthropic: ModelProfile = {
      id: 'claude',
      name: 'Claude',
      provider: 'anthropic',
      baseURL: 'https://api.anthropic.com',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      modelName: 'claude-sonnet-4-5',
    };
    const unsupported = await queryProviderBalance(anthropic, 'sk-ant-test');
    expect(unsupported.supported).toBe(false);
  });

  it('refreshes models.dev catalog and computes non-destructive suggestions', async () => {
    const homeDir = makeTempDir('kpbl-catalog-');
    expect(loadModelsDevCatalog(homeDir).source).toBe('bundled');

    const refreshed = await refreshModelsDevCatalog({
      homeDir,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            openai: {
              models: {
                'gpt-5-mini': {
                  name: 'GPT-5 Mini',
                  reasoning: true,
                  modalities: { input: ['text', 'image'] },
                  limit: { context: 400000, output: 16384 },
                  cost: { input: 0.25, output: 2, cache_read: 0.025 },
                },
              },
            },
          }),
          { status: 200 },
        ),
    });
    expect(refreshed.source).toBe('remote');
    expect(loadModelsDevCatalog(homeDir).source).toBe('cache');

    const userProfile: ModelProfile = {
      id: 'my-gpt5-mini',
      name: 'My Custom Name',
      provider: 'openai-responses',
      baseURL: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      modelName: 'gpt-5-mini',
      contextWindow: 128000, // 用户手动配置，绝不能被建议覆盖
    };
    const suggestions = computeCatalogSuggestions([userProfile], refreshed);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]!.suggestedPatch.contextWindow).toBeUndefined();
    expect(suggestions[0]!.suggestedPatch.supportsVision).toBe(true);
    expect(suggestions[0]!.suggestedPatch.pricing?.inputPerMillion).toBe(0.25);
  });

  it('VisionBridgeProvider describes images once (LRU cached) and enforces privacy fail-closed gate', async () => {
    // 关闭状态下允许空 modelId 合法保存
    expect(sanitizeVisionBridgeConfig({ enabled: false, modelId: '' }).enabled).toBe(false);

    let visionCalls = 0;
    let mainModelSaw = '';
    const inner: ModelProvider = {
      name: 'openai-compatible',
      credentialsReady: true,
      async *create(req) {
        mainModelSaw = req.messages[0]!.content.map((b) =>
          b.type === 'text' ? b.text : `[${b.type}]`,
        ).join('\n');
        yield { type: 'text_delta', text: 'done' };
        yield { type: 'message_stop' };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };

    const bridge = new VisionBridgeProvider({
      inner,
      config: { enabled: true, modelId: 'gpt-4.1', concurrency: 2 },
      targetSupportsVision: false,
      targetModelId: 'deepseek-flash',
      createVisionProvider: () => ({
        name: 'openai-responses',
        credentialsReady: true,
        async *create() {
          visionCalls += 1;
          yield { type: 'text_delta', text: '屏幕截图显示报错 ECONNREFUSED 127.0.0.1:5432' };
          yield { type: 'message_stop' };
        },
        assembleToolResults: assembleCanonicalToolResults,
      }),
    });

    const imageReq = {
      messages: [
        {
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: '帮我看看这个报错' },
            {
              type: 'image' as const,
              blobSha256: 'abc1234567890def',
              mediaType: 'image/png' as const,
              byteLength: 1024,
            },
          ],
          timestamp: 1,
        },
      ],
    };

    for await (const _ of bridge.create(imageReq)) {
      // first run
    }
    for await (const _ of bridge.create(imageReq)) {
      // second run should hit LRU cache
    }
    expect(visionCalls).toBe(1);
    expect(mainModelSaw).toContain('<vision-description');
    expect(mainModelSaw).toContain('ECONNREFUSED');

    // 开启隐私脱敏且未放行 allowRawImagesToVision 时，严格阻断
    const blockedBridge = new VisionBridgeProvider({
      inner,
      config: { enabled: true, modelId: 'gpt-4.1' },
      targetSupportsVision: false,
      targetModelId: 'deepseek-flash',
      privacyConfig: { enabled: true, allowRawImagesToVision: false },
      createVisionProvider: () => inner,
    });
    await expect(async () => {
      for await (const _ of blockedBridge.create(imageReq)) {
        // should reject
      }
    }).rejects.toThrow(/隐私脱敏/);
  });

  it('blocks SSRF/key-exfil baseURL in queryProviderBalance and preserves corrupt credential-pools.json', async () => {
    const evilProfile: ModelProfile = {
      id: 'evil-deepseek',
      name: 'Evil',
      provider: 'openai-compatible',
      baseURL: 'https://attacker.example/deepseek/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      modelName: 'deepseek-flash',
    };
    let fetched = false;
    const res = await queryProviderBalance(evilProfile, 'sk-real-secret', {
      fetchImpl: async () => {
        fetched = true;
        return new Response('{}', { status: 200 });
      },
    });
    expect(fetched).toBe(false);
    expect(res.supported).toBe(false);

    // 损坏的 credential-pools.json 写入时必须抛错保护既有数据，不静默清空
    const homeDir = makeTempDir('kpbl-pool-corrupt-');
    const poolPath = path.join(homeDir, '.kapibala', 'credential-pools.json');
    fs.mkdirSync(path.dirname(poolPath), { recursive: true });
    fs.writeFileSync(poolPath, '{corrupt json', 'utf8');
    expect(() => addPoolAccount('deepseek', { label: 'New', apiKey: 'sk-new' }, homeDir)).toThrow(
      /凭据池文件损坏/,
    );
    expect(fs.readFileSync(poolPath, 'utf8')).toBe('{corrupt json');
  });

  it('matches bare family pool names in createModelBinding, classifies ModelError(403) as cooldown, and guards invalid pool/vision inputs', () => {
    // 1. 裸厂商名 'deepseek' 应与 credentialGroup() 返回的 'family:deepseek' 正常匹配
    const homeDir = makeTempDir('kpbl-pool-bind-');
    addPoolAccount('deepseek', { label: 'Primary', apiKey: 'sk-pool-key-1234' }, homeDir);
    const deepseekProfile: ModelProfile = {
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      provider: 'openai-compatible',
      baseURL: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      modelName: 'deepseek-chat',
    };
    const settings = { ...createUserSettingsSkeleton(), profiles: [deepseekProfile] };
    const binding = createModelBinding(deepseekProfile, settings, { homeDir });
    expect(binding.provider).toBeInstanceOf(AccountPoolProvider);

    // 2. ModelError(status: 403) 的 code 为 MODEL_AUTHENTICATION，必须走单模型冷却而非永久标死
    const err403 = new ModelError('model access forbidden', { status: 403 });
    const classified = classifyPoolFailure(err403);
    expect(classified.nextStatus).toBe('cooldown');
    expect(classified.modelScoped).toBe(true);

    // 3. 拒绝原型链保留键名作为 providerGroup
    expect(() =>
      addPoolAccount('constructor', { label: 'Bad', apiKey: 'sk-bad' }, homeDir),
    ).toThrow(/无效/);
    expect(() => addPoolAccount('__proto__', { label: 'Bad', apiKey: 'sk-bad' }, homeDir)).toThrow(
      /无效/,
    );

    // 4. NaN concurrency 安全回退默认值 2
    const sanitized = sanitizeVisionBridgeConfig({
      enabled: false,
      modelId: '',
      concurrency: Number.NaN,
      timeoutMs: Number.POSITIVE_INFINITY,
    });
    expect(sanitized.concurrency).toBe(2);
    expect(sanitized.timeoutMs).toBe(120_000);
  });

  it('never reuses removed pool key as fallback and resolves pool-only credentials consistently', async () => {
    const homeDir = makeTempDir('kpbl-pool-revoke-');
    const created = addPoolAccount(
      'deepseek',
      { label: 'Only Slot', apiKey: 'sk-revoked-pool-key' },
      homeDir,
    );
    const deepseekProfile: ModelProfile = {
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      provider: 'openai-compatible',
      baseURL: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'KPBL_UNSET_DEEPSEEK_KEY_TEST',
      modelName: 'deepseek-chat',
    };
    const settings = {
      ...createUserSettingsSkeleton(),
      profiles: [
        deepseekProfile,
        ...structuredClone(BUILTIN_PROFILES).filter((p) => p.id !== 'deepseek-chat'),
      ],
    };

    // 仅配置额度池时 resolveEffectiveApiKey 与 pickAdvisorProfile 均能识别池内凭据
    const resolved = resolveEffectiveApiKey(deepseekProfile, settings, homeDir);
    expect(resolved).toEqual({ key: 'sk-revoked-pool-key', source: 'pool' });

    const anthropic = settings.profiles.find((p) => p.provider === 'anthropic')!;
    const picked = pickAdvisorProfile(settings, anthropic, undefined, homeDir);
    expect(picked.crossVendor).toBe(true);
    expect(picked.profile.id).toBe('deepseek-chat');

    // 创建绑定后立即删除最后一个池槽位，继续发请求必须 fail-closed 报错，严禁复用已删密钥
    const binding = createModelBinding(deepseekProfile, settings, { homeDir });
    expect(removePoolAccount('deepseek', created.id, homeDir)).toBe(true);
    expect(resolveEffectiveApiKey(deepseekProfile, settings, homeDir)).toBeUndefined();

    const iter = binding.provider.create({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 }],
    });
    await expect(async () => {
      for await (const _ of iter) {
        // should fail before yielding
      }
    }).rejects.toMatchObject({ code: 'MODEL_CREDENTIALS_MISSING' });
  });
});
