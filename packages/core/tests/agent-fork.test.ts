import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceLeaseCoordinator } from '../src/capabilities/security/lease.js';
import type { ForkContextSnapshot } from '../src/capabilities/tools/index.js';
import { AgentRuntime, type SpawnContext } from '../src/runtime/agent/index.js';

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
