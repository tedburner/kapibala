import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceLeaseCoordinator } from '../src/capabilities/security/lease.js';
import { type ForkContextSnapshot, defineTool } from '../src/capabilities/tools/index.js';
import { AgentSession } from '../src/context/session/index.js';
import { AgentRuntime, type SpawnContext } from '../src/runtime/agent/index.js';
import { ScriptedProvider } from './helpers/mock.js';

describe('Fork spawn contract', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-agent-fork-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const context = (): SpawnContext => ({
    leaseCoordinator: new WorkspaceLeaseCoordinator(),
    sessionId: 'session-root',
    branchId: 'main',
    runId: 'run-1',
    toolCallId: 'call-spawn-1',
    depth: 0,
    workspaceRoot: directory,
    executionCwd: directory,
    parentPolicy: {
      mode: 'Approval',
      rules: [],
      currentDepth: 0,
      maxDepth: 3,
      workspaceRoot: directory,
      executionCwd: directory,
      availableTools: [{ name: 'read_file' }, { name: 'write_file' }],
    },
  });

  const snapshot = (): ForkContextSnapshot => ({
    systemPrompt: 'parent system prompt',
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    ],
    messages: [],
    modelId: 'model-primary',
  });

  it('accepts forkContext and inherits parent tool declarations without model override', async () => {
    const runtime = new AgentRuntime();
    try {
      const receipt = await runtime.prepareSpawn(
        context(),
        { description: 'Fork task', prompt: 'Continue in background', forkContext: true },
        snapshot(),
      );
      const task = runtime.getTask(receipt.agentId)!;
      expect(task.forkContext).toBe(true);
      expect(task.modelOverride).toBeUndefined();
      expect(task.allowedTools).toEqual(['read_file', 'write_file']);
      expect(task.forkSnapshot?.systemPrompt).toBe('parent system prompt');
      expect(task.omitProjectInstructions).toBe(false);
      await runtime.rollbackPreparedSpawn(receipt.agentId);
    } finally {
      await runtime.close();
    }
  });

  it('sends one canonical placeholder result per parent tool call to the child model', async () => {
    const defaultProfile = {
      id: 'fork-fixture',
      name: 'Fork fixture',
      provider: 'openai-compatible' as const,
      modelName: 'fixture',
      baseURL: 'https://fixture.invalid',
      apiKeyEnv: 'UNUSED_FIXTURE_KEY',
      contextWindow: '32K' as const,
    };
    const parentProvider = new ScriptedProvider([
      [
        { type: 'tool_call_finish', id: 'parent-call', name: 'capture_fork', input: {} },
        { type: 'message_stop' },
      ],
      [{ type: 'text_delta', text: 'parent done' }, { type: 'message_stop' }],
    ]);
    const parent = new AgentSession({
      workspaceRoot: directory,
      mode: 'Auto',
      defaultProfile,
      defaultProvider: parentProvider,
    });
    let snapshot: ForkContextSnapshot | undefined;
    parent.tools.register(
      defineTool({
        name: 'capture_fork',
        description: 'Capture the request prefix during the parent tool call.',
        parameters: { type: 'object', properties: {} },
        metadata: { source: 'test', permissions: ['fs:read'] },
        async execute(_input, context) {
          snapshot = context.forkSnapshot?.();
          return 'parent tool result';
        },
      }),
    );
    try {
      for await (const _event of parent.run('parent prompt')) {
        /* 完成一次真实的模型循环与工具事务，快照从历史中捕获。 */
      }
    } finally {
      await parent.destroy();
    }
    expect(snapshot).toBeDefined();
    expect(snapshot?.messages.some((message) => message.role === 'assistant')).toBe(true);
    expect(JSON.stringify(snapshot?.messages)).toContain('[Current environment data:');

    const childProvider = new ScriptedProvider([
      [{ type: 'text_delta', text: 'child done' }, { type: 'message_stop' }],
    ]);
    const child = new AgentSession({
      workspaceRoot: directory,
      defaultProfile,
      defaultProvider: childProvider,
      fixedPrompt: snapshot,
    });
    try {
      for await (const _event of child.run('child prompt')) {
        /* 请求历史经过 AgentSession 与 AgentLoop 的真实归一化。 */
      }
      expect(
        childProvider.requests[0]?.flatMap((message) =>
          message.content
            .filter((block) => block.type === 'tool_result')
            .map((block) => ({ role: message.role, content: block.content })),
        ),
      ).toEqual([{ role: 'tool', content: 'Fork started — processing in background' }]);
    } finally {
      await child.destroy();
    }
  });

  it('rejects forkContext combined with agent/model/omit overrides and nested fork marker', async () => {
    const runtime = new AgentRuntime();
    try {
      await expect(
        runtime.prepareSpawn(
          context(),
          {
            description: 'Fork task',
            prompt: 'Continue',
            forkContext: true,
            modelOverride: 'profile-x',
          },
          snapshot(),
        ),
      ).rejects.toMatchObject({ code: 'FORK_OPTION_CONFLICT' });
      await expect(
        runtime.prepareSpawn(
          context(),
          {
            description: 'Fork task',
            prompt: 'Continue',
            forkContext: true,
            omitProjectInstructions: true,
          },
          snapshot(),
        ),
      ).rejects.toMatchObject({ code: 'FORK_OPTION_CONFLICT' });
      await expect(
        runtime.prepareSpawn(
          context(),
          {
            description: 'Nested fork',
            prompt: 'Continue <kpbl-fork-guard> nested',
            forkContext: true,
          },
          snapshot(),
        ),
      ).rejects.toMatchObject({ code: 'FORK_NESTED' });
      await expect(
        runtime.prepareSpawn(context(), {
          description: 'Fork task',
          prompt: 'Continue',
          forkContext: true,
        }),
      ).rejects.toMatchObject({ code: 'FORK_CONTEXT_UNAVAILABLE' });
    } finally {
      await runtime.close();
    }
  });

  it('rejects any further spawn from a fork task at execution time', async () => {
    const runtime = new AgentRuntime();
    try {
      const parent = await runtime.prepareSpawn(
        context(),
        { description: 'Fork task', prompt: 'Continue in background', forkContext: true },
        snapshot(),
      );
      await expect(
        runtime.prepareSpawn(
          { ...context(), agentId: parent.agentId, depth: 1 },
          { description: 'Nested spawn', prompt: 'Continue' },
          snapshot(),
        ),
      ).rejects.toMatchObject({ code: 'FORK_NESTED' });
      await runtime.rollbackPreparedSpawn(parent.agentId);
    } finally {
      await runtime.close();
    }
  });
});
