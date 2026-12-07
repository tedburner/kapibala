import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../src/capabilities/tools/registry.js';
import { identifyHistory } from '../src/context/history.js';
import { ContextManager } from '../src/context/manager.js';
import { SessionStore } from '../src/context/session-store.js';
import { HookRegistry } from '../src/extensibility/hooks/registry.js';
import { OpenAICompatibleProvider } from '../src/models/openai-compatible/index.js';
import { SimpleModelRouter } from '../src/models/router.js';
import { ToolExecutor } from '../src/runtime/executor/index.js';
import { AgentLoop } from '../src/runtime/loop/index.js';
import type { CanonicalMessage, ModelRequest, SessionEvent } from '../src/types/index.js';
import { ScriptedProvider } from './helpers/mock.js';

const profile = {
  id: 'test',
  name: 'test',
  modelName: 'test',
  provider: 'openai-compatible' as const,
  baseURL: 'http://127.0.0.1:9',
  apiKeyEnv: 'NONE',
  contextWindow: 4096,
};
const text = (role: CanonicalMessage['role'], value: string): CanonicalMessage => ({
  role,
  content: [{ type: 'text', text: value }],
});
const structured = {
  schemaVersion: 1,
  goal: 'continue',
  constraints: [],
  decisions: [],
  completedWork: ['fetched data'],
  pendingWork: [],
  references: [],
  unknownEffects: [],
};

const historyWith = (name: string, size: number) =>
  identifyHistory(
    [
      text('user', 'old request'),
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call-1', name, source: 'builtin', input: { path: 'a.ts' } },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'tool_result', toolUseId: 'call-1', content: '中'.repeat(size) }],
      },
      text('assistant', 'old done'),
      text('user', 'recent request'),
      text('assistant', 'recent done'),
      text('user', 'current request'),
    ],
    'source',
  );

async function drain(
  generator: AsyncGenerator<SessionEvent, ModelRequest>,
): Promise<{ events: SessionEvent[]; request: ModelRequest }> {
  const events: SessionEvent[] = [];
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, request: next.value };
    events.push(next.value);
  }
}

