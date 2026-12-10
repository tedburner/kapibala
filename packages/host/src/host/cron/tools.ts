import { type Tool, defineTool } from '@kiturone/kapibala';
import type { CronService } from './service.js';
import type { AutomationTaskMode, CronSchedule } from './types.js';

/**
 * 创建内置自动化管理工具集（`cron_create`、`cron_list`、`cron_delete`）。
 *
 * 权限约束：
 * - `cron_create` / `cron_delete` 在 `PermissionPolicy` 中强制 `ask`（不走 Auto 或缓存放行）；
 * - 定时任务执行轮次内由权限层注入 `deny` 屏蔽 `cron_create` / `cron_delete` / `watch_start` 并向子代理继承。
 */
export function createCronTools(service: CronService): Tool[] {
  const list = defineTool<Record<string, unknown>, unknown>({
    name: 'cron_list',
    description: 'List all configured local scheduled automation tasks and their next run times.',
    metadata: { source: 'builtin', permissions: ['fs:read'], readOnlyHint: true },
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { tasks: service.listTasks() };
    },
  });

  const create = defineTool<
    {
      name: string;
      prompt: string;
      schedule: CronSchedule;
      workspaceRoot?: string;
      timezone?: string;
      mode?: AutomationTaskMode;
      isolation?: 'none' | 'worktree';
    },
    unknown
  >({
    name: 'cron_create',
    description:
      'Create a local scheduled automation task. Defaults to Approval mode and git worktree isolation.',
    metadata: { source: 'builtin', dangerous: true, readOnlyHint: false },
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short human-readable task name.' },
        prompt: { type: 'string', description: 'Prompt executed when the schedule fires.' },
        schedule: {
          type: 'object',
          description: 'CronSchedule object (manual/once/hourly/daily/weekly/cron).',
        },
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root; defaults to current workspace.',
        },
        timezone: { type: 'string', description: 'Optional IANA timezone.' },
        mode: { type: 'string', enum: ['Approval', 'Plan', 'Auto'] },
        isolation: { type: 'string', enum: ['none', 'worktree'] },
      },
      required: ['name', 'prompt', 'schedule'],
    },
    async execute(input, ctx) {
      const task = service.createTask({
        name: input.name,
        prompt: input.prompt,
        schedule: input.schedule,
        workspaceRoot: input.workspaceRoot ?? ctx.workspaceRoot ?? ctx.rootDir,
        timezone: input.timezone,
        mode: input.mode,
        isolation: input.isolation,
      });
      return { task };
    },
  });

  const remove = defineTool<{ id: string }, unknown>({
    name: 'cron_delete',
    description: 'Delete a local scheduled automation task by its id (auto_<8hex>).',
    metadata: { source: 'builtin', dangerous: true, readOnlyHint: false },
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Automation task id to delete.' },
      },
      required: ['id'],
    },
    async execute(input) {
      return { deleted: service.deleteTask(input.id) };
    },
  });

  return [list, create, remove];
}
