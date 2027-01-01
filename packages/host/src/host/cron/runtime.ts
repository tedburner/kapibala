import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  SessionManager,
  type SessionWorktreeBinding,
  WorkspaceLeaseCoordinator,
} from '@kiturone/kapibala';
import { WorktreeService } from '../worktree/service.js';
import { type AutomationTaskExecutor, CronService } from './service.js';
import { shouldAutoRemoveAutomationWorktree } from './types.js';

/** 受管会话工厂签名；生产路径延迟加载真实实现，测试可注入轻量替身验证注入契约。 */
export type AutomationSessionFactory = (input: {
  readonly workspaceRoot: string;
  readonly projectRoot: string;
  readonly homeDirectory: string;
  readonly approvalChannel: { requestApproval: () => Promise<'deny_once'> };
  readonly leaseCoordinator: WorkspaceLeaseCoordinator;
  readonly worktrees: WorktreeService;
  readonly worktree?: SessionWorktreeBinding;
  readonly process: 'daemon';
  readonly forcedDenyTools: readonly string[];
  readonly nonInteractiveReadOnly: boolean;
  readonly initialProfileId?: string;
}) => Promise<{
  readonly conversationId: string;
  configure(input: { mode: 'Approval' | 'Plan' | 'Auto' }): Promise<void>;
  run(prompt: string, signal: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}>;

/** 宿主级定时自动化常驻运行时配置。 */
export interface CronHostRuntimeOptions {
  readonly homeDirectory?: string;
  readonly logger?: EventLogger;
  readonly worktrees?: WorktreeService;
  /** 可选业务轮次回调（由上层宿主注入真实 Agent 执行逻辑）；缺省时记录触发会话并验证 Worktree 隔离。 */
  readonly onRunTurn?: (context: {
    readonly executionRoot: string;
    readonly sessionId: string;
    readonly prompt: string;
    readonly mode: 'Approval' | 'Plan' | 'Auto';
    readonly deniedTools: readonly string[];
  }) => Promise<void>;
  /** 仅测试使用：替换默认受管会话工厂，避免单测拉起真实 Provider。 */
  readonly sessionFactory?: AutomationSessionFactory;
}

/**
 * 构造默认宿主自动化执行器：
 * - 为每次运行落盘独立会话并记录自动化触发消息；
 * - 选择 `worktree` 时必须创建并绑定独立工作树，创建失败直接交给调度器记录；
 * - 运行结束后仅在「无未提交改动且无新增 commit」时自动摘除 Worktree，否则保留供人工审阅。
 */
export function createDefaultAutomationExecutor(
  options: CronHostRuntimeOptions,
): AutomationTaskExecutor {
  const worktrees = options.worktrees ?? new WorktreeService({ homeDir: options.homeDirectory });
  // 运行期共享同一租约协调器：每次 run 新建会丢掉跨运行的工作区互斥，导致并发任务互相踩踏。
  const leaseCoordinator = new WorkspaceLeaseCoordinator();

  return async ({ task, deniedTools }) => {
    let executionRoot = task.workspaceRoot;
    let worktree: SessionWorktreeBinding | undefined;
    let worktreeCleaned: boolean | undefined;

    if (task.isolation === 'worktree') {
      const created = await worktrees.create({
        projectRoot: task.workspaceRoot,
        name: `cron-${task.id}`,
      });
      executionRoot = created.executionCwd;
      worktree = created.binding;
    }

    const projectRoot = worktree?.projectRoot ?? task.workspaceRoot;
    let sessionId: string | undefined;
    try {
      if (fs.existsSync(executionRoot)) {
        if (options.onRunTurn) {
          const manager = new SessionManager({
            workspaceRoot: projectRoot,
            projectRootMode: 'exact',
            homeDirectory: options.homeDirectory,
          });
          const handle = await manager.create(worktree ? { worktree } : undefined);
          sessionId = handle.conversationId;
          try {
            await handle.store.append({
              role: 'user',
              content: [{ type: 'text', text: `[automation:${task.id}] ${task.prompt}` }],
            });
            await options.onRunTurn({
              executionRoot,
              sessionId,
              prompt: task.prompt,
              mode: task.mode,
              deniedTools,
            });
          } finally {
            await handle.release();
          }
        } else {
          // 默认宿主路径：走完整受管会话执行真实代理轮次，并强制注入禁止自繁殖工具集（含子代理继承）。
          const resolvedHome = path.resolve(options.homeDirectory ?? os.homedir());
          const factory =
            options.sessionFactory ??
            (async (input) => {
              const { createManagedSession } = await import('../managed-session.js');
              return createManagedSession({ ...input, planOrigin: 'cron' });
            });
          const managed = await factory({
            workspaceRoot: executionRoot,
            projectRoot,
            homeDirectory: resolvedHome,
            approvalChannel: { requestApproval: async () => 'deny_once' },
            leaseCoordinator,
            worktrees,
            ...(worktree ? { worktree } : {}),
            process: 'daemon',
            forcedDenyTools: deniedTools,
            nonInteractiveReadOnly: task.mode === 'Plan',
            ...(task.modelProfileId ? { initialProfileId: task.modelProfileId } : {}),
          });
          sessionId = managed.conversationId;
          try {
            // 只读边界在装配时固定，不能调用仅用于交互审核的 Plan 切换。
            await managed.configure({ mode: task.mode === 'Plan' ? 'Approval' : task.mode });
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), task.timeoutMs);
            timer.unref?.();
            try {
              await managed.run(`[automation:${task.id}] ${task.prompt}`, controller.signal);
            } finally {
              clearTimeout(timer);
            }
          } finally {
            await managed.dispose();
          }
        }
      }
    } finally {
      if (worktree) {
        try {
          const st = await worktrees.status(worktree.id);
          const canAutoRemove = shouldAutoRemoveAutomationWorktree({
            hasUncommittedChanges: st.dirty || st.untrackedCount > 0,
            headCommit: st.headCommit ?? worktree.baseCommit,
            baseCommit: worktree.baseCommit,
          });
          if (canAutoRemove) {
            const removed = await worktrees.remove({ id: worktree.id });
            worktreeCleaned = removed.removed;
          } else {
            worktreeCleaned = false;
          }
        } catch {
          worktreeCleaned = false;
        }
      }
    }

    return {
      ...(sessionId ? { sessionId } : {}),
      ...(worktree ? { worktreeId: worktree.id } : {}),
      ...(worktreeCleaned !== undefined ? { worktreeCleaned } : {}),
    };
  };
}