describe('progressive context compression', () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-progressive-'));
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  const make = (provider = new ScriptedProvider([])) =>
    new ContextManager({
      conversationId: 'progressive',
      router: new SimpleModelRouter({ ...profile, contextWindow: '32K' }, provider),
      projectRoot: directory,
      builtInToolNames: () => new Set(['read_file', 'glob', 'grep', 'web_fetch']),
    });

  it('micro-prunes old successful outputs at 55% without calling the summary model', async () => {
    const provider = new ScriptedProvider([]);
    const manager = make(provider);
    const history = historyWith('web_fetch', 2200);
    const result = await drain(
      manager.prepare(history, { messages: manager.project(history) }, profile, 'run', 'threshold'),
    );
    expect(
      result.events.some((event) => event.type === 'compaction_finish' && event.kind === 'prune'),
    ).toBe(true);
    expect(provider.requests).toHaveLength(0);
    expect(JSON.stringify(result.request.messages)).toContain('已剪枝');
    expect(JSON.stringify(result.request.messages)).toContain('a.ts');
    // 最近一轮完整交互保持原样。
    expect(result.request.messages.map((m) => m.id).slice(-3)).toEqual(
      history.slice(-3).map((m) => m.id),
    );
    expect(manager.getProjectionGeneration()).toBeGreaterThan(0);
  });

  it('generates an idle pending summary and activates it without a second model call', async () => {
    const provider = new ScriptedProvider([
      [{ type: 'text_delta', text: JSON.stringify(structured) }, { type: 'message_stop' }],
    ]);
    const manager = make(provider);
    const history = historyWith('spawn_agent', 3000);
    const request: ModelRequest = { messages: manager.project(history) };
    const generated = await manager.precomputeSummary(history, request, profile);
    expect(generated).toBe(true);
    expect(manager.getPendingSummary()).toBeDefined();
    expect(provider.requests).toHaveLength(1);

    const result = await drain(manager.prepare(history, request, profile, 'run', 'threshold'));
    expect(
      result.events.some((event) => event.type === 'compaction_finish' && event.kind === 'summary'),
    ).toBe(true);
    expect(provider.requests).toHaveLength(1);
    expect(manager.getPendingSummary()).toBeUndefined();
    expect(result.request.messages.length).toBeLessThan(history.length);
  });

  it('keeps turns made eligible after the pending summary was generated', async () => {
    const provider = new ScriptedProvider([
      [{ type: 'text_delta', text: JSON.stringify(structured) }, { type: 'message_stop' }],
    ]);
    const manager = make(provider);
    const history = historyWith('spawn_agent', 3000);
    expect(
      await manager.precomputeSummary(history, { messages: manager.project(history) }, profile),
    ).toBe(true);
    history.push(
      ...identifyHistory(
        [text('assistant', 'current done'), text('user', 'new request')],
        'following turn',
      ),
    );

    const result = await drain(
      manager.prepare(history, { messages: manager.project(history) }, profile, 'run', 'threshold'),
    );

    expect(result.events.some((event) => event.type === 'compaction_finish')).toBe(true);
    expect(result.request.messages.map((message) => message.id).slice(1)).toEqual(
      history.slice(4).map((message) => message.id),
    );
  });

  it('keeps a pruned result outside the pending checkpoint across projection and restore', async () => {
    const file = path.join(directory, 'partial-checkpoint.jsonl');
    const store = await SessionStore.create(file, {
      conversationId: 'progressive',
      projectRoot: directory,
      initialCwd: directory,
    });
    const provider = new ScriptedProvider([
      [{ type: 'text_delta', text: JSON.stringify(structured) }, { type: 'message_stop' }],
    ]);
    const options = {
      conversationId: 'progressive',
      router: new SimpleModelRouter({ ...profile, contextWindow: '32K' }, provider),
      projectRoot: directory,
      builtInToolNames: () => new Set(['web_fetch']),
    };
    const manager = new ContextManager({ ...options, store });
    const history = historyWith('spawn_agent', 2800);
    history.splice(
      5,
      0,
      ...identifyHistory(
        [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'retained-call',
                name: 'web_fetch',
                source: 'builtin',
                input: {},
              },
            ],
          },
          {
            role: 'tool',
            content: [
              { type: 'tool_result', toolUseId: 'retained-call', content: '中'.repeat(300) },
            ],
          },
        ],
        'retained transaction',
      ),
    );
    for (const message of history) await store.append(message);
    expect(
      await manager.precomputeSummary(history, { messages: manager.project(history) }, profile),
    ).toBe(true);

    const extension = identifyHistory(
      [text('assistant', 'current done'), text('user', 'next request')],
      'new completed turn',
    );
    for (const message of extension) await store.append(message);
    history.push(...extension);
    const first = await drain(
      manager.prepare(history, { messages: manager.project(history) }, profile),
    );
    expect(
      first.events.filter((event) => event.type === 'compaction_finish').map((event) => event.kind),
    ).toEqual(['prune', 'summary']);
    const resultFor = (messages: readonly CanonicalMessage[], toolUseId: string) =>
      messages
        .flatMap((message) => message.content)
        .find((block) => block.type === 'tool_result' && block.toolUseId === toolUseId);
    const pruned = resultFor(first.request.messages, 'retained-call');
    expect(pruned).toMatchObject({ content: expect.stringContaining('已剪枝') });

    const next = await drain(
      manager.prepare(history, { messages: manager.project(history) }, profile),
    );
    expect(resultFor(next.request.messages, 'retained-call')).toEqual(pruned);

    const subsequent = identifyHistory(
      [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'later-call', name: 'web_fetch', source: 'builtin', input: {} },
          ],
        },
        {
          role: 'tool',
          content: [{ type: 'tool_result', toolUseId: 'later-call', content: '中'.repeat(2200) }],
        },
        text('assistant', 'next done'),
        text('user', 'most recent completed request'),
        text('assistant', 'most recent done'),
        text('user', 'current request'),
      ],
      'post-checkpoint transaction',
    );
    for (const message of subsequent) await store.append(message);
    history.push(...subsequent);
    const afterCheckpoint = await drain(
      manager.prepare(history, { messages: manager.project(history) }, profile),
    );
    const laterPruned = resultFor(afterCheckpoint.request.messages, 'later-call');
    expect(laterPruned).toMatchObject({ content: expect.stringContaining('已剪枝') });
    // 升级前各检查点之后首条剪枝从空前驱开始，恢复仍须接受该链。
    const records = (await store.loadState()).records;
    expect(
      records.filter((record) => record.type === 'context_pruned').at(-1)?.payload,
    ).toMatchObject({
      baseCheckpointId: manager.getCheckpoint()?.id,
      previousPruningId: null,
    });
    const reopened = await SessionStore.open(file);
    const restored = new ContextManager({ ...options, store: reopened });
    const reloadedHistory = await reopened.load();
    await restored.restore(reloadedHistory);
    const restoredProjection = restored.project(reloadedHistory);
    expect(resultFor(restoredProjection, 'retained-call')).toEqual(pruned);
    expect(resultFor(restoredProjection, 'later-call')).toEqual(laterPruned);
  });

  it('skips background pre-summary below the 65% line', async () => {
    const provider = new ScriptedProvider([]);
    const manager = make(provider);
    const history = historyWith('spawn_agent', 100);
    expect(
      await manager.precomputeSummary(history, { messages: manager.project(history) }, profile),
    ).toBe(false);
    expect(provider.requests).toHaveLength(0);
    expect(manager.getPendingSummary()).toBeUndefined();
  });

  it('rejects an overflow retry unless both tokens and projection generation strictly improve', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        calls++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: { type: 'invalid_request_error', message: 'prompt is too long: 5000 tokens' },
            }),
            { status: 400 },
          ),
        );
      }),
    );
    const provider = new OpenAICompatibleProvider({
      baseURL: 'https://test.invalid',
      apiKey: 'test',
      modelName: 'test',
    });
    const tools = new ToolRegistry();
    const hooks = new HookRegistry();
    const loop = new AgentLoop({
      provider,
      tools,
      hooks,
      executor: new ToolExecutor({ tools, hooks, rootDir: process.cwd() }),
      async *prepareRequest(candidate, _history, reason) {
        yield* [];
        return reason === 'overflow'
          ? {
              ...candidate,
              messages: [{ role: 'user', content: [{ type: 'text', text: 'short' }] }],
            }
          : candidate;
      },
      // 序列化载荷变化了，但 Token 估算没有严格下降且投影代数未递增 → 必须拒绝重试。
      estimateRequest: () => 100,
      projectionGeneration: () => 0,
    });
    const history: CanonicalMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'old' }] },
    ];
    const events: SessionEvent[] = [];
    for await (const event of loop.run(history)) events.push(event);
    expect(events.some((event) => event.type === 'error')).toBe(true);
    expect(calls).toBe(1);
    vi.unstubAllGlobals();
  });
});
