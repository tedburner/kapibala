import fs from 'node:fs';
import { type EventLogger, SessionManager } from '@kiturone/kapibala';
import { WorktreeService } from '../worktree/service.js';
import { type AutomationTaskExecutor, CronService } from './service.js';
import { shouldAutoRemoveAutomationWorktree } from './types.js';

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
}

/**
 * 构造默认宿主自动化执行器：
 * - 为每次运行落盘独立会话并记录自动化触发消息；
 * - 若任务启用 `worktree` 隔离且工作区为合法 Git 仓库，则在独立 Worktree 中执行；
 * - 运行结束后仅在「无未提交改动且无新增 commit」时自动摘除 Worktree，否则保留供人工审阅。
 */
export function createDefaultAutomationExecutor(
  options: CronHostRuntimeOptions,
): AutomationTaskExecutor {
  const worktrees = options.worktrees ?? new WorktreeService({ homeDir: options.homeDirectory });

  return async ({ task, deniedTools }) => {
    let executionRoot = task.workspaceRoot;
    let worktreeId: string | undefined;
    let baseCommit: string | undefined;
    let worktreeCleaned: boolean | undefined;

    if (task.isolation === 'worktree' && fs.existsSync(task.workspaceRoot)) {
      try {
        const created = await worktrees.create({
          projectRoot: task.workspaceRoot,
          name: `cron-${task.id}`,
        });
        executionRoot = created.executionCwd;
        worktreeId = created.record.id;
        baseCommit = created.record.baseCommit;
      } catch {
        // 非 Git 仓库或无基线提交时回退到原工作区，不阻断只读/记录型自动化任务。
      }
    }

    let sessionId: string | undefined;
    try {
      if (fs.existsSync(executionRoot)) {
        const manager = new SessionManager({
          workspaceRoot: executionRoot,
          projectRootMode: 'exact',
          homeDirectory: options.homeDirectory,
        });
        const handle = await manager.create();
        sessionId = handle.conversationId;
        try {
          await handle.store.append({
            role: 'user',
            content: [{ type: 'text', text: `[automation:${task.id}] ${task.prompt}` }],
          });
          if (options.onRunTurn) {
            await options.onRunTurn({
              executionRoot,
              sessionId,
              prompt: task.prompt,
              mode: task.mode,
              deniedTools,
            });
          }
        } finally {
          await handle.release();
        }
      }
    } finally {
      if (worktreeId && baseCommit) {
        try {
          const st = await worktrees.status(worktreeId);
          const canAutoRemove = shouldAutoRemoveAutomationWorktree({
            hasUncommittedChanges: st.dirty || st.untrackedCount > 0,
            headCommit: st.headCommit ?? baseCommit,
            baseCommit,
          });
          if (canAutoRemove) {
            const removed = await worktrees.remove({ id: worktreeId });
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
      ...(worktreeId ? { worktreeId } : {}),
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
    this.service = new CronService({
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
