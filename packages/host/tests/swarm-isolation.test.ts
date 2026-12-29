import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentRuntime,
  type AgentSession,
  PathSandbox,
  WorkspaceLeaseCoordinator,
  builtinTools,
  swarmPlan,
} from '@kiturone/kapibala';
import { afterEach, expect, it, vi } from 'vitest';
import { BoardScheduler, BoardsStore } from '../src/host/boards/index.js';
import { bindSwarmProject, sessionSwarm } from '../src/host/swarm/runtime.js';
import * as git from '../src/host/worktree/git-exec.js';
import { ExecutionRootCoordinator, WorktreeService } from '../src/host/worktree/index.js';

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of dispose.splice(0)) await fn();
});

function fixture(rework = false, repair = false, pagination = false) {
  const content = (file: string, revised: boolean) =>
    pagination
      ? file === 'b.ts'
        ? 'module.exports = (rows, next) => ({ rows, next });\n'
        : revised
          ? 'module.exports = page => page.rows.length > 0 && !!page.next;\n'
          : 'module.exports = page => !!page.next;\n'
      : revised && file === 'a.ts'
        ? 'revised\n'
        : `${file}\n`;
  let rejected = false;
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'k-s-')));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  if (!pagination) fs.mkdirSync(path.join(repo, '.git'));
  for (const file of ['a.ts', 'b.ts']) fs.writeFileSync(path.join(repo, file), 'old\n');
  if (pagination) {
    for (const [name, rows, next, expected] of [
      ['empty', '[]', 'cursor', false],
      ['last', '[1]', '', false],
      ['more', '[1]', 'cursor', true],
    ] as const) {
      fs.writeFileSync(
        path.join(repo, `${name}.test.cjs`),
        `const test=require('node:test');
const assert=require('node:assert/strict');
const loadMore=require('./a.ts');
const page=require('./b.ts');
test('${name}',()=>assert.equal(loadMore(page(${rows},'${next}')),${expected}));`,
      );
    }
  }
  const baseCommit = 'b'.repeat(40);
  if (!pagination)
    vi.spyOn(git, 'runWorktreeGit').mockImplementation(async ({ args, cwd }) => {
      const value = args.includes('symbolic-ref')
        ? path.basename(cwd!)
        : args.includes('rev-parse')
          ? args.includes('--show-toplevel')
            ? cwd!
            : baseCommit
          : args.includes('ls-files')
            ? 'a.ts\0b.ts\0'
            : args.includes('status') &&
                fs.readFileSync(path.join(repo, 'a.ts'), 'utf8') !== 'old\n'
              ? ' M a.ts'
              : '';
      return { stdout: Buffer.from(value), exitCode: 0, stderr: '', stdoutTruncated: false };
    });
  const records = new Map<
    string,
    { id: string; projectRoot: string; worktreePath: string; baseCommit: string; branch: string }
  >();
  const worktrees = pagination
    ? new WorktreeService({ homeDir: home, coordinator: new ExecutionRootCoordinator() })
    : ({
        coordinator: new ExecutionRootCoordinator(),
        list: () => [...records.values()],
        verifyLink: (_root: string, p: string) =>
          [...records.values()].some((v) => v.worktreePath === p),
        get: (id: string) => records.get(id),
        create: async () => {
          const id = `id${records.size}`;
          const worktreePath = path.join(home, id);
          fs.cpSync(repo, worktreePath, { recursive: true });
          const binding = { id, projectRoot: repo, worktreePath, baseCommit, branch: id };
          records.set(id, binding);
          return { binding, copiedIncludeFiles: [] };
        },
        diff: async (id: string) => {
          const tree = records.get(id)!;
          const files = fs
            .readdirSync(tree.worktreePath)
            .filter((f) => f !== '.git')
            .flatMap((file) => {
              const text = fs.readFileSync(path.join(tree.worktreePath, file), 'utf8');
              return text === 'old\n'
                ? []
                : [
                    {
                      path: file,
                      status: 'modified',
                      patch: `diff --git a/${file} b/${file}\n-old\n+${text}`,
                    },
                  ];
            });
          return { ...tree, headCommit: baseCommit, files };
        },
      } as unknown as WorktreeService);
  const roots: string[] = [];
  let mode = 'Approval';
  const runtime = new AgentRuntime({
    runner: async (task, _signal, context) => {
      const root = task.workspaceRoot;
      expect(root).not.toBe(repo);
      roots.push(root);
      if (task.role === 'planner') {
        expect(task.allowedTools).not.toContain('edit_file');
        for (const file of ['a.ts', 'b.ts'])
          expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(content(file, rejected));
        if ((rework || (repair && task.prompt.includes('SWARM_TEST_FAILURE'))) && !rejected) {
          rejected = true;
          return {
            summary: JSON.stringify({ kind: 'reject', to: 'worker-1', text: '补充空值处理' }),
          };
        }
        expect(task.prompt).toContain('diff --git');
        return { summary: JSON.stringify({ kind: 'approve', text: '已检查两份变更' }) };
      }
      const file = task.description.includes('worker-1') ? 'a.ts' : 'b.ts';
      expect(task.role).toBe('implement');
      expect(task.allowedTools).toEqual(['read_file', 'glob', 'grep', 'edit_file']);
      expect(() => context.guardTool!('edit_file', { path: 'other.ts' })).toThrow();
      expect(() => context.guardTool!('edit_file', { path: '../a.ts' })).toThrow();
      expect(() => context.guardTool!('run_command', {})).toThrow();
      mode = 'Plan';
      expect(() => context.guardTool!('edit_file', { path: file })).toThrow();
      mode = 'Approval';
      context.guardTool!('edit_file', { path: file });
      if (rejected) {
        expect(file).toBe('a.ts');
        expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(content(file, false));
      }
      fs.writeFileSync(path.join(root, file), content(file, rejected));
      return { summary: JSON.stringify({ kind: 'submit', text: '已修改' }) };
    },
  });
  const verify = vi.fn(async (_root: string, _command: string) => ({
    exitCode: 0,
    output:
      'TAP version 13\nok 1 - test\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',
    outputTruncated: false,
  }));
  const session = {
    runVerification: verify,
    conversationId: 'test',
    workspaceRoot: repo,
    executionCwd: repo,
    sandbox: new PathSandbox({ workspaceRoot: repo }),
    tools: { list: () => builtinTools },
    getMode: () => mode,
    getPermissionRules: () => [],
    hooks: { on: vi.fn() },
    getLeaseCoordinator: () => new WorkspaceLeaseCoordinator(),
  } as unknown as AgentSession;
  const projectKey = 'test';
  bindSwarmProject(session, {
    homeDirectory: home,
    projectKey,
    trusted: true,
    boards: new BoardScheduler({ store: new BoardsStore({ homeDirectory: home, projectKey }) }),
    logger: { recordAudit: async () => {} } as never,
  });
  const createService = () => {
    const nextSession = {
      runVerification: verify,
      conversationId: 'test',
      workspaceRoot: repo,
      executionCwd: repo,
      sandbox: new PathSandbox({ workspaceRoot: repo }),
      tools: { list: () => builtinTools },
      getMode: () => mode,
      getPermissionRules: () => [],
      hooks: { on: vi.fn() },
      getLeaseCoordinator: () => new WorkspaceLeaseCoordinator(),
    } as unknown as AgentSession;
    bindSwarmProject(nextSession, {
      homeDirectory: home,
      projectKey,
      trusted: true,
      boards: new BoardScheduler({ store: new BoardsStore({ homeDirectory: home, projectKey }) }),
      logger: { recordAudit: async () => {} } as never,
    });
    const nextService = sessionSwarm({
      session: nextSession,
      runtime,
      branch: () => 'main',
      worktrees,
    });
    dispose.push(async () => nextService.close());
    return nextService;
  };
  const service = sessionSwarm({ session, runtime, branch: () => 'main', worktrees });
  dispose.push(async () => {
    service.close();
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  return { repo, worktrees, service, roots, home, verify, reopen: createService };
}

it.each([true, false])(
  '两名写者和验证者隔离，产物漂移使原验收失效，返工 %s',
  async (rework) => {
    const { repo, worktrees, service, roots } = fixture(rework);
    const plan = await service.planParallel(
      '拆分实现',
      [
        { path: 'a.ts', brief: '接口' },
        { path: 'b.ts', brief: '测试' },
      ],
      2,
    );
    expect(() => service.start(plan.id)).toThrow('SWARM_ISOLATION_REQUIRED');
    expect(worktrees.list(repo)).toHaveLength(0);
    const done = new Promise<void>((resolve) =>
      service.subscribe((run) => {
        if (['ready_for_review', 'needs_user'].includes(run.state.status)) resolve();
      }),
    );
    service.start(plan.id, true);
    await done;
    const run = service.snapshot()!;
    expect(run.state.status, JSON.stringify(run.state.posts)).toBe('ready_for_review');
    expect(new Set(roots).size).toBe(rework ? 5 : 3);
    const preview = await service.diff(plan.id);
    expect(preview.patch).toContain(rework ? '+revised' : '+a.ts');
    expect(preview.patch).toContain('+b.ts');
    expect(preview.parts.map((p) => p.path)).toEqual(['a.ts', 'b.ts']);
    expect(preview.parts.map((p) => p.patch).join('\n')).toBe(preview.patch);
    expect(preview.parts[0]).not.toHaveProperty('data');
    expect(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8')).toBe('old\n');
    fs.writeFileSync(path.join(roots.at(-1)!, 'a.ts'), 'other\n');
    await expect(service.diff(plan.id)).rejects.toThrow();
  },
  90000,
);

async function reviewed(repair = false, pagination = false) {
  const setup = fixture(false, repair, pagination);
  const { service } = setup;
  if (pagination) {
    // 只在测试创建的空仓库写入人工样本，固定换行符，隔离系统签名和钩子配置。
    const cwd = setup.repo;
    const execute = (...args: string[]) =>
      git.runWorktreeGit({
        cwd,
        args: ['-c', `core.hooksPath=${path.join(setup.home, 'empty-hooks')}`, ...args],
      });
    await execute('init', '-b', 'main');
    await execute('config', 'core.autocrlf', 'false');
    await execute('add', '--', 'a.ts', 'b.ts', 'empty.test.cjs', 'last.test.cjs', 'more.test.cjs');
    await execute(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--no-gpg-sign',
      '-m',
      'pagination fixture',
    );
  }
  const { id } = await service.planParallel(
    '组合变更',
    [
      { path: 'a.ts', brief: '实现' },
      { path: 'b.ts', brief: '测试' },
    ],
    2,
  );
  const done = new Promise<void>((resolve) =>
    service.subscribe((run) => {
      if (['ready_for_review', 'needs_user'].includes(run.state.status)) resolve();
    }),
  );
  service.start(id, true);
  await done;
  return { ...setup, id };
}

it('新建计划后按旧摘要撤销历史检查点，当前计划保持完整', async () => {
  const { service, id, repo } = await reviewed();
  const { artifact } = await service.diff(id);
  await service.apply(id, artifact.digest);
  const draft = service.plan(swarmPlan('另一项调研', 'research'));
  await expect(service.undo(id, '0'.repeat(64))).rejects.toThrow();
  await service.undo(id, artifact.digest);
  expect(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8')).toBe('old\n');
  expect(service.history.read(id)?.application?.status).toBe('reverted');
  expect(service.snapshot()).toEqual(draft);
  await expect(service.undo(id, artifact.digest)).rejects.toThrow();
});

it('应用需要本次预览与摘要，拒绝并发占用、重复写入和用户修改后的撤销', async () => {
  const { service, id, repo, worktrees } = await reviewed();
  const a = path.join(repo, 'a.ts');
  const b = path.join(repo, 'b.ts');
  const hash = service.snapshot()!.artifacts!.at(-1)!.digest;
  await expect(service.apply(id, hash)).rejects.toThrow('SWARM_PREVIEW_REQUIRED');
  await service.diff(id);
  await expect(service.apply(id, '0'.repeat(64))).rejects.toThrow();
  const fence = worktrees.coordinator.acquireRemovalFence(repo);
  await expect(service.apply(id, hash)).rejects.toThrow();
  fence.release();
  expect(fs.readFileSync(a, 'utf8')).toBe('old\n');
  await service.apply(id, hash);
  expect(fs.readFileSync(a, 'utf8')).toBe('a.ts\n');
  expect(fs.readFileSync(b, 'utf8')).toBe('b.ts\n');
  expect(service.snapshot()?.application?.status).toBe('applied');
  await expect(service.apply(id, hash)).rejects.toThrow();
  fs.writeFileSync(b, '用户新修改');
  await expect(service.undo(id, hash)).rejects.toThrow();
  expect(fs.readFileSync(a, 'utf8')).toBe('a.ts\n');
  expect(fs.readFileSync(b, 'utf8')).toBe('用户新修改');
  fs.writeFileSync(b, 'b.ts\n');
  await service.undo(id, hash);
  expect(fs.readFileSync(a, 'utf8')).toBe('old\n');
  expect(fs.readFileSync(b, 'utf8')).toBe('old\n');
  expect(service.snapshot()?.application?.status).toBe('reverted');
}, 30000);

it('应用前发现目标漂移则拒绝，第二个文件落盘失败时还原第一个文件', async () => {
  const { service, id, repo } = await reviewed();
  const a = path.join(repo, 'a.ts');
  const b = path.join(repo, 'b.ts');
  const {
    artifact: { digest },
  } = await service.diff(id);
  fs.writeFileSync(b, '用户修改');
  await expect(service.apply(id, digest)).rejects.toThrow();
  expect(fs.readFileSync(a, 'utf8')).toBe('old\n');
  expect(fs.readFileSync(b, 'utf8')).toBe('用户修改');
  fs.writeFileSync(b, 'old\n');
  await service.diff(id);
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === b) throw new Error('failure');
    return rename(from, to);
  });
  await expect(service.apply(id, digest)).rejects.toThrow('SWARM_APPLY_ROLLED_BACK');
  spy.mockRestore();
  expect(fs.readFileSync(a, 'utf8')).toBe('old\n');
  expect(fs.readFileSync(b, 'utf8')).toBe('old\n');
  // 首次应用干净回滚后不能砖化运行，应允许重新预览并成功应用
  expect(service.snapshot()?.application).toBeUndefined();
  const repreview = await service.diff(id);
  await service.apply(id, repreview.artifact.digest);
  expect(service.snapshot()?.application?.status).toBe('applied');
}, 30000);

