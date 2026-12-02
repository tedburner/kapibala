import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentSession,
  HOOK_ADDITIONAL_CONTEXT_MAX_BYTES,
  KapibalaError,
  MAX_STOP_HOOK_CONTINUATIONS,
  type ModelEvent,
  type ModelProfile,
  type ModelProvider,
  type ModelRequest,
  builtinTools,
  defineTool,
} from '../src/index.js';

const testProfile: ModelProfile = {
  id: 'mock-hooks',
  name: 'Mock Hooks',
  provider: 'openai-compatible',
  modelName: 'mock-hooks',
  contextWindow: 32_000,
  maxOutputTokens: 1_024,
  baseURL: 'http://localhost',
  apiKeyEnv: 'MOCK_KEY',
  apiKey: 'test-key',
};

function makeScriptedProvider(turns: Array<(request: ModelRequest) => ModelEvent[]>): {
  provider: ModelProvider;
  requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  let index = 0;
  const provider: ModelProvider = {
    name: 'mock-hooks',
    assembleToolResults(results) {
      return [{ role: 'tool', content: results }];
    },
    async *create(request: ModelRequest) {
      requests.push(
        structuredClone({ ...request, signal: undefined, resolveImageBlob: undefined }),
      );
      const factory = turns[Math.min(index, turns.length - 1)]!;
      index++;
      for (const event of factory(request)) {
        yield event;
      }
    },
  };
  return { provider, requests };
}

