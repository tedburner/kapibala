/** 定时任务调度规则（零外部依赖，支持 5 段标准 Cron 与自然周期）。 */
export type CronSchedule =
  | { readonly kind: 'manual' }
  | { readonly kind: 'once'; readonly runAt: number }
  | { readonly kind: 'hourly'; readonly minuteOffset: number }
  | { readonly kind: 'daily'; readonly hour: number; readonly minute: number }
  | {
      readonly kind: 'weekly';
      readonly weekdays: readonly number[];
      readonly hour: number;
      readonly minute: number;
    }
  | { readonly kind: 'cron'; readonly expression: string };

/** 自动化任务允许保存的权限模式（严禁静默保存 `FullAccess`）。 */
export type AutomationTaskMode = 'Approval' | 'Plan' | 'Auto';

/** 定时任务定义，持久化于 `~/.kapibala/cron/tasks.json`。 */
export interface AutomationTask {
  readonly id: string;
  readonly name: string;
  readonly workspaceRoot: string;
  readonly prompt: string;
  readonly schedule: CronSchedule;
  readonly timezone?: string;
  readonly enabled: boolean;
  /** 默认 `'Approval'`；允许 `'Plan'` 只读巡检；禁止静默保存 `FullAccess`。 */
  readonly mode: AutomationTaskMode;
  /** 默认 `'worktree'` 防污染活跃工作区。 */
  readonly isolation: 'none' | 'worktree';
  readonly modelProfileId?: string;
  readonly effort?: 'low' | 'medium' | 'high';
  readonly maxTurns?: number;
  /** 默认 600_000 (10m)，上限 1_800_000 (30m)。 */
  readonly timeoutMs: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly nextRunAt?: number;
}

/** 自动化运行状态。 */
export type AutomationRunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'skipped_overlap'
  | 'missed';

/** 单次运行记录，含跨进程接管所需的认领租约字段。 */
export interface AutomationRunRecord {
  readonly runId: string;
  readonly taskId: string;
  readonly trigger: 'schedule' | 'manual';
  readonly status: AutomationRunStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly sessionId?: string;
  readonly worktreeId?: string;
  readonly worktreeCleaned?: boolean;
  readonly ownerHostId?: string;
  readonly ownerPid?: number;
  readonly fencingToken?: number;
  readonly leaseUpdatedAt?: number;
  readonly error?: string;
}

/** 触发消息携带的持久化溯源标记（不进入 Provider wire）。 */
export interface AutomationMessageSource {
  readonly taskId: string;
  readonly runId: string;
  readonly trigger: 'schedule' | 'manual';
  readonly firedAt: number;
}

/**
 * 定时任务轮次内强制禁止的工具集合（同时通过权限层 deny 并向所有派生子代理继承）。
 * 使用真实工具注册名 `watch_start`（非 `watch_create`），彻底阻断自繁殖与链式放大。
 */
export const AUTOMATION_DENIED_TOOLS = ['cron_create', 'cron_delete', 'watch_start'] as const;

/** 单任务保留未清理 Worktree 的硬上限，触顶后拒绝新触发并告警提示清理。 */
export const MAX_RETAINED_AUTOMATION_WORKTREES = 5;

/** 判断定时任务运行结束后的受管 Worktree 是否可安全自动摘除（必须无未提交改动且无新增 commit）。 */
export function shouldAutoRemoveAutomationWorktree(state: {
  readonly hasUncommittedChanges: boolean;
  readonly headCommit: string;
  readonly baseCommit: string;
}): boolean {
  return !state.hasUncommittedChanges && state.headCommit === state.baseCommit;
}
