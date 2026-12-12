import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSession } from '../src/context/session/index.js';
import { ModelError } from '../src/errors/index.js';
import {
  type ModelProfile,
  type ModelProvider,
  assembleCanonicalToolResults,
} from '../src/models/index.js';
import type { ModelEvent, ModelRequest, SessionEvent } from '../src/types/index.js';
import { ScriptedProvider } from './helpers/mock.js';

/** 宿主内部约定的单轮绑定：与宿主 run-options 同构，不进入 Core 的公开运行选项类型。 */
interface TurnBinding {
  readonly profile: ModelProfile;
  readonly provider: ModelProvider;
}
type PublicRunOptions = NonNullable<Parameters<typeof AgentSession.prototype.run>[1]>;

/** 按宿主内部约定附加绑定：公开选项类型不收录该字段，这里以内部类型转交，避免多余属性检查。 */
function binding(turnModelBinding: TurnBinding, signal?: AbortSignal): PublicRunOptions {
  return { turnModelBinding, ...(signal ? { signal } : {}) } as PublicRunOptions;
}

const DEFAULT_PROFILE: ModelProfile = {
  id: 'turn-default',
  name: 'Default',
  provider: 'openai-compatible',
  baseURL: 'https://default.invalid/v1',
  apiKeyEnv: 'NONE',
  modelName: 'default-model',
  contextWindow: 32_000,
};
const OVERRIDE_PROFILE: ModelProfile = {
  ...DEFAULT_PROFILE,
  id: 'turn-override',
  name: 'Override',
  modelName: 'override-model',
  contextWindow: 128_000,
};
const answer = (text: string): ModelEvent[][] => [
  [{ type: 'text_delta', text }, { type: 'message_stop' }],
];

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function createSession(provider: ModelProvider): AgentSession {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-turn-binding-'));
  directories.push(directory);
  return new AgentSession({
    workspaceRoot: directory,
    mode: 'Auto',
    defaultProfile: DEFAULT_PROFILE,
    defaultProvider: provider,
  });
}

/** 完整消费一次运行；失败既可能以事件也可能以异常上报，两种都收下交给用例断言。 */
async function drive(
  iterable: AsyncIterable<SessionEvent>,
): Promise<{ events: SessionEvent[]; failure?: unknown }> {
  const events: SessionEvent[] = [];
  try {
    for await (const event of iterable) events.push(event);
  } catch (error) {
    return { events, failure: error };
  }
  return { events };
}