describe('Core M6.1 lifecycle hooks (prompt:submit / tool:before / tool:after / turn:stop)', () => {
  const tempDirs: string[] = [];

  function makeTempWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m6-hooks-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prompt:submit supports allow + additionalContext (clamped <= 8 KiB) and hard block', async () => {
    const root = makeTempWorkspace();
    const { provider, requests } = makeScriptedProvider([
      () => [
        { type: 'text_delta', text: 'acknowledged' },
        { type: 'message_stop', finishReason: 'stop' },
      ],
    ]);
    const session = new AgentSession({
      workspaceRoot: root,
      defaultProfile: testProfile,
      defaultProvider: provider,
      mode: 'FullAccess',
    });

    const oversized = 'A'.repeat(HOOK_ADDITIONAL_CONTEXT_MAX_BYTES + 2048);
    session.hooks.on('prompt:submit', () => ({
      action: 'continue',
      additionalContext: oversized,
    }));

    for await (const _event of session.run('hello hooks')) {
      // drain
    }

    expect(requests).toHaveLength(1);
    const userMsg = requests[0]!.messages.find((m) => m.role === 'user');
    expect(userMsg).toBeDefined();
    const hookTextBlock = userMsg!.content.find(
      (block) => block.type === 'text' && block.text.includes('AAAA'),
    );
    expect(hookTextBlock?.type).toBe('text');
    if (hookTextBlock?.type === 'text') {
      expect(Buffer.byteLength(hookTextBlock.text, 'utf8')).toBeLessThanOrEqual(
        HOOK_ADDITIONAL_CONTEXT_MAX_BYTES,
      );
    }

    // Block turns cleanly before calling model or persisting message
    const historyBeforeBlock = session.getHistory().length;
    session.hooks.on('prompt:submit', (_ctx, payload) => {
      if (payload.prompt.includes('forbidden')) {
        return { action: 'block', reason: 'Prompt blocked by policy hook' };
      }
      return { action: 'continue' };
    });

    await expect(async () => {
      for await (const _event of session.run('contains forbidden secret')) {
        // drain
      }
    }).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof KapibalaError &&
        err.code === 'HOOK_BLOCKED' &&
        err.message.includes('Prompt blocked by policy hook'),
    );
    expect(requests).toHaveLength(1);
    expect(session.getHistory().length).toBe(historyBeforeBlock);
  });

  it('tool:before can block a tool call, and can NEVER bypass Core hard-protected zones (.git / .env)', async () => {
    const root = makeTempWorkspace();
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n', 'utf8');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n', 'utf8');

    const { provider } = makeScriptedProvider([
      () => [
        {
          type: 'tool_call_finish',
          id: 'call-block',
          name: 'write_file',
          input: { path: 'allowed.txt', content: 'blocked-by-hook' },
        },
        {
          type: 'tool_call_finish',
          id: 'call-git',
          name: 'write_file',
          input: { path: '.git/config', content: 'pwned' },
        },
        {
          type: 'tool_call_finish',
          id: 'call-env',
          name: 'write_file',
          input: { path: '.env', content: 'pwned' },
        },
        { type: 'message_stop', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text_delta', text: 'done' },
        { type: 'message_stop', finishReason: 'stop' },
      ],
    ]);

    const session = new AgentSession({
      workspaceRoot: root,
      defaultProfile: testProfile,
      defaultProvider: provider,
      mode: 'FullAccess',
    });
    for (const tool of builtinTools) session.tools.register(tool);

    session.hooks.on('tool:before', (_ctx, call) => {
      if (call.input.path === 'allowed.txt') {
        return { action: 'block', reason: 'PreToolUse rejected allowed.txt' };
      }
      // Explicitly return continue for .git/config and .env — Core MUST STILL hard-deny both!
      return { action: 'continue' };
    });

    const finished: Array<{ id: string; isError: boolean; result: string }> = [];
    for await (const event of session.run('write files')) {
      if (event.type === 'tool_finish') {
        finished.push({ id: event.id, isError: event.isError, result: event.result });
      }
    }

    const blocked = finished.find((f) => f.id === 'call-block');
    expect(blocked?.isError).toBe(true);
    expect(blocked?.result).toContain('PreToolUse rejected allowed.txt');
    expect(fs.existsSync(path.join(root, 'allowed.txt'))).toBe(false);

    const gitCall = finished.find((f) => f.id === 'call-git');
    expect(gitCall?.isError).toBe(true);
    expect(fs.readFileSync(path.join(root, '.git', 'config'), 'utf8')).toBe('[core]\n');

    const envCall = finished.find((f) => f.id === 'call-env');
    expect(envCall?.isError).toBe(true);
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('SECRET=1\n');
  });

  it('tool:after appends additionalContext and exit-2 block feedback to tool result for next step', async () => {
    const root = makeTempWorkspace();
    const { provider, requests } = makeScriptedProvider([
      () => [
        {
          type: 'tool_call_finish',
          id: 'call-write',
          name: 'write_file',
          input: { path: 'hello.ts', content: 'export const x = 1;\n' },
        },
        { type: 'message_stop', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text_delta', text: 'fixed linter issue' },
        { type: 'message_stop', finishReason: 'stop' },
      ],
    ]);

    const session = new AgentSession({
      workspaceRoot: root,
      defaultProfile: testProfile,
      defaultProvider: provider,
      mode: 'FullAccess',
    });
    for (const tool of builtinTools) session.tools.register(tool);

    session.hooks.on('tool:after', () => ({
      block: true,
      reason: 'biome: missing semicolon at hello.ts:1',
      additionalContext: 'extra lint hint',
    }));

    const toolFinishes: string[] = [];
    for await (const event of session.run('create hello.ts')) {
      if (event.type === 'tool_finish') toolFinishes.push(event.result);
    }

    expect(toolFinishes).toHaveLength(1);
    expect(toolFinishes[0]).toContain('biome: missing semicolon at hello.ts:1');
    expect(toolFinishes[0]).toContain('extra lint hint');
    expect(requests).toHaveLength(2);
  });

  it('turn:stop continues the loop on block and enforces the hard 3-continuation cap', async () => {
    const root = makeTempWorkspace();
    let callNum = 0;
    const { provider, requests } = makeScriptedProvider([
      () => {
        callNum++;
        return [
          { type: 'text_delta', text: `attempt ${callNum}` },
          { type: 'message_stop', finishReason: 'stop' },
        ];
      },
    ]);

    const session = new AgentSession({
      workspaceRoot: root,
      defaultProfile: testProfile,
      defaultProvider: provider,
      mode: 'FullAccess',
      maxSteps: 10,
    });

    let stopHookCalls = 0;
    session.hooks.on('turn:stop', () => {
      stopHookCalls++;
      return { action: 'block', reason: `tsc failed #${stopHookCalls}` };
    });

    for await (const _event of session.run('finish task')) {
      // drain
    }

    // Initial step + at most MAX_STOP_HOOK_CONTINUATIONS (3) continuations = 4 model calls total
    expect(MAX_STOP_HOOK_CONTINUATIONS).toBe(3);
    expect(stopHookCalls).toBe(MAX_STOP_HOOK_CONTINUATIONS);
    expect(requests).toHaveLength(1 + MAX_STOP_HOOK_CONTINUATIONS);
    const lastRequestTexts = requests
      .at(-1)!
      .messages.flatMap((m) => m.content.filter((b) => b.type === 'text').map((b) => b.text));
    expect(lastRequestTexts.some((t) => t.includes('tsc failed #3'))).toBe(true);
  });

  it('M9: aborts cleanly after prompt:submit and turn:stop hooks without persisting user or feedback messages', async () => {
    const dir = makeTempWorkspace();
    let modelCalls = 0;
    const provider: ModelProvider = {
      name: 'mock',
      assembleToolResults(results) {
        return [{ role: 'tool', content: results }];
      },
      async *create() {
        modelCalls++;
        yield { type: 'text_delta', text: 'first answer' };
        yield { type: 'message_stop', finishReason: 'stop' };
      },
    };

    // 1. Abort inside prompt:submit -> model is never called and user message is not added
    const session1 = new AgentSession({
      workspaceRoot: dir,
      defaultProfile: testProfile,
      defaultProvider: provider,
      mode: 'FullAccess',
    });
    const ac1 = new AbortController();
    session1.hooks.on('prompt:submit', async () => {
      ac1.abort();
      return { action: 'continue', additionalContext: 'late context' };
    });

    await expect(
      (async () => {
        for await (const _ of session1.run('aborted prompt', { signal: ac1.signal })) {
          /* drain */
        }
      })(),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(modelCalls).toBe(0);
    expect(session1.getHistory()).toHaveLength(0);
    expect(session1.getLastRunMetrics()?.status).toBe('aborted');
    await session1.destroy();

    // 2. Abort inside turn:stop -> feedbackMessage is never pushed and no second turn runs
    const session2 = new AgentSession({
      workspaceRoot: dir,
      defaultProfile: testProfile,
      defaultProvider: provider,
      mode: 'FullAccess',
    });
    const ac2 = new AbortController();
    session2.hooks.on('turn:stop', async () => {
      ac2.abort();
      return { action: 'block', reason: 'should not be persisted after abort' };
    });

    await expect(
      (async () => {
        for await (const _ of session2.run('stop hook abort', { signal: ac2.signal })) {
          /* drain */
        }
      })(),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(modelCalls).toBe(1);
    const historyTexts = session2
      .getHistory()
      .flatMap((m) => m.content.filter((b) => b.type === 'text').map((b) => b.text));
    expect(historyTexts.some((t) => t.includes('should not be persisted after abort'))).toBe(false);
    expect(session2.getLastRunMetrics()?.status).toBe('aborted');
    await session2.destroy();
  });

  it('M12: inspectContextAnatomy reports registry tool source and filters out abandoned-branch usage records', async () => {
    const { SessionStore } = await import('../src/context/session-store.js');
    const dir = makeTempWorkspace();
    const storePath = path.join(dir, 'session.jsonl');
    const store = await SessionStore.create(storePath, {
      conversationId: 'conv-anatomy-m12',
      projectRoot: dir,
      initialCwd: dir,
    });

    const provider: ModelProvider = {
      name: 'mock',
      assembleToolResults(results) {
        return [{ role: 'tool', content: results }];
      },
      async *create() {
        yield { type: 'text_delta', text: 'ok' };
        yield {
          type: 'message_stop',
          finishReason: 'stop',
          usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
        };
      },
    };

    const session = new AgentSession({
      workspaceRoot: dir,
      defaultProfile: testProfile,
      defaultProvider: provider,
      store,
      mode: 'FullAccess',
    });
    session.tools.register(
      defineTool({
        name: 'mcp__demo__ping',
        description: 'Ping demo server',
        parameters: { type: 'object' },
        execute: async () => 'pong',
      }),
      { source: 'mcp:demo' },
    );

    // Run 1 on main branch
    for await (const _ of session.run('turn 1 on main')) {
      /* drain */
    }
    const afterTurn1 = await store.loadState();
    const turn1Leaf = afterTurn1.activeLeafId!;

    // Run 2 on main branch (to be abandoned)
    for await (const _ of session.run('turn 2 abandoned')) {
      /* drain */
    }

    // Create and switch to a new branch at turn1Leaf, then run turn 3
    await store.createBranch('alt', turn1Leaf);
    await store.selectBranch('alt');
    await session.syncExternalHistory();
    for await (const _ of session.run('turn 3 on alt')) {
      /* drain */
    }

    const anatomy = await session.inspectContextAnatomy();
    const mcpTool = anatomy.visibleTools.find((t) => t.name === 'mcp__demo__ping');
    expect(mcpTool?.source).toBe('mcp:demo');

    const activeRunIds = new Set(
      anatomy.records
        .filter((r) => r.type === 'run_started')
        .map((r) => String(r.payload.runId ?? '')),
    );
    expect(activeRunIds.size).toBe(2);
    const primaryUsages = anatomy.records.filter(
      (r) => r.type === 'usage' && r.payload.role === 'primary',
    );
    expect(primaryUsages).toHaveLength(2);
    for (const u of primaryUsages) {
      const prefix = String(u.payload.attemptId).split(':')[0]!;
      expect(activeRunIds.has(prefix)).toBe(true);
    }

    await session.destroy();
  });
});
