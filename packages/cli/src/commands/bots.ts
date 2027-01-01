import { randomUUID } from 'node:crypto';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandDefinition } from './catalog.js';
import type { CommandHandler } from './dispatcher.js';

const usage =
  '/bots list | templates | create <slug> <模板或 JSON> | import <slug> <JSON> | preview <JSON> | get|export|feed|inbox|proposals|runs <slug> | edit <slug> <修订> <JSON> | start|pause|archive|grant|revoke <slug> <修订> | home|task|patrol <slug> <提示> | cancel <slug> <触发 ID> | dismiss <slug> <条目> <摘要> | apply|reject|revert <slug> <提议>';
/** 本机 Bot 命令保留 JSON 和提示中的空白。 */
export const BOTS_COMMAND_DEFINITION: CommandDefinition = {
  name: 'bots',
  interactionLevel: 'none',
  group: 'session',
  rawTail: true,
  usage: `${usage} | schedules <slug> | schedule <slug> <JSON> | reschedule <slug> <任务 ID> <修订> <JSON> | unschedule <slug> <任务 ID> <修订> | test <slug> <任务 ID> | draft <slug> <条目> <摘要> <看板 ID> | boards | boards-preview | boards-import <摘要> | rebind|claim <slug> <卡片 ID> <更新时间>`,
  description: '管理本机 Bot，授权当前项目，发起任务并审核提议',
  mutates: (args) =>
    ![
      '',
      'help',
      'list',
      'templates',
      'preview',
      'get',
      'export',
      'feed',
      'inbox',
      'proposals',
      'runs',
      'schedules',
      'boards',
      'boards-preview',
    ].includes((args[0] ?? '').trim().split(/\s+/)[0] ?? ''),
  validate: () => undefined,
};
function parse(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    throw Error('BOT_JSON_INVALID');
  }
}
/** 按本机上下文解析真实项目，禁止提示正文提供运行身份或来源。 */
export const botsCommand: CommandHandler = async (args, ctx) => {
  const print = (v: unknown) => {
    resolveCommandOutput(ctx).log(JSON.stringify(v));
  };
  let rest = (args[0] ?? '').trim();
  const next = () => {
    const token = rest.match(/^\S+/)?.[0] ?? '';
    rest = rest.slice(token.length).trimStart();
    return token;
  };
  const action = next() || 'list';
  if (action === 'help') {
    resolveCommandOutput(ctx).log(BOTS_COMMAND_DEFINITION.usage);
    return;
  }
  const runtime = ctx.bots?.();
  if (!runtime) throw Error('BOT_LOCAL_ONLY');
  const { profiles } = runtime;
  const op = randomUUID();
  const project = () => {
    if (!ctx.projectRoot) throw Error('BOT_PROJECT_DENIED');
    return runtime.projectKey(ctx.projectRoot);
  };
  if (action === 'boards') return print(runtime.boards.list(project()));
  if (action === 'boards-preview') return print(runtime.boards.preview(project()));
  if (action === 'boards-import') return print(runtime.boards.importShared(op, project(), rest));
  if (action === 'list')
    return print(
      profiles.list().map(({ name, slug, status, profileRevision }) => ({
        name,
        slug,
        status,
        profileRevision,
      })),
    );
  if (action === 'templates') return print(profiles.templates());
  if (action === 'preview') return print(profiles.preview(parse(rest)));
  const slug = next();
  if (action === 'create') {
    const draft = profiles.templates().find((t) => t.slug === rest) ?? parse(rest);
    if (!draft || typeof draft !== 'object' || Array.isArray(draft))
      throw Error('BOT_CONFIG_INVALID');
    return print(await runtime.createProfile(op, { ...draft, slug }));
  }
  if (action === 'import') return print(profiles.import(op, slug, parse(rest)));
  const p = profiles.list().find((x) => x.slug === slug);
  if (!p) throw Error('BOT_NOT_FOUND');
  const id = p.botId;
  switch (action) {
    case 'claim':
      return print(await runtime.claimBoard(op, project(), next(), Number(rest), id));
    case 'rebind':
      return print(runtime.boards.rebind(op, project(), next(), Number(rest), id));
    case 'get':
      return print({ ...p, soul: profiles.soul(id) });
    case 'export':
      return print(profiles.export(id));
    case 'edit':
      return print(await runtime.editProfile(op, id, Number(next()), parse(rest)));
    case 'start':
      return print(await runtime.activate(op, id, Number(rest)));
    case 'pause':
    case 'archive':
      return print(
        profiles.setStatus(op, id, Number(rest), action === 'pause' ? 'paused' : 'archived'),
      );
    case 'grant':
    case 'revoke': {
      const key = project();
      const keys = new Set(p.allowedProjectKeys);
      if (action === 'grant') keys.add(key);
      else keys.delete(key);
      return print(
        await runtime.editProfile(op, id, Number(rest), { allowedProjectKeys: [...keys] }),
      );
    }
    case 'home':
    case 'task':
    case 'patrol':
      return print(
        await runtime.manual({
          botId: id,
          action,
          operationId: op,
          surface: 'cli',
          prompt: rest,
          projectKey: action === 'home' ? undefined : project(),
        }),
      );
    case 'feed':
      return print(runtime.feed(id));
    case 'runs':
      return print(runtime.router.list(id));
    case 'schedules':
      return print(runtime.schedules.list(id).map(({ workspaceRoot, ...task }) => task));
    case 'schedule':
    case 'reschedule': {
      const current =
        action === 'reschedule' ? { id: next(), revision: Number(next()) } : undefined;
      const draft = parse(rest);
      if (
        !draft ||
        typeof draft !== 'object' ||
        Object.keys(draft).some((k) => !['name', 'prompt', 'expression', 'enabled'].includes(k))
      )
        throw Error('BOT_SCHEDULE_INVALID');
      const { workspaceRoot, ...saved } = runtime.schedules.save(
        op,
        id,
        { ...draft, projectKey: project() },
        current,
      );
      return print(saved);
    }
    case 'unschedule':
      return print(runtime.schedules.remove(op, id, next(), Number(rest)));
    case 'test':
      return print(await runtime.testSchedule(id, rest, op));
    case 'cancel':
      return print(runtime.cancel(op, id, rest));
    case 'inbox':
      return print(runtime.inbox.list(id));
    case 'dismiss':
      return print(runtime.inbox.dismiss(op, id, next(), rest));
    case 'draft':
      return print(runtime.inbox.acceptDraft(op, id, next(), next(), rest));
    case 'proposals':
      return print(runtime.memory.list(id));
    case 'apply':
    case 'reject':
      return print(runtime.memory.resolve(op, id, rest, action));
    case 'revert':
      return print(runtime.memory.revert(op, id, rest));
    default:
      throw Error(usage);
  }
};
