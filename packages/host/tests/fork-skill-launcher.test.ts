import type { ToolContext, WorkspaceLeaseCoordinator } from '@kiturone/kapibala';
import { describe, expect, it, vi } from 'vitest';
import { createForkSkillLauncher } from '../src/host/fork-skill-launcher.js';

/** 只实现派发三方法的假运行时；记录调用参数即可验证事务时序。 */
function fakeRuntime() {
  return {
    prepareSpawn: vi.fn(async (_context: unknown, _input: unknown, _snapshot?: unknown) => ({
      agentId: 'agent-1',
    })),
    activateSpawn: vi.fn(async () => undefined),
    rollbackPreparedSpawn: vi.fn(async () => undefined),
  };
}

function launcherWith(runtime: ReturnType<typeof fakeRuntime>) {
  return createForkSkillLauncher({
    runtime: runtime as never,
    leaseCoordinator: {} as WorkspaceLeaseCoordinator,
    sessionId: 'session-1',
    workspaceRoot: '/workspace',
    executionCwd: '/workspace',
  });
}

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return { rootDir: '/workspace', ...overrides } as ToolContext;
}

describe('fork skill launcher', () => {
  it('maps the tool context, defaults the dispatch identity and activates immediately without callbacks', async () => {
    const runtime = fakeRuntime();
    const snapshot = { messages: [] } as never;
    const result = await launcherWith(runtime)(
      { skillName: 'review', body: 'body', prompt: 'continue' },
      context({
        rootTaskId: 'root-1',
        forkSnapshot: () => snapshot,
        parentPolicy: { availableTools: [{ name: 'read_file' }, 'write_file'] } as never,
      }),
    );

    expect(result).toEqual({ agentId: 'agent-1' });
    expect(runtime.prepareSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        rootTaskId: 'root-1',
        branchId: 'main',
        runId: 'run-default',
        toolCallId: 'call-default',
        depth: 0,
        workspaceRoot: '/workspace',
        executionCwd: '/workspace',
        forkSnapshot: snapshot,
      }),
      expect.objectContaining({
        description: 'Skill fork: review',
        prompt: expect.stringContaining('<skill name="review">\nbody\n</skill>'),
        role: 'custom',
        allowedTools: ['read_file', 'write_file'],
        forkContext: true,
        mode: 'ephemeral',
      }),
      snapshot,
    );
    expect(runtime.activateSpawn).toHaveBeenCalledWith('agent-1');
    expect(runtime.rollbackPreparedSpawn).not.toHaveBeenCalled();
  });

  it('tightens the parent tool allowlist with the skill allowed-tools', async () => {
    const runtime = fakeRuntime();
    await launcherWith(runtime)(
      { skillName: 'review', body: 'body', prompt: 'continue', allowedTools: ['read_file'] },
      context({
        forkSnapshot: () => ({ messages: [] }) as never,
        parentPolicy: { availableTools: [{ name: 'read_file' }, 'write_file'] } as never,
      }),
    );
    const input = runtime.prepareSpawn.mock.calls[0]![1] as Record<string, unknown>;
    expect(input.allowedTools).toEqual(['read_file']);
    expect(input.forkContext).toBe(true);
  });

  it('falls back to a normal custom spawn without a parent snapshot, still carrying the body', async () => {
    const runtime = fakeRuntime();
    await launcherWith(runtime)(
      { skillName: 'review', body: 'body', prompt: 'continue' },
      context({ parentPolicy: { availableTools: ['read_file'] } as never }),
    );
    const input = runtime.prepareSpawn.mock.calls[0]![1] as Record<string, unknown>;
    expect(input).toMatchObject({ role: 'custom', allowedTools: ['read_file'] });
    expect(input).not.toHaveProperty('forkContext');
    expect(String(input.prompt)).toContain('body');
  });

  it('defers activation to the commit callback and rolls back only through the rollback callback', async () => {
    const runtime = fakeRuntime();
    const committed: Array<() => void | Promise<void>> = [];
    const rolledBack: Array<() => void | Promise<void>> = [];
    await launcherWith(runtime)(
      { skillName: 'review', body: 'body', prompt: 'continue' },
      context({
        branchId: 'feature',
        runId: 'run-9',
        toolCallId: 'call-9',
        depth: 2,
        agentId: 'parent',
        onCommitted: (action) => committed.push(action),
        onRollback: (action) => rolledBack.push(action),
      }),
    );

    expect(runtime.activateSpawn).not.toHaveBeenCalled();
    expect(committed).toHaveLength(1);
    expect(rolledBack).toHaveLength(1);
    await committed[0]!();
    expect(runtime.activateSpawn).toHaveBeenCalledWith('agent-1');
    await rolledBack[0]!();
    expect(runtime.rollbackPreparedSpawn).toHaveBeenCalledWith('agent-1');
  });

  it('uses the declared agent instead of inheriting the parent tool allowlist', async () => {
    const runtime = fakeRuntime();
    await launcherWith(runtime)(
      { skillName: 'review', body: 'body', prompt: 'continue', agent: 'reviewer' },
      context(),
    );
    const input = runtime.prepareSpawn.mock.calls[0]![1] as Record<string, unknown>;
    expect(input).toMatchObject({ agent: 'reviewer', mode: 'ephemeral' });
    expect(input).not.toHaveProperty('role');
    expect(input).not.toHaveProperty('allowedTools');
  });
});
