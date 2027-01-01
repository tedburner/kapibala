import type { BotRuntime } from '@kiturone/kapibala-host/internal';
import type { z } from 'zod';
import type { botParams, botResult } from '../shared/bots-contracts.js';

type View = z.infer<typeof botResult>;
/** 只接受主进程已验真的工作区，所有外键按当前项目复核。返回前重新检查项目授权。 */
export async function desktopBots(
  r: BotRuntime,
  root: string,
  a: z.infer<typeof botParams>['action'],
): Promise<View> {
  const key = r.projectKey(root);
  const { profiles, inbox, memory, schedules } = r;
  let selected = 'botId' in a ? a.botId : undefined;
  let result: View['result'];
  let exportedJson: string | undefined;
  const ensure = (yes: boolean) => {
    if (!yes) throw Error('BOT_PROJECT_DENIED');
  };
  const task = (id: string, taskId: string) =>
    ensure(schedules.list(id).some((x) => x.projectKey === key && x.id === taskId));
  if (selected) ensure(profiles.get(selected).allowedProjectKeys.includes(key));
  const item = (id: string, itemId: string) =>
    ensure(inbox.list(id).some((x) => x.projectKey === key && x.itemId === itemId));
  const run = (out: { status: string; text?: string; errorCode?: string }) => {
    result = {
      status: out.status,
      text: out.text?.slice(0, 32000) ?? '',
      errorCode: out.errorCode,
    };
  };
  switch (a.type) {
    case 'read':
      break;
    case 'create': {
      const { type, operationId, ...draft } = a;
      selected = (await r.createProfile(operationId, { ...draft, allowedProjectKeys: [key] }))
        .botId;
      break;
    }
    case 'edit':
      await r.editProfile(a.operationId, a.botId, a.revision, {
        name: a.name,
        soul: a.soul,
        maxMode: a.maxMode,
      });
      break;
    case 'status':
      if (a.status === 'active') await r.activate(a.operationId, a.botId, a.revision);
      else profiles.setStatus(a.operationId, a.botId, a.revision, a.status);
      break;
    case 'trigger':
      run(
        await r.manual({
          botId: a.botId,
          action: a.role,
          prompt: a.prompt,
          operationId: a.operationId,
          surface: 'desktop',
          projectKey: a.role === 'home' ? undefined : key,
        }),
      );
      break;
    case 'dismiss':
      item(a.botId, a.itemId);
      inbox.dismiss(a.operationId, a.botId, a.itemId, a.digest);
      break;
    case 'draft':
      item(a.botId, a.itemId);
      inbox.acceptDraft(a.operationId, a.botId, a.itemId, a.digest, a.boardId);
      break;
    case 'draftAndStart': {
      item(a.botId, a.itemId);
      const out = await r.acceptInboxAndStart(
        a.operationId,
        a.botId,
        a.itemId,
        a.digest,
        a.boardId,
      );
      result = { status: out.triggerId ? 'started' : 'draft', text: out.cardId };
      break;
    }
    case 'bindChannel':
      r.channels.bind(a.operationId, a.botId, a.revision, {
        channel: a.channel,
        chatId: a.chatId,
        threadId: a.threadId,
        targetProjectKey: key,
        mode: a.mode,
        allowNonOwnerReadonly: a.allowNonOwnerReadonly,
      });
      break;
    case 'unbindChannel':
      r.channels.unbind(a.operationId, a.botId, a.revision, a.bindingId);
      break;
    case 'export':
      exportedJson = JSON.stringify(profiles.export(a.botId), null, 2);
      break;
    case 'import': {
      const parsed = JSON.parse(a.templateJson) as unknown;
      const imported = profiles.import(a.operationId, a.slug, parsed);
      // 刚导入的 Bot 保持暂停且空项目白名单，不自动授予当前项目权限
      result = { status: 'imported', text: `已导入（暂停状态，无项目授权）：${imported.slug}` };
      break;
    }
    case 'claim':
      run(await r.claimBoard(a.operationId, key, a.cardId, a.updatedAt, a.botId));
      break;
    case 'proposal':
      ensure(
        memory
          .list(a.botId)
          .some(
            (x) =>
              x.proposalId === a.proposalId &&
              x.scope !== 'bot_global' &&
              x.scope.projectKey === key,
          ),
      );
      if (a.decision === 'revert') memory.revert(a.operationId, a.botId, a.proposalId);
      else memory.resolve(a.operationId, a.botId, a.proposalId, a.decision);
      break;
    case 'schedule':
      schedules.save(a.operationId, a.botId, {
        name: a.name,
        projectKey: key,
        enabled: true,
        prompt: a.prompt,
        expression: a.expression,
      });
      break;
    case 'removeSchedule':
      task(a.botId, a.taskId);
      schedules.remove(a.operationId, a.botId, a.taskId, a.revision);
      break;
    case 'testSchedule':
      task(a.botId, a.taskId);
      run(await r.testSchedule(a.botId, a.taskId, a.operationId, 'desktop'));
      break;
    case 'cancel':
      r.cancel(a.operationId, a.botId, a.triggerId);
      break;
  }
  ensure(r.projectKey(root) === key);
  const bots = profiles
    .list()
    .filter((p) => p.allowedProjectKeys.includes(key))
    .map(({ botId, name, status, profileRevision }) => ({ botId, name, status, profileRevision }));
  const templates = profiles.templates().map(({ slug, name, soul, maxMode }) => ({
    slug,
    name,
    soul,
    maxMode: maxMode ?? ('Approval' as const),
  }));
  const boards = r.boards.list(key).map(({ id, name }) => ({ id, name }));
  const current = bots.find((x) => x.botId === selected);
  if (!current) {
    ensure(!selected);
    return { bots, templates, boards, ...(result ? { result } : {}) };
  }
  const { botId } = current;
  const p = profiles.get(botId);
  const detail: NonNullable<View['detail']> = {
    ...current,
    slug: p.slug,
    maxMode: p.maxMode,
    soul: profiles.soul(botId),
    inbox: inbox
      .list(botId)
      .filter((x) => x.projectKey === key && x.status === 'pending')
      .slice(-50)
      .map((x) => ({
        itemId: x.itemId,
        title: x.title,
        summary: x.summary,
        digest: x.contentDigest,
        count: x.observationCount,
      })),
    proposals: memory
      .list(botId)
      .filter(
        (x) =>
          x.scope !== 'bot_global' &&
          x.scope.projectKey === key &&
          ['pending', 'applied'].includes(x.status),
      )
      .reverse()
      .slice(0, 10)
      .map(({ proposalId, proposedMarkdown, rationale, status }) => ({
        proposalId,
        proposedMarkdown,
        rationale,
        status,
      })),
    feed: r
      .feed(botId)
      .filter((x) => x.projectKey === key)
      .reverse()
      .slice(0, 20)
      .map(({ runId, status, summary, updatedAt }) => ({ runId, status, summary, updatedAt })),
    schedules: schedules
      .list(botId)
      .filter((x) => x.projectKey === key)
      .map((x) => ({
        id: x.id,
        name: x.name,
        expression: x.schedule.kind === 'cron' ? x.schedule.expression : x.schedule.kind,
        enabled: x.enabled && !x.suspendedByBot,
        revision: x.revision,
        nextRunAt: x.nextRunAt,
      })),
    running: r.router
      .list(botId)
      .filter((x) => x.status === 'running' || x.status === 'queued')
      .map(({ triggerId, status }) => ({ triggerId, status })),
    cards: r.boards.assigned(key, botId),
    channels: p.channelBindings
      .filter((b) => b.targetProjectKey === key)
      .map(({ bindingId, channel, chatId, threadId, mode, allowNonOwnerReadonly, enabled }) => ({
        bindingId,
        channel,
        chatId,
        ...(threadId ? { threadId } : {}),
        mode,
        allowNonOwnerReadonly,
        enabled,
      })),
  };
  return { bots, templates, boards, detail, result, ...(exportedJson ? { exportedJson } : {}) };
}