it('回滚时保留第三方的新修改，核对后可以按检查点恢复', async () => {
  const { service, id, repo } = await reviewed();
  const a = path.join(repo, 'a.ts');
  const b = path.join(repo, 'b.ts');
  const {
    artifact: { digest },
  } = await service.diff(id);
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === b) {
      fs.writeFileSync(a, '第三方写入');
      throw new Error('failure');
    }
    return rename(from, to);
  });
  await expect(service.apply(id, digest)).rejects.toThrow('SWARM_RECOVERY_REQUIRED');
  spy.mockRestore();
  expect(fs.readFileSync(a, 'utf8')).toBe('第三方写入');
  expect(service.snapshot()?.application?.status).toBe('conflict');
  await expect(service.undo(id, digest)).rejects.toThrow();
  fs.writeFileSync(a, 'a.ts\n');
  await service.undo(id, digest);
  expect(fs.readFileSync(a, 'utf8')).toBe('old\n');
  expect(fs.readFileSync(b, 'utf8')).toBe('old\n');
  expect(service.snapshot()?.application?.status).toBe('reverted');
}, 30000);

it('分页交付通过真实 Node 测试定位空页故障，只返工界面作者，复测末页和继续加载后应用并撤销', async () => {
  const { service, id, repo, verify } = await reviewed(true, true);
  expect(service.snapshot()?.state.status, JSON.stringify(service.snapshot()?.state.posts)).toBe(
    'ready_for_review',
  );
  const { artifact } = await service.diff(id);
  const suite = ['empty.test.cjs', 'last.test.cjs', 'more.test.cjs'];
  verify.mockImplementation(async (root, command) => {
    const file = command.split(' ').at(-1)!;
    expect(suite.map((f) => `./${f}`)).toContain(file);
    expect(command).toBe(`node --test --test-reporter=tap ${file}`);
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (result.error || result.status === null) throw result.error ?? new Error('no exit');
    return { exitCode: result.status, output: result.stdout, outputTruncated: false };
  });
  const complete = new Promise<void>((resolve) => {
    const off = service.subscribe((run) => {
      if (
        run.state.status === 'needs_user' ||
        (run.check?.digest !== artifact.digest && run.check && run.check.status !== 'running')
      ) {
        off();
        resolve();
      }
    });
  });
  const first = await service.verify(id, artifact.digest, 'node', suite, 2);
  expect(first.status).toBe('failed');
  await complete;
  const final = service.snapshot()!;
  expect(final.check).toMatchObject({ status: 'passed', total: 3, passed: 3 });
  expect(final.state.tasks.map((t) => t.retries)).toEqual([1, 0, 0]);
  expect(verify).toHaveBeenCalledTimes(4);
  await expect(service.apply(id, artifact.digest)).rejects.toThrow();
  const {
    artifact: { digest },
  } = await service.diff(id);
  await service.apply(id, digest);
  expect(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8')).toContain('page.rows.length > 0');
  await service.undo(id, digest);
  for (const file of ['a.ts', 'b.ts'])
    expect(fs.readFileSync(path.join(repo, file), 'utf8')).toBe('old\n');
  expect(
    (await git.runWorktreeGit({ cwd: repo, args: ['status', '--porcelain'] })).stdout.length,
  ).toBe(0);
}, 180000);

it('明确授权后只针对真实失败启动独立复核、定向返工和同套复测', async () => {
  const { service, id, verify, repo } = await reviewed(true);
  const {
    artifact: { digest },
  } = await service.diff(id);
  verify.mockResolvedValueOnce({ exitCode: 1, output: 'private failure', outputTruncated: false });
  const complete = new Promise<NonNullable<ReturnType<typeof service.snapshot>>>((resolve) => {
    const off = service.subscribe((run) => {
      if (run.check?.status === 'passed' || run.state.status === 'needs_user') {
        off();
        resolve(run);
      }
    });
  });
  await service.verify(id, digest, 'node', ['a.ts', 'b.ts'], 2);
  const final = await complete;
  expect(final.check?.status).toBe('passed');
  expect(final.check?.digest).not.toBe(digest);
  expect(final.state.tasks.map((t) => t.retries)).toEqual([1, 0, 0]);
  expect(verify).toHaveBeenCalledTimes(3);
  expect(final.previewDigest).toBeUndefined();
  expect(JSON.stringify(final)).not.toContain('private failure');
  expect(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8')).toBe('old\n');
}, 15000);

it('组合测试逐文件审批，拒绝缺失文件、跳过失败项与缩小复测范围', async () => {
  const { service, id, verify } = await reviewed();
  const {
    artifact: { digest },
  } = await service.diff(id);
  const files = ['a.ts', 'b.ts'];
  await expect(service.verify(id, digest, 'node', ['a.ts', 'missing.ts'])).rejects.toThrow();
  await expect(service.verify(id, digest, 'node', ['a.ts', 'a.ts'])).rejects.toThrow();
  expect(verify).not.toHaveBeenCalled();
  verify
    .mockImplementationOnce(verify.getMockImplementation()!)
    .mockResolvedValueOnce({ exitCode: 1, output: 'private failure', outputTruncated: false });
  const result = await service.verify(id, digest, 'node', files);
  expect(result.status).toBe('failed');
  expect(result.cases?.map((c) => c.status)).toEqual(['passed', 'failed']);
  expect(JSON.stringify(service.snapshot())).not.toContain('private failure');
  await service.diff(id);
  await expect(service.verify(id, digest, 'node', 'a.ts')).rejects.toThrow('SWARM_CHECK_LOCKED');
  expect(await service.verify(id, digest, 'node', files)).toMatchObject({
    status: 'passed',
    total: 2,
    passed: 2,
  });
  expect(verify.mock.calls.map((c) => c[1].split('./')[1])).toEqual([...files, ...files]);
});

it('测试限定组合副本和当前摘要，失败阻止应用，重新通过后必须再预览', async () => {
  const { service, id, roots, verify } = await reviewed();
  const {
    artifact: { digest },
  } = await service.diff(id);
  await expect(service.verify(id, digest, 'node', 'a.ts;echo')).rejects.toThrow();
  await expect(service.verify(id, '0'.repeat(64), 'node', 'a.ts')).rejects.toThrow();
  expect(verify).not.toHaveBeenCalled();
  verify.mockResolvedValueOnce({ exitCode: 1, output: 'token=ab12secret', outputTruncated: false });
  const failed = await service.verify(id, digest, 'node', 'a.ts');
  expect(failed.status).toBe('failed');
  expect(verify.mock.calls[0]![0]).toBe(roots.at(-1));
  expect(JSON.stringify(service.snapshot())).not.toContain('ab12secret');
  await service.diff(id);
  await expect(service.apply(id, digest)).rejects.toThrow('SWARM_CHECK_REQUIRED');
  const passed = await service.verify(id, digest, 'node', 'a.ts');
  expect(passed.status).toBe('passed');
  await expect(service.apply(id, digest)).rejects.toThrow('SWARM_PREVIEW_REQUIRED');
  await service.diff(id);
  await service.apply(id, digest);
  expect(service.snapshot()?.application?.status).toBe('applied');
});
it('执行过程中修改组合内容使测试回执失效', async () => {
  const { service, id, verify } = await reviewed();
  const {
    artifact: { digest },
  } = await service.diff(id);
  const original = verify.getMockImplementation()!;
  verify.mockImplementationOnce(async (root, cmd) => {
    fs.writeFileSync(path.join(root, 'a.ts'), 'changed');
    return original(root, cmd);
  });
  expect((await service.verify(id, digest, 'node', 'a.ts')).status).toBe('stale');
});

it('拒绝路径重叠、越界、敏感文件和有本地修改的目标', async () => {
  const { service, repo, worktrees } = fixture();
  for (const file of ['A.ts', '../b.ts', 'x/../../b.ts', '.env', 'NUL', 'b.ts:zone']) {
    await expect(
      service.planParallel(
        '冲突',
        [
          { path: 'a.ts', brief: 'a' },
          { path: file, brief: 'b' },
        ],
        2,
      ),
    ).rejects.toThrow();
  }
  fs.writeFileSync(path.join(repo, 'a.ts'), 'local\n');
  await expect(
    service.planParallel('本地修改', [{ path: 'a.ts', brief: 'a' }], 1),
  ).rejects.toThrow();
  expect(worktrees.list(repo)).toHaveLength(0);
}, 30000);

it('重启后重新预览并授权自动返工时，测试失败能建立新执行所有权并完成返工', async () => {
  const { service, id, verify, reopen } = await reviewed(true);
  // 模拟进程关闭后重启为新的 SwarmService 实例
  service.close();
  const restarted = reopen();
  const {
    artifact: { digest },
  } = await restarted.diff(id);
  const done = new Promise<void>((resolve) =>
    restarted.subscribe((run) => {
      if (run.state.status === 'ready_for_review' && run.check?.status === 'passed') resolve();
    }),
  );
  verify.mockResolvedValueOnce({ exitCode: 1, output: 'failed once', outputTruncated: false });
  const first = await restarted.verify(id, digest, 'node', 'a.ts', 2);
  expect(first.status).toBe('failed');
  await done;
  expect(restarted.snapshot()?.check?.status).toBe('passed');
  expect(restarted.snapshot()?.state.tasks.find((t) => t.member === 'worker-1')?.retries).toBe(1);
}, 30000);
