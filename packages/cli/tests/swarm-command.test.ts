import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRuntime, WorkspaceLeaseCoordinator, builtinTools } from '@kiturone/kapibala';
import { sessionSwarm } from '@kiturone/kapibala-host/internal';
import { expect, it, vi } from 'vitest';
import { createDefaultCommandDispatcher } from '../src/commands/assemble.js';
import type { CommandContext } from '../src/commands/dispatcher.js';

it('共享命令分发器按分支确认蜂群预览，最终结果来自复核成员', async () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'kpbl-swarm-cli-'));
  const runtime = new AgentRuntime({
    runner: async (t) => ({
      summary: JSON.stringify(
        t.role === 'planner'
          ? { kind: 'approve', text: '验证结论' }
          : { kind: 'submit', text: '带引用的报告' },
      ),
    }),
  });
  const log = vi.fn();
  let current = 'main';
  const branch = () => current;
  const session = {
    conversationId: 'root',
    workspaceRoot: homeDir,
    executionCwd: homeDir,
    tools: { list: () => builtinTools },
    hooks: { on: vi.fn() },
    getMode: () => 'Approval',
    getPermissionRules: () => [],
    getLeaseCoordinator: () => new WorkspaceLeaseCoordinator(),
  };
  const ctx = {
    homeDir,
    session,
    runtime,
    controller: { isBusy: () => false, handle: { store: { getActiveBranchId: branch } } },
    output: { log },
  } as unknown as CommandContext;
  const dispatcher = createDefaultCommandDispatcher();
  const service = sessionSwarm({ ...ctx, branch });
  try {
    await dispatcher.dispatch('/swarm research --parallel 1 核查行为 | 读取源码 | 比对测试', ctx);
    const run = service.snapshot()!;
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining(`/swarm start ${run.id}`));
    expect(runtime.listTasks()).toHaveLength(0);
    current = 'other';
    await dispatcher.dispatch(`/swarm start ${run.id}`, ctx);
    expect(runtime.listTasks()).toHaveLength(0);
    current = 'main';
    const done = new Promise<void>((resolve) =>
      service.subscribe((r) => {
        if (r.state.status === 'ready_for_review' || r.state.status === 'needs_user') resolve();
      }),
    );
    await dispatcher.dispatch(`/swarm start ${run.id}`, ctx);
    await done;
    await dispatcher.dispatch('/swarm board', ctx);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('验证结论'));
    expect(runtime.listTasks()).toHaveLength(3);
  } finally {
    service.close();
    await runtime.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

it('正交 Plan Mode 拦截启动与派发，会话忙允许 /swarm stop，拼错子命令不触发自动规划', async () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'kpbl-swarm-cli-plan-'));
  const runtime = new AgentRuntime({ runner: async () => ({ summary: '{}' }) });
  const log = vi.fn();
  const error = vi.fn();
  let busy = false;
  let permMode: 'default' | 'plan' = 'plan';
  const branch = () => 'main';
  const session = {
    conversationId: 'root-plan',
    workspaceRoot: homeDir,
    executionCwd: homeDir,
    tools: { list: () => builtinTools },
    hooks: { on: vi.fn() },
    getMode: () => 'Approval',
    getPermissionMode: () => permMode,
    getPermissionRules: () => [],
    getLeaseCoordinator: () => new WorkspaceLeaseCoordinator(),
  };
  const ctx = {
    homeDir,
    session,
    runtime,
    controller: { isBusy: () => busy, handle: { store: { getActiveBranchId: branch } } },
    output: { log, error },
  } as unknown as CommandContext;
  const dispatcher = createDefaultCommandDispatcher();
  const service = sessionSwarm({ ...ctx, branch });
  try {
    await dispatcher.dispatch('/swarm research 核查', ctx);
    const run = service.snapshot()!;
    await dispatcher.dispatch(`/swarm start ${run.id}`, ctx);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('Plan'));
    expect(service.snapshot()?.startedAt).toBeUndefined();
    await dispatcher.dispatch('/swarm cancel', ctx);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('/swarm stop'));
    expect(service.snapshot()?.id).toBe(run.id);
    permMode = 'default';
    busy = true;
    await dispatcher.dispatch('/swarm stop', ctx);
    expect(service.snapshot()?.state.status).toBe('cancelled');
  } finally {
    service.close();
    await runtime.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});
