import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOMATION_DENIED_TOOLS,
  CronHostRuntime,
  CronService,
  computeNextRunAt,
  parseCronExpression,
  shouldAutoRemoveAutomationWorktree,
} from '../src/host/cron/index.js';
import {
  evaluateCiWatchChecks,
  isAllowedCiEnvName,
  parseCiWatchTarget,
} from '../src/host/watch/ci-status.js';
import { WorktreeService } from '../src/host/worktree/service.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M3 CronService & CI Watch', () => {
  it('fails a worktree task before it can create a session if isolation could not be set up', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-isolation-'));
    tempDirs.push(home);
    const worktrees = new WorktreeService({ homeDir: home });
    vi.spyOn(worktrees, 'create').mockRejectedValueOnce(new Error('worktree unavailable'));
    const sessionFactory = vi.fn(async () => ({
      conversationId: 'unexpected-session',
      configure: async () => {},
      run: async () => {},
      dispose: async () => {},
    }));
    const { service } = new CronHostRuntime({ homeDirectory: home, worktrees, sessionFactory });
    const task = service.createTask({
      name: 'isolated task',
      workspaceRoot: home,
      prompt: 'check repo',
      schedule: { kind: 'manual' },
    });

    expect((await service.runNow(task.id)).run?.status).toBe('failed');
    expect(sessionFactory).not.toHaveBeenCalled();
  });

  it('uses the created worktree binding and its repository root for a task from a subdirectory', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-binding-'));
    tempDirs.push(home);
    const workspaceRoot = fs.mkdtempSync(path.join(home, 'packages-'));
    const executionCwd = fs.mkdtempSync(path.join(home, 'worktree-'));
    const worktrees = new WorktreeService({ homeDir: home });
    const binding = {
      id: 'abcd',
      projectRoot: home,
      worktreePath: executionCwd,
      branch: 'kpbl/cron-abcd',
      baseRef: 'main',
      baseCommit: 'abc',
      createdAt: 1,
    };
    vi.spyOn(worktrees, 'create').mockResolvedValueOnce({
      binding,
      executionCwd,
      copiedIncludeFiles: [],
      record: { ...binding, bucket: binding.id, updatedAt: binding.createdAt },
    });
    const sessionFactory = vi.fn(async () => ({
      conversationId: 'worktree-session',
      configure: async () => {},
      run: async () => {},
      dispose: async () => {},
    }));
    const { service } = new CronHostRuntime({ homeDirectory: home, worktrees, sessionFactory });
    const task = service.createTask({
      name: 'isolated task',
      workspaceRoot,
      prompt: 'check repo',
      schedule: { kind: 'manual' },
    });

    expect((await service.runNow(task.id)).run?.status).toBe('completed');
    expect(sessionFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        worktree: binding,
        projectRoot: binding.projectRoot,
        workspaceRoot: executionCwd,
      }),
    );
  });

  it('records a failed run when no executor is configured', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-no-executor-'));
    tempDirs.push(dir);
    const service = new CronService({ cronDir: dir });
    const task = service.createTask({
      name: 'manual task',
      workspaceRoot: dir,
      prompt: 'check repo',
      schedule: { kind: 'manual' },
    });

    expect((await service.runNow(task.id)).run?.status).toBe('failed');
    expect(service.listRuns(task.id)[0]?.status).toBe('failed');
  });

  it('enforces Run Now single-flight duplicate detection without mutating nextRunAt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-'));
    tempDirs.push(dir);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observedDenied: string[][] = [];

    const service = new CronService({
      cronDir: dir,
      executor: async ({ deniedTools }) => {
        observedDenied.push([...deniedTools]);
        await gate;
        return { sessionId: 'sess-auto-1', worktreeId: 'wt-1', worktreeCleaned: true };
      },
    });
    const task = service.createTask({
      name: 'Nightly audit',
      workspaceRoot: dir,
      prompt: 'check repo',
      schedule: { kind: 'daily', hour: 9, minute: 0 },
    });
    expect(task.mode).toBe('Approval');
    const originalNext = task.nextRunAt;

    const firstPromise = service.runNow(task.id);
    const dup = await service.runNow(task.id);
    expect(dup.status).toBe('duplicate');
    release();
    const first = await firstPromise;
    expect(first.status).toBe('started');
    expect(first.run?.status).toBe('completed');
    expect(observedDenied[0]).toEqual([...AUTOMATION_DENIED_TOOLS]);
    expect(AUTOMATION_DENIED_TOOLS).toContain('watch_start');
    expect(service.listTasks()[0]?.nextRunAt).toBe(originalNext);
  });

  it('recovers orphaned running claims on lock takeover and preserves worktrees with new commits', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-lock-'));
    tempDirs.push(dir);
    // 模拟崩溃进程遗留的锁与未终态运行记录
    fs.writeFileSync(
      path.join(dir, 'scheduler.lock'),
      JSON.stringify({ pid: 999999, hostId: 'dead-host', fencingToken: 3, heartbeatAt: 1 }),
    );
    fs.writeFileSync(
      path.join(dir, 'runs.jsonl'),
      `${JSON.stringify({
        runId: 'run_dead0001',
        taskId: 'auto_dead0001',
        trigger: 'schedule',
        status: 'running',
        startedAt: 1000,
        ownerHostId: 'dead-host',
        ownerPid: 999999,
        fencingToken: 3,
      })}\n`,
    );

    const service = new CronService({ cronDir: dir, hostId: 'new-host' });
    expect(service.tryAcquireSchedulerLock(Date.now())).toBe(true);
    const runs = service.listRuns('auto_dead0001');
    expect(runs[0]?.status).toBe('interrupted');
    service.stop();

    expect(
      shouldAutoRemoveAutomationWorktree({
        hasUncommittedChanges: false,
        headCommit: 'aaa',
        baseCommit: 'aaa',
      }),
    ).toBe(true);
    // 有新增 commit 的 Worktree 严禁自动摘除
    expect(
      shouldAutoRemoveAutomationWorktree({
        hasUncommittedChanges: false,
        headCommit: 'bbb',
        baseCommit: 'aaa',
      }),
    ).toBe(false);
  });

  it('parses cron expressions and evaluates GitHub ci_status checks safely (0 checks != complete)', () => {
    const parsed = parseCronExpression('15 9 * * 1-5');
    expect(parsed.minutes.has(15)).toBe(true);
    expect(parsed.hours.has(9)).toBe(true);
    expect(parsed.daysOfWeek.has(1)).toBe(true);
    const next = computeNextRunAt(
      { kind: 'hourly', minuteOffset: 30 },
      Date.UTC(2026, 0, 1, 10, 0),
    );
    expect(next).toBeGreaterThan(Date.UTC(2026, 0, 1, 10, 0));

    expect(parseCiWatchTarget('github:org/repo#42')).toEqual({
      kind: 'pr',
      owner: 'org',
      repo: 'repo',
      prNumber: 42,
    });
    expect(isAllowedCiEnvName('GITHUB_TOKEN')).toBe(true);
    expect(isAllowedCiEnvName('GITHUB_PAT_CI')).toBe(true);
    expect(isAllowedCiEnvName('AWS_SECRET_ACCESS_KEY')).toBe(false);

    // 0 个 check 不可误判完成
    expect(evaluateCiWatchChecks({ condition: 'checks_complete', checks: [] }).matched).toBe(false);
    expect(
      evaluateCiWatchChecks({
        condition: 'checks_failed',
        checks: [{ status: 'completed', conclusion: 'failure' }],
      }).matched,
    ).toBe(true);
    expect(
      evaluateCiWatchChecks({ condition: 'pr_merged', prMerged: true, checks: [] }).matched,
    ).toBe(true);
  });

  it('applies standard cron DOM/DOW OR semantics when both fields are restricted', () => {
    // 2026-01-01 为周四；「0 0 15 * 1」应命中 1/5（周一）、1/12（周一）、1/15（日字段）。
    const from = new Date(2026, 0, 1, 0, 0).getTime();
    const first = computeNextRunAt({ kind: 'cron', expression: '0 0 15 * 1' }, from)!;
    expect(new Date(first).getDate()).toBe(5);
    const second = computeNextRunAt({ kind: 'cron', expression: '0 0 15 * 1' }, first)!;
    expect(new Date(second).getDate()).toBe(12);
    const third = computeNextRunAt({ kind: 'cron', expression: '0 0 15 * 1' }, second)!;
    expect(new Date(third).getDate()).toBe(15);
  });

  it('CronHostRuntime 默认执行器落盘独立会话并透传禁止自繁殖工具集', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-rt-'));
    const ws = path.join(home, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    tempDirs.push(home);

    const seenDenied: string[][] = [];
    const runtime = new CronHostRuntime({
      homeDirectory: home,
      onRunTurn: async ({ deniedTools }) => {
        seenDenied.push([...deniedTools]);
      },
    });
    const task = runtime.service.createTask({
      name: '默认执行器验证',
      workspaceRoot: ws,
      prompt: '检查健康态',
      schedule: { kind: 'cron', expression: '0 9 * * *' },
      isolation: 'none',
    });
    const res = await runtime.service.runNow(task.id);
    runtime.stop();
    expect(res.status).toBe('started');
    expect(res.run?.status).toBe('completed');
    expect(res.run?.sessionId).toBeTruthy();
    expect(seenDenied).toEqual([[...AUTOMATION_DENIED_TOOLS]]);
  });

  it('默认受管会话路径共享同一租约协调器且始终注入禁止工具集', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-rt-session-'));
    const ws = path.join(home, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    tempDirs.push(home);

    const seen: { denied: readonly string[]; lease: unknown }[] = [];
    const runtime = new CronHostRuntime({
      homeDirectory: home,
      sessionFactory: async (input) => {
        seen.push({ denied: input.forcedDenyTools, lease: input.leaseCoordinator });
        return {
          conversationId: `session-${seen.length}`,
          configure: async () => {},
          run: async () => {},
          dispose: async () => {},
        };
      },
    });
    const task = runtime.service.createTask({
      name: '默认受管会话',
      workspaceRoot: ws,
      prompt: '检查健康态',
      schedule: { kind: 'cron', expression: '0 9 * * *' },
      isolation: 'none',
    });
    const first = await runtime.service.runNow(task.id);
    const second = await runtime.service.runNow(task.id);
    runtime.stop();

    expect(first.run?.status).toBe('completed');
    expect(first.run?.sessionId).toBe('session-1');
    expect(second.run?.sessionId).toBe('session-2');
    expect(seen[0]?.denied).toEqual([...AUTOMATION_DENIED_TOOLS]);
    expect(seen[1]?.lease).toBe(seen[0]?.lease);
  });

  it('watch/list wire schema validates ci_status watch items', async () => {
    const { validateMethodResult } = await import('../src/protocol/results.js');
    const payload = {
      items: [
        {
          watchId: 'w-ci-1',
          kind: 'ci_status' as const,
          target: 'github:octocat/hello-world#42',
          state: 'armed' as const,
          armedAt: 1_700_000_000_000,
          deadlineAt: 1_700_003_600_000,
          closedAt: null,
          detail: null,
        },
      ],
    };
    expect(validateMethodResult('watch/list', { sessionId: 'sess-1' }, payload)).toEqual({
      ok: true,
      value: payload,
    });
  });
});
