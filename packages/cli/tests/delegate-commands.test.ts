import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentRuntime,
  AgentSession,
  type ModelProfile,
  SessionManager,
  toNativePhysicalPath,
} from '@kiturone/kapibala';
import { MAX_RETAINED_DELEGATIONS, listDelegationSessions } from '@kiturone/kapibala-host/internal';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveSessionController } from '../src/active-session.js';
import { delegateCommand, parseDelegateInput } from '../src/commands/delegate.js';
import { delegationsCommand } from '../src/commands/delegations.js';
import type { CommandContext } from '../src/commands/dispatcher.js';

const directories: string[] = [];

const dummyProfile = (): ModelProfile => ({
  id: 'dummy',
  name: 'Dummy',
  provider: 'openai-compatible',
  baseURL: 'http://localhost:11434',
  apiKeyEnv: 'NONE',
  modelName: 'dummy',
});

describe('v0.1.3 /delegate and /delegations', () => {
  let root: string;
  let manager: SessionManager;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-delegate-commands-'));
    directories.push(root);
    manager = new SessionManager({
      workspaceRoot: root,
      cwd: root,
      homeDirectory: root,
      projectRootMode: 'exact',
    });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await manager.close();
    vi.restoreAllMocks();
    for (const directory of directories.splice(0))
      fs.rmSync(directory, { recursive: true, force: true });
  });

  const createContext = async (runtime?: AgentRuntime): Promise<CommandContext> => {
    const handle = await manager.create();
    await manager.rename(handle.conversationId, 'Parent Session');
    const session = new AgentSession({
      workspaceRoot: root,
      store: handle.store,
      conversationId: handle.conversationId,
      defaultProfile: dummyProfile(),
      defaultProvider: { chatCompletions: async function* () {} } as never,
      loggingDirectory: path.join(root, '.kapibala'),
      auditRecoveryDirectory: path.join(root, '.kapibala/audit'),
    });
    await session.init();
    const controller = {
      manager,
      session,
      handle,
      resume: async () => {},
    } as unknown as ActiveSessionController;
    return {
      session,
      controller,
      ...(runtime ? { runtime } : {}),
      settings: {} as never,
      onModelSwitched: () => {},
      onExit: () => {},
    };
  };

  it('parses task text with role/model/name flags in any order', () => {
    expect(
      parseDelegateInput('梳理模块 --role explore --name 模块梳理 --model deepseek-flash'),
    ).toEqual({
      task: '梳理模块',
      role: 'explore',
      name: '模块梳理',
      model: 'deepseek-flash',
    });
    expect(parseDelegateInput('--role implement 修复构建')).toEqual({
      task: '修复构建',
      role: 'implement',
    });
    expect(
      parseDelegateInput(
        '排查网络故障 --name "网络 故障 排查" --role "advisor" --model="custom-model"',
      ),
    ).toEqual({
      task: '排查网络故障',
      role: 'advisor',
      name: '网络 故障 排查',
      model: 'custom-model',
    });
    expect(parseDelegateInput('整理文档 --worktree=wt/docs')).toEqual({
      task: '整理文档',
      worktree: true,
      branch: 'wt/docs',
    });
  });

  it('在检查保留上限前先自动回收过期委派会话（D4.2）', async () => {
    const expiredTs = Date.now() - 40 * 24 * 60 * 60 * 1_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(expiredTs);
    for (let i = 0; i < MAX_RETAINED_DELEGATIONS; i++) {
      const stale = await manager.create({
        delegation: {
          kind: 'delegation',
          parentSessionId: 'old-parent',
          taskName: `stale-${i}`,
          createdAt: expiredTs,
        },
      });
      await stale.store.append({
        id: `m-${i}`,
        role: 'user',
        timestamp: expiredTs,
        content: [{ type: 'text', text: 'expired' }],
      });
      await stale.release();
    }
    nowSpy.mockRestore();

    const runtime = new AgentRuntime({
      runner: async () => ({ summary: 'ok' }),
    });
    const ctx = await createContext(runtime);
    logSpy.mockClear();

    await delegateCommand(['新委派任务'], ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('已派发委派任务'));
    await runtime.close();
  });

  it('/delegate 派发 detached 会话，/delegations 列表、详情与删除可用', async () => {
    const runtime = new AgentRuntime({
      runner: async (task, _signal, context) => {
        const child = await manager.create({
          delegation: {
            kind: 'delegation',
            parentSessionId: task.origin.parentSessionId,
            ...(task.description ? { parentTitle: 'Parent Session' } : {}),
            taskName: task.description,
            createdAt: Date.now(),
          },
        });
        context.onSessionCreated?.(child.conversationId);
        await child.store.appendRecord('title', { title: `${task.description} · Parent Session` });
        await child.release();
        return { summary: 'delegated result', sessionId: child.conversationId };
      },
    });
    const ctx = await createContext(runtime);

    await delegateCommand(['梳理模块 --role explore --name 模块梳理'], ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('已派发委派任务'));

    await vi.waitFor(async () => {
      expect((await listDelegationSessions(manager)).length).toBe(1);
    });
    const [delegation] = await listDelegationSessions(manager);

    logSpy.mockClear();
    await delegationsCommand([], ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(delegation.sessionId));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('模块梳理'));

    logSpy.mockClear();
    await delegationsCommand(['show', delegation.sessionId.slice(0, 8)], ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('── 委派会话详情'));

    await runtime.waitAgents([...runtime.listTasks().map((task) => task.agentId)], 5_000);
    logSpy.mockClear();
    await delegationsCommand(['delete', delegation.sessionId], ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('已删除委派会话'));
    expect(await listDelegationSessions(manager)).toHaveLength(0);
    await runtime.close();
  });

  it('没有运行时不静默降级：/delegate 明确提示未启用调度器', async () => {
    const ctx = await createContext();
    await delegateCommand(['任意任务'], ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('未启用子代理后台调度器'));
  });

  it('在绑定独立工作树的会话内执行 /delegate 与 /delegate --worktree 时正确解析 workspaceRoot 与 cwd', async () => {
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-delegate-wt-'));
    directories.push(wtRoot);
    const wtSub = path.join(wtRoot, 'packages', 'app');
    const mainSub = path.join(root, 'packages', 'app');
    fs.mkdirSync(wtSub, { recursive: true });
    fs.mkdirSync(mainSub, { recursive: true });

    const seenTasks: Array<{
      workspaceRoot: string;
      executionCwd: string;
      isolation?: string;
    }> = [];
    const createdWorktreeCalls: Array<{
      projectRoot: string;
      relativeCwd?: string;
    }> = [];
    const subWtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-delegate-subwt-'));
    directories.push(subWtRoot);
    const subWtExecCwd = path.join(subWtRoot, 'packages', 'app');
    fs.mkdirSync(subWtExecCwd, { recursive: true });

    const runtime = new AgentRuntime({
      worktreeProvider: {
        allocate: async (opts) => {
          createdWorktreeCalls.push({
            projectRoot: opts.projectRoot,
            ...(opts.relativeCwd !== undefined ? { relativeCwd: opts.relativeCwd } : {}),
          });
          return {
            binding: {
              id: 'sub1',
              projectRoot: opts.projectRoot,
              worktreePath: subWtRoot,
              branch: 'feat/sub',
              baseRef: 'HEAD',
              baseCommit: '0'.repeat(40),
              createdAt: Date.now(),
            },
            workspaceRoot: subWtRoot,
            cwd: subWtExecCwd,
          };
        },
        release: async () => {},
      },
      runner: async (task) => {
        seenTasks.push({
          workspaceRoot: task.workspaceRoot,
          executionCwd: task.executionCwd,
          ...(task.isolation ? { isolation: task.isolation } : {}),
        });
        return { summary: 'ok' };
      },
    });

    const handle = await manager.create();
    const session = new AgentSession({
      workspaceRoot: wtRoot,
      executionCwd: wtSub,
      store: handle.store,
      conversationId: handle.conversationId,
      defaultProfile: dummyProfile(),
      defaultProvider: { chatCompletions: async function* () {} } as never,
      loggingDirectory: path.join(root, '.kapibala'),
      auditRecoveryDirectory: path.join(root, '.kapibala/audit'),
    });
    await session.init();
    const ctx: CommandContext = {
      session,
      controller: {
        manager,
        session,
        handle,
        resume: async () => {},
      } as unknown as ActiveSessionController,
      runtime,
      settings: {} as never,
      onModelSwitched: () => {},
      onExit: () => {},
      executionRoot: wtRoot,
      projectRoot: root,
    };

    // 1. 默认委派继承工作树根与工作树子目录（不得抛 cwd outside workspaceRoot）
    await delegateCommand(['在当前工作树继续'], ctx);
    // 2. --worktree 委派以主仓项目根为 workspaceRoot，并将相对子目录映射到主仓对应路径
    await delegateCommand(['另起工作树 --worktree --branch feat/sub'], ctx);

    await runtime.waitAgents(
      runtime.listTasks().map((task) => task.agentId),
      5_000,
    );
    expect(seenTasks).toHaveLength(2);
    expect(seenTasks[0]).toMatchObject({
      workspaceRoot: toNativePhysicalPath(wtRoot),
      executionCwd: toNativePhysicalPath(wtSub),
    });
    expect(createdWorktreeCalls).toEqual([
      { projectRoot: toNativePhysicalPath(root), relativeCwd: path.join('packages', 'app') },
    ]);
    expect(seenTasks[1]).toMatchObject({
      workspaceRoot: toNativePhysicalPath(subWtRoot),
      executionCwd: toNativePhysicalPath(subWtExecCwd),
      isolation: 'worktree',
    });
    await runtime.close();
  });
});
