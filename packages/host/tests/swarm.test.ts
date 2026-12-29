import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentRuntime,
  type AgentSession,
  WorkspaceLeaseCoordinator,
  builtinTools,
  swarmPlan,
} from '@kiturone/kapibala';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { swarmRecordPath } from '../src/host/swarm/history.js';
import { bindSwarmRuntime, sessionSwarm } from '../src/host/swarm/runtime.js';
import { type SwarmRecord, SwarmService } from '../src/host/swarm/service.js';
import { FrozenSource } from '../src/host/swarm/source.js';

let homeDirectory: string;
beforeEach(() => {
  homeDirectory = mkdtempSync(join(tmpdir(), 'kpbl-swarm-'));
});
afterEach(() => {
  rmSync(homeDirectory, { recursive: true, force: true });
});

function next(service: SwarmService, condition: (run: SwarmRecord) => boolean) {
  return new Promise<SwarmRecord>((resolve) => {
    const off = service.subscribe((run) => {
      if (condition(run)) {
        off();
        resolve(run);
      }
    });
  });
}

describe('蜂群执行与持久化', () => {
  it('同一运行只采集一次，重启后拒绝源文件漂移，过滤隐藏、硬链接及敏感文件', async () => {
    const root = fs.realpathSync.native(homeDirectory);
    const dir = join(root, '.state');
    fs.mkdirSync(dir);
    fs.writeFileSync(join(root, 'notes.md'), 'first');
    fs.writeFileSync(join(root, '.env'), 'not for sharing');
    fs.writeFileSync(join(root, 'private.key'), 'secret');
    fs.linkSync(join(root, 'private.key'), join(root, 'linked.txt'));
    const id = 'ae421951-2972-4e6c-a758-c8ba72f962de';
    const first = new FrozenSource(root, dir);
    const [a, b] = await Promise.all([first.get(id), first.get(id)]);
    expect(a).toBe(b);
    expect(fs.readdirSync(a)).toEqual(['notes.md']);
    fs.writeFileSync(join(root, 'notes.md'), 'second');
    expect(fs.readFileSync(join(a, 'notes.md'), 'utf8')).toBe('first');
    await expect(new FrozenSource(root, dir).get(id)).rejects.toThrow('SWARM_SOURCE_CHANGED');
    first.release();
  });
  it('日志追加前退出时复原已提交的快照，不重复确认或派发', () => {
    const runner = vi.fn(async () => ({ kind: 'submit' as const, text: '回执' }));
    const options = { homeDirectory, projectKey: 'test', sessionId: 's', branchId: 'main', runner };
    const service = new SwarmService(options);
    const { id } = service.plan(swarmPlan('检查', 'review'));
    const log = join(swarmRecordPath(options), '..', 'events.jsonl');
    const before = fs.statSync(log).size;
    service.start(id);
    service.close();
    const contents = fs.readFileSync(log, 'utf8');
    const tail = contents.trimEnd().split('\n').at(-1)!;
    fs.truncateSync(log, fs.statSync(log).size - Buffer.byteLength(tail) - 1);
    expect(fs.statSync(log).size).toBeGreaterThan(before);
    const attempts = runner.mock.calls.length;
    const restarted = new SwarmService(options);
    expect(fs.readFileSync(log, 'utf8')).toBe(contents);
    expect(() => restarted.start(id)).toThrow('STALE_PLAN');
    expect(runner).toHaveBeenCalledTimes(attempts);
    restarted.close();
  });
  it('快照写入后日志断尾可补齐，重复打开不产生重复事件或重新派发', () => {
    const runner = vi.fn(async () => ({ kind: 'submit' as const, text: '敏感回执' }));
    const options = { homeDirectory, projectKey: 'p', sessionId: 's', branchId: 'main', runner };
    const log = join(swarmRecordPath(options), '..', 'events.jsonl');
    const service = new SwarmService(options);
    const first = service.plan(swarmPlan('私有目标', 'research'));
    const second = service.budget(first.id, 100);
    const contents = fs.readFileSync(log, 'utf8');
    expect(contents).not.toContain('私有目标');
    expect(
      contents
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).seq),
    ).toEqual([1, 2]);
    fs.truncateSync(log, fs.statSync(log).size - 11);
    for (let i = 0; i < 2; i++) {
      const reopened = new SwarmService(options);
      expect(reopened.snapshot()?.id).toBe(second.id);
      expect(fs.readFileSync(log, 'utf8')).toBe(contents);
      reopened.close();
    }
    expect(runner).not.toHaveBeenCalled();
    fs.appendFileSync(log, 'unexpected');
    expect(() => new SwarmService(options)).toThrow('SWARM_JOURNAL');
  });
  it('自动分工先运行一次只读规划，过期计划和伪造历史标识均不能替换当前运行', async () => {
    const runtime = new AgentRuntime({
      runner: async () => ({
        summary: JSON.stringify({
          parallel: 1,
          acceptance: '独立复核',
          workers: [{ name: 'reader', brief: '定位入口', dependsOn: [] }],
        }),
        usage: { totalTokens: 9, promptTokens: 7, completionTokens: 2 },
      }),
    });
    const session = {
      conversationId: 'root',
      workspaceRoot: homeDirectory,
      executionCwd: homeDirectory,
      tools: { list: () => builtinTools },
      hooks: { on: vi.fn() },
      getMode: () => 'Approval',
      getPermissionRules: () => [],
      getLeaseCoordinator: () => new WorkspaceLeaseCoordinator(),
    } as unknown as AgentSession;
    bindSwarmRuntime(session, runtime, () => 'branch');
    const service = sessionSwarm({ session, homeDir: homeDirectory });
    try {
      const draft = await service.auto('寻找调用入口', null);
      expect(draft.state.reason).toBe('AWAITING_APPROVAL');
      expect(draft.tokens).toBe(9);
      expect(runtime.listTasks().map((t) => t.allowedTools)).toEqual([
        ['read_file', 'glob', 'grep'],
      ]);
      expect(draft.state.tasks.map((t) => t.member)).toEqual(['reader', 'verifier']);
      const newer = service.plan(swarmPlan('新计划', 'review'));
      await expect(service.auto('过期', draft.id)).rejects.toThrow('STALE_PLAN');
      expect(service.history.list().map((v) => v.id)).toEqual([draft.id]);
      expect(service.history.read(draft.id)?.state.plan.goal).toBe('寻找调用入口');
      expect(() => service.history.read('../current')).toThrow();
      expect(service.snapshot()?.id).toBe(newer.id);
      const adjusted = service.revise(newer.id, 'worker-1', '只读检查空页');
      expect(adjusted.state.tasks[0]?.brief).toBe('只读检查空页');
      expect(() => service.revise(newer.id, 'worker-1', '覆盖')).toThrow('STALE_PLAN');
      expect(() => service.revise(adjusted.id, 'unknown', '覆盖')).toThrow();
      for (let i = 0; i < 21; i++) service.plan(swarmPlan(`第${i}项`, 'research'));
      const page = service.history.list();
      const more = service.history.list(20);
      expect(page).toHaveLength(20);
      expect(more).toHaveLength(3);
      expect(new Set([...page, ...more].map((v) => v.id)).size).toBe(23);
      expect(service.history.list(40)).toEqual([]);
    } finally {
      service.close();
      await runtime.close();
    }
  });

  it('真实 Runtime 仅派发只读工具，先提交两份再独立验证，保留可审计的回执', async () => {
    const members: string[] = [];
    const file = join(homeDirectory, 'source.ts');
    fs.writeFileSync(file, 'before');
    fs.writeFileSync(join(homeDirectory, '.env'), 'private');
    const roots = new Set<string>();
    const content: string[] = [];
    const runtime = new AgentRuntime({
      runner: async (task) => {
        members.push(task.role);
        roots.add(task.workspaceRoot);
        content.push(fs.readFileSync(join(task.workspaceRoot, 'source.ts'), 'utf8'));
        fs.writeFileSync(file, 'after');
        return {
          summary: JSON.stringify({
            kind: task.role === 'planner' ? 'approve' : 'submit',
            text: '来源与结论',
          }),
          usage: { totalTokens: 12, promptTokens: 10, completionTokens: 2 },
        };
      },
    });
    const session = {
      conversationId: 'root',
      workspaceRoot: homeDirectory,
      executionCwd: homeDirectory,
      tools: { list: () => builtinTools },
      hooks: { on: vi.fn() },
      getMode: () => 'Approval',
      getPermissionRules: () => [],
      getLeaseCoordinator: () => new WorkspaceLeaseCoordinator(),
    } as unknown as AgentSession;
    bindSwarmRuntime(session, runtime, () => 'branch');
    const service = sessionSwarm({ session, homeDir: homeDirectory });
    try {
      const draft = service.plan({ ...swarmPlan('查证', 'review'), parallel: 1 });
      expect(members).toEqual([]);
      const done = next(
        service,
        (r) => r.state.status === 'ready_for_review' || r.state.status === 'needs_user',
      );
      service.start(draft.id);
      const result = await done;
      expect(result.state.status, JSON.stringify(result.state.posts)).toBe('ready_for_review');
      expect(members).toEqual(['explore', 'explore', 'planner']);
      expect(result.tokens).toBe(36);
      expect(content).toEqual(['before', 'before', 'before']);
      expect(roots.size).toBe(1);
      expect(roots.has(homeDirectory)).toBe(false);
      expect(fs.existsSync(join([...roots][0]!, '.env'))).toBe(false);
      expect(runtime.listTasks().map((t) => t.allowedTools)).toEqual(
        Array(3).fill(['read_file', 'glob', 'grep']),
      );
      expect(service.snapshot()).toEqual(result);
    } finally {
      service.close();
      await runtime.close();
    }
  });

  it('旧预览、未授权启动、重复启动和取消后的迟到消息不会重复派发', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = vi.fn(async () => {
      await waiting;
      return { kind: 'submit' as const, text: '迟到' };
    });
    const options = {
      homeDirectory,
      sessionId: 'session',
      branchId: 'main',
      projectKey: 'project',
      runner,
    };
    const service = new SwarmService(options);
    const other = new SwarmService(options);
    const plan = { ...swarmPlan('读取', 'research'), parallel: 1 };
    const old = service.plan(plan);
    const current = other.plan(plan);
    expect(() => service.start(old.id)).toThrow('STALE_PLAN');
    expect(() => service.control(current.id, 'resume')).toThrow();
    service.start(current.id);
    expect(() => other.start(current.id)).toThrow('STALE_PLAN');
    expect(() => other.control(current.id, 'stop')).toThrow('SWARM_OTHER_OWNER');
    service.control(current.id, 'stop');
    release();
    await Promise.all(runner.mock.results.map((v) => v.value));
    expect(other.snapshot()?.state.status).toBe('cancelled');
    expect(runner).toHaveBeenCalledTimes(1);
    expect(other.snapshot()?.state.posts).toHaveLength(3);
    service.close();
  });

  it('全员互等只提醒一次，不轮询模型，人工补充后再继续', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const runner = vi.fn(async (_run: SwarmRecord, claim: { member: string }) => ({
      kind: 'ask' as const,
      to: claim.member === 'worker-1' ? 'worker-2' : 'worker-1',
      text: '请提供证据',
    }));
    const service = new SwarmService({
      homeDirectory,
      sessionId: 'session',
      branchId: 'main',
      projectKey: 'project',
      runner,
    });
    try {
      const plan = service.plan({ ...swarmPlan('调查', 'research'), parallel: 1 });
      service.start(plan.id);
      await vi.advanceTimersByTimeAsync(120001);
      expect(service.snapshot()?.state.reason).toBe('STALLED');
      expect(service.snapshot()?.state.posts.filter((p) => p.from === 'monitor')).toHaveLength(1);
      service.post(plan.id, 'worker-1', '按现有证据交付');
      expect(runner).toHaveBeenCalledTimes(2);
      service.control(plan.id, 'resume');
      expect(runner).toHaveBeenCalledTimes(3);
      service.control(plan.id, 'stop');
    } finally {
      service.close();
      vi.useRealTimers();
    }
  });

  it('暂停期间允许补充消息，未确认的中断只在手工重试后派发', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = vi.fn(async () => {
      await waiting;
      return { kind: 'submit' as const, text: '内容' };
    });
    const options = {
      homeDirectory,
      sessionId: 'session',
      branchId: 'main',
      projectKey: 'project',
      runner,
    };
    const service = new SwarmService(options);
    const { id } = service.plan({ ...swarmPlan('查证', 'research'), parallel: 1 });
    service.start(id);
    service.control(id, 'pause');
    service.post(id, 'worker-1', '补充要求');
    expect(runner).toHaveBeenCalledTimes(1);
    service.close();
    const restarted = new SwarmService(options);
    expect(restarted.snapshot()?.state.reason).toBe('INTERRUPTED');
    expect(() => restarted.control(id, 'resume')).toThrow();
    restarted.control(id, 'retry', 'worker-1');
    expect(runner).toHaveBeenCalledTimes(2);
    restarted.control(id, 'stop');
    release();
    restarted.close();
  });
});