/**
 * 宿主常驻 `CronHostRuntime`：封装单例 `CronService` 与非阻塞定时 `tick()` 循环。
 *
 * 失败边界：
 * - 定时器调用 `.unref()`，不会阻止 CLI 或测试进程自然退出；
 * - 抢锁失败时静默跳过本轮 `tick()`，保证跨进程单调度者互斥。
 */
export class CronHostRuntime {
  readonly service: CronService;

  constructor(options: CronHostRuntimeOptions = {}) {
    const homeDirectory = options.homeDirectory ?? os.homedir();
    let bots: import('../bots/runtime.js').BotRuntime | undefined;
    this.service = new CronService({
      tickBots: async (now) => {
        if (!fs.existsSync(path.join(homeDirectory, '.kapibala', 'bots'))) return;
        const { BotRuntime } = await import('../bots/runtime.js');
        bots ??= new BotRuntime({ homeDirectory, logger: options.logger });
        await bots.tick(now);
      },
      homeDirectory: options.homeDirectory,
      logger: options.logger,
      executor: createDefaultAutomationExecutor(options),
    });
  }

  /** 启动周期调度（默认每 30 秒检查一次到期任务并刷新锁心跳）。 */
  start(intervalMs = 30_000): void {
    this.service.start(Math.max(1_000, intervalMs));
  }

  /** 停止周期调度并主动释放跨进程调度锁。 */
  stop(): void {
    this.service.stop();
  }
}

const sharedRuntimes = new Map<string, CronHostRuntime>();

/** 按 `homeDirectory` 获取或创建进程内共享 `CronHostRuntime` 单例。 */
export function getSharedCronRuntime(options: CronHostRuntimeOptions = {}): CronHostRuntime {
  const key = options.homeDirectory ?? '__default__';
  let runtime = sharedRuntimes.get(key);
  if (!runtime) {
    runtime = new CronHostRuntime(options);
    sharedRuntimes.set(key, runtime);
  }
  return runtime;
}

/** 按 `homeDirectory` 获取共享 `CronHostRuntime` 并确保周期调度已启动，返回其 `CronService`。 */
export function startSharedCronService(options: CronHostRuntimeOptions = {}): CronService {
  const runtime = getSharedCronRuntime(options);
  runtime.start();
  return runtime.service;
}
