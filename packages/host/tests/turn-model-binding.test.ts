import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  ModelError,
  type ModelProfile,
  WorkspaceLeaseCoordinator,
  assembleCanonicalToolResults,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { createManagedSession } from '../src/host/managed-session.js';
import { createModelBinding } from '../src/host/model-bindings.js';
import { type TurnModelBinding, withTurnModelBinding } from '../src/host/run-options.js';
import {
  type UserSettings,
  createUserSettingsSkeleton,
  saveGlobalSettings,
  trustProject,
} from '../src/host/settings.js';
import type { ViewMessage } from '../src/view-model/index.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

/** 本地 OpenAI 兼容 SSE 桩：记录请求里的模型名，按到达顺序回放序号文本。 */
async function modelServer(): Promise<{ port: number; models: string[] }> {
  const models: string[] = [];
  const server = http.createServer((req, res) => {
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      models.push(String(JSON.parse(body || '{}').model));
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'cmpl-turn',
          choices: [
            { index: 0, delta: { content: `answer ${models.length}` }, finish_reason: 'stop' },
          ],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, models };
}

afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of tempDirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 各轮助手消息上的模型标签；标签取自已落盘的实际模型 ID，重开会话后依然成立。 */
function turnLabels(messages: readonly ViewMessage[]): (string | undefined)[] {
  return messages.filter((m) => m.role === 'assistant').map((m) => m.turnMeta?.modelLabel);
}

const assistantText = (messages: readonly ViewMessage[]): string =>
  messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.blocks.map((b) => b.text))
    .join('');

const profile = (id: string, name: string, port: number, contextWindow: number): ModelProfile => ({
  id,
  name,
  provider: 'openai-compatible',
  modelName: `${id}-model`,
  baseURL: `http://127.0.0.1:${port}/v1`,
  apiKey: `sk-${id}-key-00000`,
  apiKeyEnv: 'NONE',
  contextWindow,
});

const sessionOptions = (home: string, workspace: string) => ({
  workspaceRoot: workspace,
  homeDirectory: home,
  approvalChannel: { requestApproval: async () => 'deny_once' as const },
  leaseCoordinator: new WorkspaceLeaseCoordinator(),
});

describe('ManagedHostSession 单轮模型绑定', () => {
  it('显式绑定只作用于本轮：请求打到绑定端点，历史标记实际模型，会话配置与下一轮沿用原设置', async () => {
    const home = makeTempDir('kpbl-turn-binding-home-');
    const workspace = makeTempDir('kpbl-turn-binding-ws-');
    const defaultServer = await modelServer();
    const overrideServer = await modelServer();
    const settings: UserSettings = {
      ...createUserSettingsSkeleton(),
      defaultModel: 'turn-default',
      profiles: [
        profile('turn-default', 'Default', defaultServer.port, 32_000),
        profile('turn-override', 'Override', overrideServer.port, 128_000),
      ],
    };
    saveGlobalSettings(settings, { homeDir: home });
    trustProject(createUserSettingsSkeleton(), workspace, { homeDir: home });
    // 与远程发送同一条构造路径：按目录里的档案创建端点一致的只读绑定。
    const override = createModelBinding(settings.profiles[1]!, settings);
    const options = sessionOptions(home, workspace);

    const managed = await createManagedSession(options);
    try {
      await managed.run('first', undefined, withTurnModelBinding({}, override));
      expect(overrideServer.models).toEqual(['turn-override-model']);
      expect(defaultServer.models).toEqual([]);
      expect(assistantText(managed.snapshot().messages)).toBe('answer 1');
      expect(turnLabels(managed.snapshot().messages)).toEqual(['Override']);
      // 绑定不写回会话配置：角色路由与对外配置都保持原样。
      expect(managed.configuration().profileId).toBe('turn-default');
      for (const role of ['default', 'planning', 'execution', 'fast'] as const)
        expect(managed.session.getActiveProfile(role).id).not.toBe('turn-override');

      await managed.run('second');
      expect(defaultServer.models).toEqual(['turn-default-model']);
      expect(overrideServer.models).toEqual(['turn-override-model']);
      expect(turnLabels(managed.snapshot().messages)).toEqual(['Override', 'Default']);
    } finally {
      await managed.dispose();
    }

    // 重开会话：覆写轮的模型标记来自已落盘的实际模型 ID，不依赖进程内状态。
    const reopened = await createManagedSession({
      ...options,
      conversationId: managed.conversationId,
    });
    try {
      expect(turnLabels(reopened.snapshot().messages)).toEqual(['Override', 'Default']);
      expect(reopened.configuration().profileId).toBe('turn-default');
    } finally {
      await reopened.dispose();
    }
  });

  it('绑定不合法、缺凭据或与接力上下文并用时，在追加消息前拒绝且不落到默认模型', async () => {
    const home = makeTempDir('kpbl-turn-binding-home-');
    const workspace = makeTempDir('kpbl-turn-binding-ws-');
    const defaultServer = await modelServer();
    const base = profile('turn-default', 'Default', defaultServer.port, 32_000);
    saveGlobalSettings(
      { ...createUserSettingsSkeleton(), defaultModel: base.id, profiles: [base] },
      { homeDir: home },
    );
    trustProject(createUserSettingsSkeleton(), workspace, { homeDir: home });
    const valid = createModelBinding(base, { profiles: [base] });
    // 缺密钥绑定的形状与宿主占位 Provider 一致：档案有效，但 Provider 明确未就绪。
    const notReady: TurnModelBinding = {
      profile: { ...base, id: 'turn-no-key', name: 'No Key' },
      provider: {
        name: base.provider,
        credentialsReady: false,
        binding: { protocol: base.provider, baseURL: base.baseURL, modelName: base.modelName },
        create(): never {
          throw new Error('未就绪的 Provider 不得被调用');
        },
        assembleToolResults: assembleCanonicalToolResults,
      },
    };
    const malformed = { profile: { id: 'x' } } as unknown as TurnModelBinding;
    const managed = await createManagedSession(sessionOptions(home, workspace));
    try {
      const before = managed.snapshot().messages.length;
      const size = () => managed.snapshot().messages.length;

      const rejected = await managed
        .run('malformed', undefined, withTurnModelBinding({}, malformed))
        .catch((error: unknown) => error);
      expect(rejected).toBeInstanceOf(ModelError);
      expect((rejected as ModelError).code).toBe('MODEL_INVALID_REQUEST');
      expect(size()).toBe(before);

      await expect(
        managed.run('no key', undefined, withTurnModelBinding({}, notReady)),
      ).rejects.toThrow(/requires credentials/);
      expect(size()).toBe(before);
      expect(managed.isBusy()).toBe(false);

      // 接力走预备任务入口，不经主任务运行选项：并用会让绑定被静默丢弃，必须显式拒绝。
      await expect(
        managed.run(
          'handoff',
          undefined,
          withTurnModelBinding({ handoff: { fromTitle: '旧会话', context: '前情提要' } }, valid),
        ),
      ).rejects.toThrow('单轮模型绑定不能与接力上下文同时使用');
      expect(size()).toBe(before);
      expect(defaultServer.models).toEqual([]);

      await managed.run('after rejections');
      expect(defaultServer.models).toEqual([`${base.id}-model`]);
      expect(size()).toBe(before + 2);
    } finally {
      await managed.dispose();
    }
  });
});