describe('AgentSession per-turn model binding', () => {
  it('覆写轮内的自动重试留在同一绑定上，不回到会话默认模型', async () => {
    const defaultProvider = new ScriptedProvider(answer('default answer'));
    let attempts = 0;
    const flaky: ModelProvider = {
      name: 'override-flaky',
      assembleToolResults: assembleCanonicalToolResults,
      async *create(): AsyncIterable<ModelEvent> {
        attempts++;
        if (attempts === 1)
          throw new ModelError('Too Many Requests', { status: 429, retryAfterMs: 5 });
        yield { type: 'text_delta', text: 'recovered' };
        yield { type: 'message_stop' };
      },
    };
    const session = createSession(defaultProvider);
    try {
      const result = await drive(
        session.run('flaky', binding({ profile: OVERRIDE_PROFILE, provider: flaky })),
      );
      expect(result.failure).toBeUndefined();
      expect(attempts).toBe(2);
      expect(defaultProvider.requests).toHaveLength(0);
    } finally {
      await session.destroy();
    }
  });

  it('单轮绑定只作用于本轮：请求、预算与用量取绑定档案，会话角色配置原样保留', async () => {
    const defaultProvider = new ScriptedProvider(answer('default answer'));
    const overrideProvider = new ScriptedProvider(answer('override answer'));
    const session = createSession(defaultProvider);
    try {
      const first = await drive(
        session.run('first', binding({ profile: OVERRIDE_PROFILE, provider: overrideProvider })),
      );
      expect(first.failure).toBeUndefined();
      expect(overrideProvider.requests).toHaveLength(1);
      expect(defaultProvider.requests).toHaveLength(0);
      // 运行指标以绑定档案的窗口为上限，而不是会话默认档案的窗口。
      expect(session.getLastRunMetrics()?.contextUsage?.limitTokens).toBe(128_000);

      expect(session.getActiveProfile().id).toBe('turn-default');
      expect(session.getModelRole()).toBe('default');
      // 绑定随本轮结束失效：Fork 捕获与统计面板不得继续沿用覆写模型。
      expect(session.getForkSnapshot()).toBeUndefined();
      expect(session.getStats().activeModel).toBe('Default');

      const second = await drive(session.run('second'));
      expect(second.failure).toBeUndefined();
      expect(defaultProvider.requests).toHaveLength(1);
      expect(overrideProvider.requests).toHaveLength(1);
      expect(session.getLastRunMetrics()?.contextUsage?.limitTokens).toBe(32_000);
      // 两轮都落进了同一份历史，覆写轮不产生额外的用户消息。
      expect(session.getHistory().filter((message) => message.role === 'user')).toHaveLength(2);
    } finally {
      await session.destroy();
    }
  });

  it('绑定缺凭据时在追加消息之前失败，会话保持可用', async () => {
    const defaultProvider = new ScriptedProvider(answer('default answer'));
    const overrideProvider = new ScriptedProvider(answer('never used'));
    const missingCredentials = Object.assign(Object.create(overrideProvider) as ModelProvider, {
      credentialsReady: false,
    });
    const session = createSession(defaultProvider);
    try {
      const rejected = await drive(
        session.run(
          'blocked',
          binding({ profile: OVERRIDE_PROFILE, provider: missingCredentials }),
        ),
      );
      expect(rejected.failure).toBeInstanceOf(ModelError);
      expect(overrideProvider.requests).toHaveLength(0);
      expect(defaultProvider.requests).toHaveLength(0);
      expect(session.getHistory()).toHaveLength(0);
      expect(session.isBusy()).toBe(false);

      const next = await drive(session.run('after blocked'));
      expect(next.failure).toBeUndefined();
      expect(defaultProvider.requests).toHaveLength(1);
    } finally {
      await session.destroy();
    }
  });

  it('覆写轮失败或被取消后，下一轮回到会话默认模型', async () => {
    const defaultProvider = new ScriptedProvider([
      ...answer('after failure'),
      ...answer('after cancel'),
    ]);
    let failingCalls = 0;
    const failing: ModelProvider = {
      name: 'override-failing',
      assembleToolResults: assembleCanonicalToolResults,
      async *create(): AsyncIterable<ModelEvent> {
        failingCalls++;
        yield* [];
        throw new ModelError('Service maintenance', { status: 503, retryAfterMs: 75_200 });
      },
    };
    const session = createSession(defaultProvider);
    try {
      const failed = await drive(
        session.run('boom', binding({ profile: OVERRIDE_PROFILE, provider: failing })),
      );
      expect(
        failed.failure !== undefined || failed.events.some((event) => event.type === 'error'),
      ).toBe(true);
      // 503 且服务端要求等待超过重试上限：不重试，只调用一次。
      expect(failingCalls).toBe(1);
      expect(session.isBusy()).toBe(false);
      expect(session.getForkSnapshot()).toBeUndefined();

      const recovered = await drive(session.run('after failure'));
      expect(recovered.failure).toBeUndefined();
      expect(defaultProvider.requests).toHaveLength(1);

      const controller = new AbortController();
      let slowCalls = 0;
      const slow: ModelProvider = {
        name: 'override-slow',
        assembleToolResults: assembleCanonicalToolResults,
        async *create(request: ModelRequest): AsyncIterable<ModelEvent> {
          slowCalls++;
          yield { type: 'text_delta', text: 'partial' };
          await new Promise<void>((resolve) => {
            request.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      };
      // 等覆写模型真正开始输出再取消：确认本轮确实落在覆写 Provider 上。
      for await (const event of session.run(
        'cancel me',
        binding({ profile: OVERRIDE_PROFILE, provider: slow }, controller.signal),
      )) {
        if (event.type !== 'text_delta') continue;
        controller.abort();
        break;
      }
      expect(slowCalls).toBe(1);
      await vi.waitFor(() => expect(session.isBusy()).toBe(false));

      const afterCancel = await drive(session.run('after cancel'));
      expect(afterCancel.failure).toBeUndefined();
      expect(defaultProvider.requests).toHaveLength(2);
    } finally {
      await session.destroy();
    }
  });
});
