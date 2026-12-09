import {
  type CronSchedule,
  getSharedCronRuntime,
  parseCronExpression,
} from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandDefinition } from './catalog.js';
import type { CommandHandler } from './dispatcher.js';

/** `/cron` 斜杠命令的目录定义（供 CLI REPL 与桌面共享装配）。 */
export const CRON_COMMAND_DEFINITION: CommandDefinition = {
  name: 'cron',
  interactionLevel: 'none',
  rawTail: true,
  usage:
    '/cron [list | create <name> <cron5> <prompt> | run <id> | pause <id> | resume <id> | delete <id> | history [id]]',
  description: '管理本地定时自动化任务（列表 / 创建 / 立即试跑 / 启停 / 删除 / 历史）',
  group: 'session',
  mutates: (args) => {
    const sub = (args[0] ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    return !['', 'list', 'history'].includes(sub);
  },
  validate: () => undefined,
};

function formatTime(ts?: number): string {
  return ts ? new Date(ts).toLocaleString() : '—';
}

/** `/cron` 命令处理器：直接操作用户全局 `~/.kapibala/cron/` 调度存储。 */
export const cronCommand: CommandHandler = async (args, context) => {
  const raw = (args[0] ?? '').trim();
  const tokens = raw ? raw.split(/\s+/) : [];
  const sub = (tokens[0] ?? 'list').toLowerCase();
  const { service } = getSharedCronRuntime({ homeDirectory: context.homeDir });
  const output = resolveCommandOutput(context);
  const out = (line: string) => output.log(line);

  if (sub === 'list') {
    const tasks = service.listTasks();
    if (tasks.length === 0) {
      out('暂无定时自动化任务。使用 /cron create <名称> "<5段cron>" <提示词> 创建。');
      return;
    }
    for (const t of tasks) {
      const status = t.enabled ? '启用' : '暂停';
      out(`${t.id} [${status}] ${t.name} | mode=${t.mode} | next=${formatTime(t.nextRunAt)}`);
    }
    return;
  }

  if (sub === 'history') {
    const taskId = tokens[1];
    const runs = service.listRuns(taskId).slice(0, 20);
    if (runs.length === 0) {
      out('暂无运行历史记录。');
      return;
    }
    for (const r of runs) {
      out(
        `${r.runId} task=${r.taskId} [${r.status}] trigger=${r.trigger} at=${formatTime(r.startedAt)}`,
      );
    }
    return;
  }

  if (sub === 'pause' || sub === 'resume') {
    const id = tokens[1];
    if (!id) {
      out(`用法: /cron ${sub} <taskId>`);
      return;
    }
    const updated = service.updateTask(id, { enabled: sub === 'resume' });
    out(`已${sub === 'resume' ? '恢复' : '暂停'}定时任务 ${updated.id}（${updated.name}）。`);
    return;
  }

  if (sub === 'delete') {
    const id = tokens[1];
    if (!id) {
      out('用法: /cron delete <taskId>');
      return;
    }
    const removed = service.deleteTask(id);
    out(removed ? `已删除定时任务 ${id}。` : `未找到定时任务 ${id}。`);
    return;
  }

  if (sub === 'run') {
    const id = tokens[1];
    if (!id) {
      out('用法: /cron run <taskId>');
      return;
    }
    const res = await service.runNow(id);
    if (res.status === 'duplicate') {
      out(`定时任务 ${id} 正在运行中，已跳过重复触发（duplicate）。`);
    } else if (res.status === 'worktree_limit') {
      out(`定时任务 ${id} 已达未清理 Worktree 上限，请先清理后再试跑。`);
    } else {
      out(
        `已触发立即试跑 ${id}（runId=${res.run?.runId ?? 'unknown'}，status=${res.run?.status ?? 'started'}）。`,
      );
    }
    return;
  }

  if (sub === 'create') {
    const match = /^create\s+(\S+)\s+"([^"]+)"\s+(.+)$/.exec(raw);
    if (!match) {
      out('用法: /cron create <名称> "<5段cron，如 0 9 * * *>" <提示词>');
      return;
    }
    const [, name, expr, prompt] = match;
    parseCronExpression(expr!);
    const schedule: CronSchedule = { kind: 'cron', expression: expr! };
    const task = service.createTask({
      name: name!,
      workspaceRoot: context.session.workspaceRoot,
      prompt: prompt!.trim(),
      schedule,
    });
    out(
      `已创建定时任务 ${task.id}（${task.name}，mode=${task.mode}，next=${formatTime(task.nextRunAt)}）。`,
    );
    return;
  }

  out(`未知子命令: ${sub}。用法: ${CRON_COMMAND_DEFINITION.usage}`);
};
