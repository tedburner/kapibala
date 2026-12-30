import { type BotRequests, botRequests, botResults } from '../../protocol/bots.js';
import type { JsonValue } from '../../protocol/types.js';
import { isJsonData, matchesSchema } from '../../protocol/validate.js';
import type { BotRuntime } from './runtime.js';

type Request = {
  [K in keyof BotRequests]: { method: K; params: BotRequests[K] };
}[keyof BotRequests];
function page<T>(items: readonly T[], p: { offset?: number; limit?: number }) {
  const offset = p.offset ?? 0;
  const result: T[] = [];
  let size = 0;
  for (const item of items.slice(offset, offset + (p.limit ?? 25))) {
    const bytes = Buffer.byteLength(JSON.stringify(item));
    if (size + bytes > 800000) break;
    size += bytes;
    result.push(item);
  }
  if (!result.length && offset < items.length) throw Error('RESOURCE_LIMIT');
  return { items: result, more: offset + result.length < items.length };
}
function profile(runtime: BotRuntime, p: ReturnType<BotRuntime['profiles']['get']>) {
  return {
    botId: p.botId,
    slug: p.slug,
    name: p.name,
    description: p.description,
    status: p.status,
    profileRevision: p.profileRevision,
    memoryEpoch: p.memoryEpoch,
    soul: runtime.profiles.soul(p.botId),
    allowedProjectKeys: p.allowedProjectKeys,
    baseAgentId: p.baseAgentId,
    modelProfileId: p.modelProfileId,
    effort: p.effort,
    skillIds: p.skillIds,
    allowedTools: p.allowedTools,
    deniedTools: p.deniedTools,
    maxMode: p.maxMode,
    dailyBudget: p.dailyBudget,
    homeSessionId: p.homeSessionId,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}
function schedule(t: ReturnType<BotRuntime['schedules']['save']>) {
  if (t.schedule.kind !== 'cron') throw Error('BOT_SCHEDULE_INVALID');
  return {
    id: t.id,
    name: t.name,
    revision: t.revision,
    projectKey: t.projectKey,
    prompt: t.prompt,
    expression: t.schedule.expression,
    enabled: t.enabled,
    nextRunAt: t.nextRunAt,
    suspendedByBot: t.suspendedByBot,
  };
}

/** 本地传输完成身份与能力检查后复用此入口，参数与出站对象仍按白名单校验。 */
export async function callBot(
  runtime: BotRuntime,
  method: string,
  params: unknown,
  surface: 'cli' | 'desktop',
): Promise<JsonValue> {
  if (!Object.hasOwn(botRequests, method)) throw Error('METHOD_NOT_FOUND');
  const key = method as keyof BotRequests;
  if (!isJsonData(params) || !matchesSchema(params, botRequests[key]))
    throw Error('INVALID_PARAMS');
  const value = await dispatch(runtime, { method, params } as Request, surface);
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized) > 900000) throw Error('RESOURCE_LIMIT');
  const clean = JSON.parse(serialized);
  if (!isJsonData(clean) || !matchesSchema(clean, botResults[key])) throw Error('INTERNAL_ERROR');
  return clean;
}
async function dispatch(r: BotRuntime, { method, params: p }: Request, surface: 'cli' | 'desktop') {
  const { profiles, boards, schedules, memory, inbox } = r;
  switch (method) {
    case 'bots/list':
      return page(
        profiles.list().map(({ botId, slug, name, status, profileRevision, memoryEpoch }) => ({
          botId,
          slug,
          name,
          status,
          profileRevision,
          memoryEpoch,
        })),
        p,
      );
    case 'bots/get':
      return profile(r, profiles.get(p.botId));
    case 'bots/create':
      return profile(r, await r.createProfile(p.operationId, p.draft));
    case 'bots/update':
      return profile(r, await r.editProfile(p.operationId, p.botId, p.revision, p.patch));
    case 'bots/setStatus':
      return profile(
        r,
        p.status === 'active'
          ? await r.activate(p.operationId, p.botId, p.revision)
          : profiles.setStatus(p.operationId, p.botId, p.revision, p.status),
      );
    case 'bots/templates':
      return { items: profiles.templates() };
    case 'bots/export':
      return profiles.export(p.botId);
    case 'bots/importPreview':
      return profiles.preview(p.template);
    case 'bots/import':
      return profile(r, profiles.import(p.operationId, p.slug, p.template));
    case 'bots/homeSession':
      return { sessionId: profiles.get(p.botId).homeSessionId };
    case 'bots/homeFeed':
      return page(r.feed(p.botId).reverse(), p);
    case 'bots/trigger':
      return p.action === 'cron_test'
        ? r.testSchedule(p.botId, p.taskId, p.operationId, surface)
        : r.manual({ ...p, surface });
    case 'bots/triggers/list':
      return page(r.router.list(p.botId).reverse(), p);
    case 'bots/triggers/cancel':
      return r.cancel(p.operationId, p.botId, p.triggerId);
    case 'bots/schedules/list':
      return page(schedules.list(p.botId).map(schedule), p);
    case 'bots/schedules/save':
      return schedule(schedules.save(p.operationId, p.botId, p.draft, p.current));
    case 'bots/schedules/remove':
      return schedules.remove(p.operationId, p.botId, p.taskId, p.revision);
    case 'bots/channels/bind': {
      const b = r.channels.bind(p.operationId, p.botId, p.revision, {
        channel: p.channel,
        chatId: p.chatId,
        threadId: p.threadId,
        targetProjectKey: p.targetProjectKey,
        mode: p.mode,
        allowNonOwnerReadonly: p.allowNonOwnerReadonly,
      });
      return {
        bindingId: b.bindingId,
        channel: b.channel,
        chatId: b.chatId,
        ...(b.threadId ? { threadId: b.threadId } : {}),
        targetProjectKey: b.targetProjectKey,
        mode: b.mode,
        allowNonOwnerReadonly: b.allowNonOwnerReadonly,
        bindingRevision: b.bindingRevision,
        enabled: b.enabled,
      };
    }
    case 'bots/channels/unbind':
      return r.channels.unbind(p.operationId, p.botId, p.revision, p.bindingId);
    case 'bots/inbox/list':
      return page(
        inbox
          .list(p.botId)
          .map(
            ({
              itemId,
              projectKey,
              contentDigest,
              kind,
              title,
              summary,
              status,
              observationCount,
              linkedCardId,
              updatedAt,
            }) => ({
              itemId,
              projectKey,
              contentDigest,
              kind,
              title,
              summary,
              status,
              observationCount,
              linkedCardId,
              updatedAt,
            }),
          ),
        p,
      );
    case 'bots/inbox/dismiss':
      return inbox.dismiss(p.operationId, p.botId, p.itemId, p.contentDigest);
    case 'bots/inbox/acceptToBoard':
      return p.action === 'start'
        ? r.acceptInboxAndStart(p.operationId, p.botId, p.itemId, p.contentDigest, p.boardId)
        : inbox.acceptDraft(p.operationId, p.botId, p.itemId, p.contentDigest, p.boardId);
    case 'bots/memory/list':
      return { markdown: memory.read(p.botId, p.projectKey) };
    case 'bots/memory/proposals':
      return page(
        memory
          .list(p.botId)
          .map(
            ({
              proposalId,
              scope,
              targetFile,
              proposedMarkdown,
              rationale,
              status,
              createdAt,
            }) => ({
              proposalId,
              projectKey: scope === 'bot_global' ? undefined : scope.projectKey,
              targetFile,
              proposedMarkdown,
              rationale,
              status,
              createdAt,
            }),
          ),
        p,
      );
    case 'bots/memory/resolveProposal':
      return {
        proposalId: memory.resolve(p.operationId, p.botId, p.proposalId, p.decision, p.edited),
      };
    case 'bots/memory/revert':
      return { proposalId: memory.revert(p.operationId, p.botId, p.proposalId) };
    case 'boards/get':
      return { items: boards.list(p.projectKey) };
    case 'boards/importPreview':
      return boards.preview(p.projectKey);
    case 'boards/import':
      return boards.importShared(p.operationId, p.projectKey, p.digest);
    case 'boards/rebind':
      return boards.rebind(p.operationId, p.projectKey, p.cardId, p.updatedAt, p.botId);
    case 'boards/claim':
      return r.claimBoard(p.operationId, p.projectKey, p.cardId, p.updatedAt, p.botId);
  }
}
