import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type EventLogger, toNativePhysicalPath } from '@kiturone/kapibala';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';
import { computeNextRunAt } from './schedule.js';
import {
  AUTOMATION_DENIED_TOOLS,
  type AutomationRunRecord,
  type AutomationTask,
  type AutomationTaskMode,
  type CronSchedule,
  MAX_RETAINED_AUTOMATION_WORKTREES,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 1_800_000;
const MAX_HISTORY_PER_TASK = 100;
const SCHEDULER_HEARTBEAT_MS = 5_000;
const SCHEDULER_STALE_MS = 20_000;

interface SchedulerLockPayload {
  readonly pid: number;
  readonly hostId: string;
  readonly fencingToken: number;
  readonly heartbeatAt: number;
}

/** 自动化任务执行器回调（由宿主注入，负责派发隔离会话并返回终态结果）。 */
export type AutomationTaskExecutor = (input: {
  readonly task: AutomationTask;
  readonly run: AutomationRunRecord;
  readonly deniedTools: readonly string[];
}) => Promise<{
  readonly sessionId?: string;
  readonly worktreeId?: string;
  readonly worktreeCleaned?: boolean;
}>;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 本地 Cron 调度器用文件锁和原子写保护用户目录内的任务与运行记录。
 * - 跨进程主调度锁 `scheduler.lock` 采用 `O_EXCL` 原子创锁 + PID 存活探测 + 心跳超时接管 + `fencingToken`；
 * - 接管主锁时先扫描全部未终态（`queued`/`running`）运行记录，将失联记录统一收口为 `interrupted` 释放 single-flight；
 * - 同一 `taskId` 具备 single-flight 互斥；`runNow()` 独立于 Cron 节拍绝不修改 `nextRunAt` 或 `enabled`。
 */
export class CronService {
  readonly cronDir: string;
  readonly tasksFile: string;
  readonly runsFile: string;
  readonly lockFile: string;
  readonly hostId: string;
  private fencingToken = 0;
  private holdsLock = false;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private tickTimer?: ReturnType<typeof setInterval>;
  private readonly activeTaskIds = new Set<string>();
  private readonly executor?: AutomationTaskExecutor;
  private readonly tickBots?: (now: number) => Promise<void>;
  private readonly logger?: EventLogger;

  constructor(
    options: {
      readonly homeDirectory?: string;
      readonly cronDir?: string;
      readonly hostId?: string;
      readonly executor?: AutomationTaskExecutor;
      readonly tickBots?: (now: number) => Promise<void>;
      readonly logger?: EventLogger;
    } = {},
  ) {
    this.cronDir = options.cronDir
      ? path.resolve(options.cronDir)
      : path.join(options.homeDirectory ?? os.homedir(), '.kapibala', 'cron');
    this.tasksFile = path.join(this.cronDir, 'tasks.json');
    this.runsFile = path.join(this.cronDir, 'runs.jsonl');
    this.lockFile = path.join(this.cronDir, 'scheduler.lock');
    this.hostId = options.hostId ?? `host_${randomUUID().slice(0, 8)}`;
    this.executor = options.executor;
    this.tickBots = options.tickBots;
    this.logger = options.logger;
  }

  private ensureDir(): void {
    fs.mkdirSync(this.cronDir, { recursive: true, mode: 0o700 });
  }

  /** 读取全部自动化任务清单。 */
  listTasks(): AutomationTask[] {
    if (!fs.existsSync(this.tasksFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.tasksFile, 'utf8')) as {
        tasks?: AutomationTask[];
      };
      return Array.isArray(parsed.tasks) ? parsed.tasks : [];
    } catch {
      return [];
    }
  }

  private writeTasksLocked(tasks: readonly AutomationTask[]): void {
    this.ensureDir();
    writeTextFileAtomic(
      this.tasksFile,
      `${JSON.stringify({ schemaVersion: 1, tasks }, null, 2)}\n`,
    );
  }

  /** 创建新的定时任务（默认 `mode: 'Approval'`、`isolation: 'worktree'`）。 */
  createTask(input: {
    readonly name: string;
    readonly workspaceRoot: string;
    readonly prompt: string;
    readonly schedule: CronSchedule;
    readonly timezone?: string;
    readonly enabled?: boolean;
    readonly mode?: AutomationTaskMode;
    readonly isolation?: 'none' | 'worktree';
    readonly modelProfileId?: string;
    readonly effort?: 'low' | 'medium' | 'high';
    readonly maxTurns?: number;
    readonly timeoutMs?: number;
  }): AutomationTask {
    const mode = input.mode ?? 'Approval';
    if (!['Approval', 'Plan', 'Auto'].includes(mode)) {
      throw new Error(`Invalid automation task mode: ${String(mode)}`);
    }
    const timeoutMs = Math.min(
      Math.max(1_000, input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      MAX_TIMEOUT_MS,
    );
    const now = Date.now();
    const id = `auto_${randomBytes(4).toString('hex')}`;
    const enabled = input.enabled ?? true;
    const nextRunAt = enabled
      ? computeNextRunAt(input.schedule, now, { taskId: id, timezone: input.timezone })
      : undefined;
    let normalizedRoot = path.resolve(input.workspaceRoot);
    try {
      normalizedRoot = toNativePhysicalPath(normalizedRoot);
    } catch {
      /* 测试临时目录尚未创建时保留规范化路径。 */
    }

    const task: AutomationTask = {
      id,
      name: input.name.trim() || id,
      workspaceRoot: normalizedRoot,
      prompt: input.prompt,
      schedule: input.schedule,
      ...(input.timezone ? { timezone: input.timezone } : {}),
      enabled,
      mode,
      isolation: input.isolation ?? 'worktree',
      ...(input.modelProfileId ? { modelProfileId: input.modelProfileId } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
      timeoutMs,
      createdAt: now,
      updatedAt: now,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    };

    this.ensureDir();
    withFileLockSync(this.tasksFile, () => {
      const tasks = this.listTasks();
      tasks.push(task);
      this.writeTasksLocked(tasks);
    });
    return task;
  }

  /** 更新既有任务（修改 schedule 或重新启用时自动重算 `nextRunAt`）。 */
  updateTask(
    id: string,
    patch: Partial<
      Pick<
        AutomationTask,
        | 'name'
        | 'prompt'
        | 'schedule'
        | 'timezone'
        | 'enabled'
        | 'mode'
        | 'isolation'
        | 'modelProfileId'
        | 'effort'
        | 'maxTurns'
        | 'timeoutMs'
      >
    >,
  ): AutomationTask {
    this.ensureDir();
    return withFileLockSync(this.tasksFile, () => {
      const tasks = this.listTasks();
      const idx = tasks.findIndex((t) => t.id === id);
      if (idx < 0) throw new Error(`Automation task not found: ${id}`);
      const prev = tasks[idx]!;
      const now = Date.now();
      const enabled = patch.enabled ?? prev.enabled;
      const schedule = patch.schedule ?? prev.schedule;
      const timezone = patch.timezone ?? prev.timezone;
      const nextRunAt = enabled
        ? computeNextRunAt(schedule, now, { taskId: id, timezone })
        : undefined;
      const updated: AutomationTask = {
        ...prev,
        ...patch,
        timeoutMs: Math.min(Math.max(1_000, patch.timeoutMs ?? prev.timeoutMs), MAX_TIMEOUT_MS),
        updatedAt: now,
        ...(nextRunAt !== undefined ? { nextRunAt } : { nextRunAt: undefined }),
      };
      tasks[idx] = updated;
      this.writeTasksLocked(tasks);
      return updated;
    });
  }

  /** 删除指定自动化任务。 */
  deleteTask(id: string): boolean {
    this.ensureDir();
    return withFileLockSync(this.tasksFile, () => {
      const tasks = this.listTasks();
      const next = tasks.filter((t) => t.id !== id);
      if (next.length === tasks.length) return false;
      this.writeTasksLocked(next);
      return true;
    });
  }

  /** 读取任务运行历史（每条 runId 取最新状态，默认按时间倒序）。 */
  listRuns(taskId?: string): AutomationRunRecord[] {
    if (!fs.existsSync(this.runsFile)) return [];
    const raw = fs.readFileSync(this.runsFile, 'utf8');
    const latestByRun = new Map<string, AutomationRunRecord>();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as AutomationRunRecord;
        if (rec.runId && (!taskId || rec.taskId === taskId)) {
          latestByRun.set(rec.runId, rec);
        }
      } catch {
        /* 跳过尾部损坏残行，不阻塞历史展示。 */
      }
    }
    return [...latestByRun.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  private appendRunRecord(record: AutomationRunRecord): void {
    this.ensureDir();
    withFileLockSync(this.runsFile, () => {
      const existing = this.listRuns();
      const map = new Map(existing.map((r) => [r.runId, r]));
      map.set(record.runId, record);
      // 每任务最多保留最近 100 条记录。
      const byTask = new Map<string, AutomationRunRecord[]>();
      for (const r of map.values()) {
        const arr = byTask.get(r.taskId) ?? [];
        arr.push(r);
        byTask.set(r.taskId, arr);
      }
      const retained: AutomationRunRecord[] = [];
      for (const arr of byTask.values()) {
        arr.sort((a, b) => b.startedAt - a.startedAt);
        retained.push(...arr.slice(0, MAX_HISTORY_PER_TASK));
      }
      retained.sort((a, b) => a.startedAt - b.startedAt);
      const body = retained.map((r) => JSON.stringify(r)).join('\n');
      writeTextFileAtomic(this.runsFile, body ? `${body}\n` : '');
    });
  }

  /**
   * 尝试获取跨进程单调度者原子锁（`O_EXCL` + PID 存活探测 + 心跳超时接管 + `fencingToken`）。
   * 接管成功时自动扫描并收口崩溃遗留的 `queued`/`running` 运行记录。
   */
  tryAcquireSchedulerLock(now = Date.now()): boolean {
    this.ensureDir();
    const writeFreshLock = (fencingToken: number): boolean => {
      try {
        const fd = fs.openSync(this.lockFile, 'wx', 0o600);
        try {
          const payload: SchedulerLockPayload = {
            pid: process.pid,
            hostId: this.hostId,
            fencingToken,
            heartbeatAt: now,
          };
          fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`);
        } finally {
          fs.closeSync(fd);
        }
        this.fencingToken = fencingToken;
        this.holdsLock = true;
        this.recoverOrphanedClaims(now);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw err;
      }
    };

    if (writeFreshLock(this.fencingToken + 1)) return true;

    // 锁文件已存在：在互斥文件锁内复核持有者 PID 与心跳是否陈旧，避免跨进程互相误删新锁（TOCTOU）。
    try {
      return withFileLockSync(this.lockFile, () => {
        if (!fs.existsSync(this.lockFile)) {
          return writeFreshLock(this.fencingToken + 1);
        }
        const current = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) as SchedulerLockPayload;
        const alive = isPidAlive(current.pid);
        const stale = now - current.heartbeatAt > SCHEDULER_STALE_MS;
        if (alive && !stale) return false;
        fs.unlinkSync(this.lockFile);
        return writeFreshLock((current.fencingToken ?? 0) + 1);
      });
    } catch {
      return false;
    }
  }

  /** 接管主调度锁时，扫描所有未终态运行认领，将失联进程遗留记录收口为 `interrupted`。 */
  recoverOrphanedClaims(now = Date.now()): number {
    const runs = this.listRuns();
    let recovered = 0;
    for (const run of runs) {
      if (run.status !== 'queued' && run.status !== 'running') continue;
      const ownerDead = run.ownerPid !== undefined && !isPidAlive(run.ownerPid);
      const staleFencing = run.fencingToken !== undefined && run.fencingToken < this.fencingToken;
      if (ownerDead || staleFencing || run.ownerHostId !== this.hostId) {
        this.appendRunRecord({
          ...run,
          status: 'interrupted',
          finishedAt: now,
          error: 'Scheduler lock taken over after previous host exited',
        });
        this.activeTaskIds.delete(run.taskId);
        recovered += 1;
      }
    }
    return recovered;
  }

  /** 启动本地周期调度循环（仅在成功获取跨进程锁时驱动触发）。 */
  start(tickIntervalMs = 5_000): void {
    if (this.heartbeatTimer || this.tickTimer) return;
    this.tryAcquireSchedulerLock();
    this.heartbeatTimer = setInterval(() => {
      if (!this.holdsLock) {
        this.tryAcquireSchedulerLock();
        return;
      }
      const payload: SchedulerLockPayload = {
        pid: process.pid,
        hostId: this.hostId,
        fencingToken: this.fencingToken,
        heartbeatAt: Date.now(),
      };
      try {
        const current = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) as SchedulerLockPayload;
        if (
          current.hostId !== this.hostId ||
          current.pid !== process.pid ||
          current.fencingToken !== this.fencingToken
        ) {
          this.holdsLock = false;
          return;
        }
        writeTextFileAtomic(this.lockFile, `${JSON.stringify(payload)}\n`);
      } catch {
        this.holdsLock = false;
      }
    }, SCHEDULER_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
    this.tickTimer = setInterval(() => {
      if (this.holdsLock) void this.tick(Date.now());
    }, tickIntervalMs);
    this.tickTimer.unref?.();
  }

  /** 停止调度循环并释放本进程持有的锁文件。 */
  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.heartbeatTimer = undefined;
    this.tickTimer = undefined;
    if (this.holdsLock) {
      try {
        const current = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) as SchedulerLockPayload;
        if (current.hostId === this.hostId && current.pid === process.pid) {
          fs.unlinkSync(this.lockFile);
        }
      } catch {
        /* 锁文件已移除。 */
      }
      this.holdsLock = false;
    }
  }

  /** 统计某任务尚未清理的保留 Worktree 数量。 */
  countRetainedWorktrees(taskId: string): number {
    return this.listRuns(taskId).filter((r) => r.worktreeId && r.worktreeCleaned === false).length;
  }

  /** 单次调度扫描：推进到期任务并防止休眠漏跑风暴。 */
  async tick(now = Date.now()): Promise<void> {
    const tasks = this.listTasks();
    const dispatches: Promise<unknown>[] = [];
    // Bot 任务仅由持锁进程扫描，独立队列损坏不能拖垮普通自动化。
    if (this.holdsLock && this.tickBots)
      dispatches.push(this.tickBots(now).catch(() => console.warn('[cron] BOT_SCHEDULER_FAILED')));
    for (const task of tasks) {
      if (!task.enabled || task.nextRunAt === undefined) continue;
      if (task.nextRunAt > now) continue;
      if (task.schedule.kind === 'once' && now - task.nextRunAt > 60_000) {
        this.appendRunRecord({
          runId: `run_${randomBytes(4).toString('hex')}`,
          taskId: task.id,
          trigger: 'schedule',
          status: 'missed',
          startedAt: now,
          finishedAt: now,
          error: 'One-time schedule missed while host was offline',
        });
        this.updateTask(task.id, { enabled: false });
        continue;
      }
      // 先推进到下一个未来时刻，绝不堆积补跑。
      const next = computeNextRunAt(task.schedule, now, {
        taskId: task.id,
        timezone: task.timezone,
      });
      withFileLockSync(this.tasksFile, () => {
        const all = this.listTasks();
        const idx = all.findIndex((t) => t.id === task.id);
        if (idx >= 0) {
          all[idx] = {
            ...all[idx]!,
            updatedAt: now,
            enabled: task.schedule.kind === 'once' ? false : all[idx]!.enabled,
            ...(next !== undefined ? { nextRunAt: next } : { nextRunAt: undefined }),
          };
          this.writeTasksLocked(all);
        }
      });
      // 并行派发：长跑任务不得阻塞其他到期任务的调度、记录与下一轮扫描。
      dispatches.push(
        this.dispatchRun(task, 'schedule', now).catch((e) => console.warn('[cron]', task.id, e)),
      );
    }
    if (dispatches.length > 0) await Promise.all(dispatches);
  }

  /** 手动试跑独立于计划状态；任务已在运行时返回 `duplicate`。 */
  async runNow(
    taskId: string,
    now = Date.now(),
  ): Promise<{
    readonly status: 'started' | 'duplicate' | 'worktree_limit';
    readonly run?: AutomationRunRecord;
  }> {
    const task = this.listTasks().find((t) => t.id === taskId);
    if (!task) throw new Error(`Automation task not found: ${taskId}`);
    const hasLiveCrossProcessRun = this.listRuns(taskId).some(
      (r) =>
        (r.status === 'queued' || r.status === 'running') &&
        r.ownerPid !== undefined &&
        isPidAlive(r.ownerPid),
    );
    if (this.activeTaskIds.has(taskId) || hasLiveCrossProcessRun) {
      return { status: 'duplicate' };
    }
    if (
      task.isolation === 'worktree' &&
      this.countRetainedWorktrees(taskId) >= MAX_RETAINED_AUTOMATION_WORKTREES
    ) {
      return { status: 'worktree_limit' };
    }
    const run = await this.dispatchRun(task, 'manual', now);
    return { status: 'started', run };
  }

  private async dispatchRun(
    task: AutomationTask,
    trigger: 'schedule' | 'manual',
    now: number,
  ): Promise<AutomationRunRecord> {
    if (this.activeTaskIds.has(task.id)) {
      const skipped: AutomationRunRecord = {
        runId: `run_${randomBytes(4).toString('hex')}`,
        taskId: task.id,
        trigger,
        status: 'skipped_overlap',
        startedAt: now,
        finishedAt: now,
      };
      this.appendRunRecord(skipped);
      return skipped;
    }
    if (
      task.isolation === 'worktree' &&
      this.countRetainedWorktrees(task.id) >= MAX_RETAINED_AUTOMATION_WORKTREES
    ) {
      const blocked: AutomationRunRecord = {
        runId: `run_${randomBytes(4).toString('hex')}`,
        taskId: task.id,
        trigger,
        status: 'failed',
        startedAt: now,
        finishedAt: now,
        error: `Retained worktree limit (${MAX_RETAINED_AUTOMATION_WORKTREES}) reached; clean up before next run`,
      };
      this.appendRunRecord(blocked);
      return blocked;
    }

    this.activeTaskIds.add(task.id);
    const run: AutomationRunRecord = {
      runId: `run_${randomBytes(4).toString('hex')}`,
      taskId: task.id,
      trigger,
      status: 'running',
      startedAt: now,
      ownerHostId: this.hostId,
      ownerPid: process.pid,
      fencingToken: this.fencingToken,
      leaseUpdatedAt: now,
    };
    this.appendRunRecord(run);
    await this.logger
      ?.recordAudit({
        level: 'info',
        domain: 'host.automation',
        event: 'automation.triggered',
        sessionId: task.id,
        fields: {
          automationTaskId: task.id,
          automationRunId: run.runId,
          automationTrigger: trigger,
          automationIsolation: task.isolation,
        },
      })
      .catch(() => {});

    try {
      let finished: AutomationRunRecord;
      try {
        if (!this.executor) throw new Error('Automation task executor is unavailable');
        const output = await this.executor({
          task,
          run,
          deniedTools: AUTOMATION_DENIED_TOOLS,
        });
        finished = { ...output, ...run, status: 'completed', finishedAt: Date.now() };
      } catch (err) {
        finished = {
          ...run,
          status: 'failed',
          finishedAt: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
      this.appendRunRecord(finished);
      const auditFinished = (event: 'automation.completed' | 'automation.failed') =>
        this.logger
          ?.recordAudit({
            level: finished.status === 'completed' ? 'info' : 'warn',
            domain: 'host.automation',
            event,
            sessionId: finished.sessionId ?? task.id,
            fields: {
              automationTaskId: task.id,
              automationRunId: run.runId,
              status: finished.status,
              worktreeCleaned: Boolean(finished.worktreeCleaned),
            },
          })
          .catch(() => {});
      await (finished.status === 'completed'
        ? auditFinished('automation.completed')
        : auditFinished('automation.failed'));
      return finished;
    } finally {
      this.activeTaskIds.delete(task.id);
    }
  }
}
