import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentSession,
  type LogEvent,
  type LogSink,
  type ModelProfile,
  type ModelProvider,
  type ModelRequest,
  SessionManager,
  StructuredLogger,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextInspector, inspectExternalSessionContext } from '../src/host/context/index.js';
import { HOST_SUBSYSTEM_LOG_MANIFEST } from '../src/host/observability.js';
import { VIEW_CONTEXT_CATEGORY_ORDER } from '../src/view-model/context.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(fs.realpathSync.native(dir));
  return fs.realpathSync.native(dir);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M2.3 Host ContextInspector & Fleet aggregation', () => {
  it('registers context subsystem in HOST_SUBSYSTEM_LOG_MANIFEST under core.context', () => {
    expect(HOST_SUBSYSTEM_LOG_MANIFEST.context).toMatchObject({
      kind: 'subsystem',
      domain: 'core.context',
    });
  });

  it('computes 8-category token breakdown, tool schema sources, Fleet parent+subagent ledger, trends, and DNA browser items', async () => {
    const workspace = makeTempDir('kpbl-ctx-ws-');
    const home = makeTempDir('kpbl-ctx-home-');
    fs.writeFileSync(
      path.join(workspace, 'AGENTS.md'),
      '# Workspace Rules\nAlways write Simplified Chinese JSDoc.\n',
      'utf-8',
    );

    const logEvents: LogEvent[] = [];
    const sink: LogSink = {
      async write(ev) {
        logEvents.push(ev);
      },
    };
    const noopSink: LogSink = { async write() {} };
    const logger = new StructuredLogger({ operationSink: sink, auditSink: noopSink });

    const profile: ModelProfile = {
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      provider: 'openai-compatible',
      baseURL: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'NONE',
      modelName: 'deepseek-flash',
      contextWindow: 100_000,
      supportsThinking: true,
      supportsVision: false,
      pricing: {
        currency: 'CNY',
        inputPerMillion: 1,
        cacheReadPerMillion: 0.1,
        outputPerMillion: 2,
      },
    };

    let callStep = 0;
    const provider: ModelProvider = {
      name: 'openai-compatible',
      binding: {
        protocol: 'openai-compatible',
        baseURL: profile.baseURL,
        modelName: profile.modelName,
      },
      credentialsReady: true,
      async *create(_req: ModelRequest) {
        callStep += 1;
        yield { type: 'thinking_delta', thinking: 'Inspecting project files carefully.' };
        await new Promise((r) => setTimeout(r, 8));
        if (callStep === 1) {
          yield { type: 'tool_call_start', id: 'call_read_1', name: 'read_file' };
          yield {
            type: 'tool_call_finish',
            id: 'call_read_1',
            name: 'read_file',
            input: { path: 'AGENTS.md' },
          };
          yield {
            type: 'message_stop',
            finishReason: 'tool_calls',
            usage: {
              promptTokens: 4_000,
              completionTokens: 200,
              totalTokens: 4_200,
              cachedPromptTokens: 3_000,
            },
          };
        } else {
          yield { type: 'text_delta', text: 'Reviewed AGENTS.md successfully.' };
          await new Promise((r) => setTimeout(r, 8));
          yield {
            type: 'message_stop',
            finishReason: 'stop',
            usage: {
              promptTokens: 4_500,
              completionTokens: 300,
              totalTokens: 4_800,
              cachedPromptTokens: 3_600,
            },
          };
        }
      },
      assembleToolResults: (results) =>
        results.map((r) => ({ role: 'tool' as const, content: [r], timestamp: Date.now() })),
    };

    const manager = new SessionManager({
      workspaceRoot: workspace,
      homeDirectory: home,
      projectRootMode: 'exact',
    });
    const handle = await manager.create();
    const session = new AgentSession({
      workspaceRoot: workspace,
      projectRoot: workspace,
      store: handle.store,
      conversationId: handle.conversationId,
      defaultProfile: profile,
      defaultProvider: provider,
      mode: 'Auto',
      eventLogger: logger,
    });

    session.tools.register({
      name: 'read_file',
      description: 'Read a file from the workspace safely.',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      metadata: { source: 'builtin', permissions: ['fs:read'] },
      async execute() {
        return '# Workspace Rules\nAlways write Simplified Chinese JSDoc.';
      },
    });
    session.tools.register({
      name: 'mcp__github__list_issues',
      description: 'List GitHub repository issues with rich filter parameters and pagination.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          state: { type: 'string' },
          labels: { type: 'array', items: { type: 'string' } },
        },
      },
      metadata: { source: 'mcp:github', permissions: ['net:outbound'] },
      async execute() {
        return '[]';
      },
    });

    for await (const _ of session.run('Read AGENTS.md and summarize')) {
      /* consume */
    }

    const inspector = new ContextInspector({
      eventLogger: logger,
    });

    const result = await inspector.inspectManagedSession({
      session,
      projectRoot: workspace,
      redact: (t) => t,
      subagentTasks: [
        {
          agentId: 'agent-ephemeral-1',
          description: 'Explore tests',
          role: 'explore',
          mode: 'ephemeral',
          status: 'completed',
          usage: { promptTokens: 10_000, completionTokens: 1_000, totalTokens: 11_000 },
          costsByCurrency: { CNY: 0.012 },
          costAvailable: true,
        },
        {
          agentId: 'agent-detached-1',
          sessionId: 'conv-child-detached',
          description: 'Audit security',
          role: 'advisor',
          mode: 'detached',
          status: 'completed',
          usage: { promptTokens: 5_000, completionTokens: 500, totalTokens: 5_500 },
          costsByCurrency: { USD: 0.025 },
          costAvailable: true,
        },
      ],
    });

    expect(result.isExternal).toBe(false);
    expect(result.sessionId).toBe(handle.conversationId);
    expect(result.modelId).toBe('deepseek-flash');
    expect(result.providerFamily).toBe('deepseek');
    expect(result.supportsVision).toBe(false);
    expect(result.contextWindowTokens).toBe(100_000);
    expect(result.turnCount).toBe(1);
    expect(result.stepCount).toBe(2);

    // 8 categories in exact order
    expect(result.categories.map((c) => c.key)).toEqual([...VIEW_CONTEXT_CATEGORY_ORDER]);
    const catByKey = Object.fromEntries(result.categories.map((c) => [c.key, c]));
    expect(catByKey.system!.tokens).toBeGreaterThan(0);
    expect(catByKey.tools!.tokens).toBeGreaterThan(0);
    expect(catByKey.injections!.tokens).toBeGreaterThan(0); // AGENTS.md L4
    expect(catByKey.user!.tokens).toBeGreaterThan(0);
    expect(catByKey.thinking!.tokens).toBeGreaterThan(0);
    expect(catByKey.assistant!.tokens).toBeGreaterThan(0);
    expect(catByKey.toolResults!.tokens).toBeGreaterThan(0);

    // Tool schemas include builtin and mcp:github, sorted descending by tokens by default
    expect(result.toolSchemas).toHaveLength(2);
    expect(result.toolSchemas[0]?.tokens).toBeGreaterThanOrEqual(result.toolSchemas[1]!.tokens);
    expect(result.toolSchemas.map((t) => t.source).sort()).toEqual(['builtin', 'mcp:github']);

    // Fleet aggregation: parent (9000 tok) + ephemeral (11000) + detached (5500) = 25500
    expect(result.fleet.currentAgent.tokens).toBe(9_000);
    expect(result.fleet.currentAgent.cachedRatio).toBeCloseTo(6_600 / 8_500, 4);
    expect(result.fleet.subagents).toHaveLength(2);
    expect(result.fleet.totalTokens).toBe(25_500);
    expect(result.fleet.totalCostFormatted).toContain('¥');
    expect(result.fleet.totalCostFormatted).toContain('$');

    // Trends & browser items
    expect(result.stepTrends).toHaveLength(2);
    expect(result.stepTrends[1]!.deltaTokens).toBe(500); // 4500 - 4000 prompt tokens
    expect(result.turnTrends).toHaveLength(1);
    expect(result.browserItems.length).toBeGreaterThanOrEqual(6);

    // Structured observability event emitted under core.context
    expect(
      logEvents.some((ev) => ev.domain === 'core.context' && ev.event === 'context.inspected'),
    ).toBe(true);

    await session.destroy();
    await handle.release();
  });

  it('produces graceful external session fallback without fabricating opaque system prompt or tool schemas', () => {
    const ext = inspectExternalSessionContext({
      sessionId: 'ext-claude-1',
      harnessName: 'Claude Code',
      modelLabel: 'claude-sonnet-4-6',
      messages: [
        {
          id: 'm1',
          role: 'user',
          state: 'completed',
          persisted: true,
          blocks: [{ id: 'b1', kind: 'text', text: 'Fix bug', state: 'completed', revision: 1 }],
        },
        {
          id: 'm2',
          role: 'assistant',
          state: 'completed',
          persisted: true,
          blocks: [{ id: 'b2', kind: 'text', text: 'Fixed!', state: 'completed', revision: 1 }],
          usage: { promptTokens: 3200, completionTokens: 400, totalTokens: 3600 },
        },
      ],
    });

    expect(ext.isExternal).toBe(true);
    expect(ext.externalNote).toContain('外部代理');
    expect(ext.toolSchemas).toEqual([]);
    expect(ext.turnCount).toBe(1);
    expect(ext.fleet.totalTokens).toBe(3600);
  });
});
