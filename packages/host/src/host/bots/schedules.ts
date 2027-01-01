import { randomUUID } from 'node:crypto';
import { computeNextRunAt } from '../cron/schedule.js';
import { sameWorkspaceRoot } from './boards.js';
import { loadBot } from './identity.js';
import type { BotStore, BotTransaction } from './store.js';
import type { BotRequest, BotTriggerRouter } from './trigger-router.js';
import type { BotSchedule, BotStatus } from './types.js';

type Patrol = BotSchedule & { projectKey: string };
type Draft = {
  name: string;
  projectKey: string;
  prompt: string;
  expression: string;
  enabled: boolean;
};
const file = 'schedules.json';
function read(tx: BotTransaction): Patrol[] {
  return JSON.parse(tx.read(file) ?? '[]');
}
function next(task: BotSchedule, now: number) {
  const result = computeNextRunAt(task.schedule, now, { taskId: task.id, timezone: task.timezone });
  if (result === undefined) throw Error('BOT_SCHEDULE_INVALID');
  return result;
}

/** 生命周期只改调度挂起位，用户设置和修订保持独立。恢复时跳过停用期间的节拍。 */
export function suspendSchedules(
  tx: BotTransaction,
  botId: string,
  status: BotStatus,
  now: number,
) {
  const all = read(tx);
  if (!all.some((x) => x.botId === botId)) return;
  tx.write(
    file,
    JSON.stringify(
      all.map((t) =>
        t.botId !== botId
          ? t
          : {
              ...t,
              suspendedByBot: status !== 'active',
              nextRunAt:
                t.enabled && (!t.nextRunAt || t.nextRunAt <= now) ? next(t, now) : t.nextRunAt,
            },
      ),
    ),
  );
}

/** Bot 只读计划与普通 Cron 分文件。任务修订同时约束排队、执行及试跑。 */
export class BotSchedules {
  constructor(
    private readonly store: BotStore,
    private readonly router: BotTriggerRouter,
    private readonly root: (key: string) => string | undefined,
  ) {}
  list(botId: string) {
    return this.store.transact((tx) => {
      loadBot(tx, botId);
      return read(tx).filter((t) => t.botId === botId);
    });
  }
  save(operationId: string, botId: string, d: Draft, current?: { id: string; revision: number }) {
    const id = this.store.change(operationId, { kind: 'schedule', botId, d, current }, (tx) => {
      const p = loadBot(tx, botId);
      const workspaceRoot = this.root(d.projectKey);
      if (!workspaceRoot || !p.allowedProjectKeys.includes(d.projectKey) || p.status === 'archived')
        throw Error('BOT_PROJECT_DENIED');
      if (
        typeof d.name !== 'string' ||
        typeof d.prompt !== 'string' ||
        typeof d.expression !== 'string' ||
        !d.name.trim() ||
        d.name.length > 128 ||
        !d.prompt.trim() ||
        Buffer.byteLength(d.prompt) > 256000 ||
        typeof d.enabled !== 'boolean' ||
        !d.expression.trim() ||
        d.expression.length > 256
      )
        throw Error('BOT_SCHEDULE_INVALID');
      const all = read(tx);
      const old = current ? all.find((x) => x.id === current.id && x.botId === botId) : undefined;
      if (current && (!old || old.revision !== current.revision))
        throw Error('BOT_REVISION_CONFLICT');
      const now = Date.now();
      const task: Patrol = {
        id: old?.id ?? randomUUID(),
        botId,
        name: d.name,
        workspaceRoot,
        projectKey: d.projectKey,
        prompt: d.prompt,
        schedule: { kind: 'cron', expression: d.expression },
        enabled: d.enabled,
        patrolMode: true,
        mode: 'Plan',
        isolation: 'none',
        timeoutMs: 600000,
        suspendedByBot: p.status !== 'active',
        revision: (old?.revision ?? 0) + 1,
        createdAt: old?.createdAt ?? now,
        updatedAt: now,
      };
      const nextRunAt = next(task, now);
      tx.write(
        file,
        JSON.stringify([
          ...all.filter((x) => x !== old),
          { ...task, nextRunAt: d.enabled ? nextRunAt : undefined },
        ]),
      );
      return task.id;
    });
    const task = this.list(botId).find((t) => t.id === id);
    if (!task) throw Error('BOT_SCHEDULE_NOT_FOUND');
    return task;
  }
  remove(op: string, botId: string, id: string, revision: number) {
    return this.store.change(op, { kind: 'removeSchedule', botId, id, revision }, (tx) => {
      loadBot(tx, botId);
      const all = read(tx);
      const old = all.find((x) => x.id === id && x.botId === botId);
      if (!old || old.revision !== revision) throw Error('BOT_REVISION_CONFLICT');
      tx.write(file, JSON.stringify(all.filter((x) => x !== old)));
      return { id };
    });
  }
  permits(tx: BotTransaction, r: BotRequest) {
    const s = r.source;
    if (
      s.kind !== 'cron' &&
      (s.kind !== 'manual' || s.action !== 'cron_test' || s.actor !== 'owner')
    )
      return false;
    const t = read(tx).find((x) => x.id === s.taskId && x.botId === r.botId);
    const root = t ? this.root(t.projectKey) : undefined;
    return (
      !!t &&
      !!root &&
      t.enabled &&
      !t.suspendedByBot &&
      t.patrolMode &&
      t.mode === 'Plan' &&
      t.revision === s.scheduleRevision &&
      r.prompt === t.prompt &&
      r.targetProjectKey === t.projectKey &&
      sameWorkspaceRoot(root, t.workspaceRoot) &&
      (s.kind !== 'cron' || s.readOnlyPatrol)
    );
  }
  trial(botId: string, id: string, operationId: string, surface: 'desktop' | 'cli') {
    const t = this.list(botId).find((x) => x.id === id);
    if (!t?.enabled || t.suspendedByBot) throw Error('BOT_SCHEDULE_DISABLED');
    return this.router.admit({
      botId,
      prompt: t.prompt,
      targetProjectKey: t.projectKey,
      source: {
        kind: 'manual',
        surface,
        actor: 'owner',
        action: 'cron_test',
        operationId,
        taskId: id,
        scheduleRevision: t.revision,
      },
    });
  }
  /** 先持久化原始到期时间对应的触发意图，再推进到未来。两步由同一恢复日志保护。 */
  enqueueDue(now: number) {
    return this.store.transact((tx) => {
      const all = read(tx);
      const ready = new Set<string>();
      let changed = false;
      for (const [i, t] of all.entries()) {
        if (!t.enabled || t.nextRunAt === undefined || t.nextRunAt > now) continue;
        const botId = t.botId;
        if (!t.suspendedByBot) {
          try {
            this.router.admit(
              {
                botId,
                prompt: t.prompt,
                targetProjectKey: t.projectKey,
                source: {
                  kind: 'cron',
                  taskId: t.id,
                  scheduledFireTime: t.nextRunAt,
                  runId: randomUUID(),
                  readOnlyPatrol: true,
                  scheduleRevision: t.revision,
                },
              },
              tx,
            );
            ready.add(botId);
          } catch (e) {
            if (!(e instanceof Error)) throw e;
            if (e.message === 'BOT_QUEUE_FULL') continue;
            if (e.message !== 'BOT_ACCESS_DENIED') throw e;
          }
        }
        all[i] = { ...t, nextRunAt: next(t, now) };
        changed = true;
      }
      if (changed) tx.write(file, JSON.stringify(all));
      return [...ready];
    });
  }
}
