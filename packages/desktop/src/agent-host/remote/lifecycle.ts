import { readSessionSwarm } from '@kiturone/kapibala-host/internal';
import {
  OperationGetParams,
  REMOTE_LIMITS,
  RemoteBotsGetSummaryParams,
  RemoteBotsListParams,
  RemoteSwarmParams,
  RemoteSwarmResult,
  RemoteTeamsGetSummaryParams,
  RemoteTeamsListParams,
  RunCancelParams,
  SessionCreateParams,
  SessionDeleteParams,
  SessionHistoryParams,
  SessionListParams,
  SessionPinParams,
  SessionRenameParams,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import { getRemoteBotSummary, listRemoteBots } from './bots.js';
import { resolveTurnBinding } from './catalog.js';
import type { RemoteCallContext } from './host-endpoint.js';
import { toRemoteReceipt } from './projection.js';
import {
  type RemoteServiceHost,
  type Subscription,
  operationScope,
  projectSessionItem,
  receiptScope,
} from './subscription.js';
import { getRemoteTeamSummary, listRemoteTeams } from './teams.js';

/** 远程原生会话生命周期操作（创建、取消、重命名、置顶、删除）的公共上下文。 */
export interface RemoteLifecycleContext {
  readonly externalOperation?: (
    ctx: RemoteCallContext,
    id: string,
    op: string,
  ) => { status: 'accepted' | 'unknown' } | undefined;
  readonly host: RemoteServiceHost;
  readonly requireWorkspace: (deviceKey: string, workspaceId: string) => void;
  readonly requireSubscription: (
    subscriptionId: string,
    context: RemoteCallContext,
  ) => Subscription;
  readonly invalidateConversation: (workspaceId: string, conversationId: string) => void;
  readonly bumpSummary: (workspaceId: string) => void;
}

/** 将原生会话生命周期方法统一登记到远程白名单。 */
export function registerRemoteLifecycleMethods(
  reg: <T, R>(
    name: string,
    schema: z.ZodType<T>,
    fn: (ctx: RemoteCallContext, p: T, key: string) => R,
  ) => void,
  ctx: RemoteLifecycleContext,
): void {
  reg('session.list', SessionListParams, (_c, p, key) => listRemoteSessions(ctx, p, key));
  reg('session.create', SessionCreateParams, (_c, p, key) => createRemoteSession(ctx, p, key));
  reg('session.history', SessionHistoryParams, (c, p) => readRemoteHistory(ctx, c, p));
  reg('swarm.status', RemoteSwarmParams, (c, p) => {
    const sub = ctx.requireSubscription(p.subscriptionId, c);
    const slot = ctx.host.kernel.findSlot(sub.workspaceId, sub.conversationId);
    const current = slot?.handle.session ? readSessionSwarm(slot.handle.session) : undefined;
    return RemoteSwarmResult.parse({
      run: current
        ? {
            id: current.id,
            revision: current.revision ?? 0,
            status: current.state.reason === 'AWAITING_APPROVAL' ? 'preview' : current.state.status,
            total: current.state.tasks.length,
            done: current.state.tasks.filter((t) => t.phase === 'submitted').length,
            tokens: current.tokens,
          }
        : null,
    });
  });
  reg('bots.list', RemoteBotsListParams, (_c, _p, key) => listRemoteBots(ctx.host, key));
  reg('bots.getSummary', RemoteBotsGetSummaryParams, (_c, p, key) =>
    getRemoteBotSummary(ctx.host, key, p.botId),
  );
  reg('teams.list', RemoteTeamsListParams, (_c, _p, key) => listRemoteTeams(ctx.host, key));
  reg('teams.getSummary', RemoteTeamsGetSummaryParams, (_c, p, key) =>
    getRemoteTeamSummary(ctx.host, key, p.teamId),
  );
  reg('session.rename', SessionRenameParams, (_c, p, key) => renameRemoteSession(ctx, p, key));
  reg('session.pin', SessionPinParams, (_c, p, key) => pinRemoteSession(ctx, p, key));
  reg('session.delete', SessionDeleteParams, (_c, p, key) => deleteRemoteSession(ctx, p, key));
  reg('run.cancel', RunCancelParams, (c, p, key) => cancelRemoteRun(ctx, c, p, key));
  reg('operation.get', OperationGetParams, (c, p) => readRemoteOperation(ctx, c, p));
}

/** 按游标读取已落盘的历史消息分页。 */
export async function readRemoteHistory(
  ctx: RemoteLifecycleContext,
  context: RemoteCallContext,
  params: { subscriptionId: string; cursor: string },
) {
  const subscription = ctx.requireSubscription(params.subscriptionId, context);
  const loaded = await ctx.host.history.load(subscription.workspaceId, subscription.conversationId);
  const redact = ctx.host.settings.captureRedactor(subscription.workspaceId);
  ctx.requireSubscription(params.subscriptionId, context);
  const page = ctx.host.history.page(
    subscription.workspaceId,
    loaded,
    redact,
    params.cursor,
    subscription.deviceKey,
  );
  return {
    messages: page.messages,
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
}

/** 查询指定远程操作的受理回执。 */
export function readRemoteOperation(
  ctx: RemoteLifecycleContext,
  context: RemoteCallContext,
  params: { subscriptionId: string; operationId: string },
) {
  const external = ctx.externalOperation?.(context, params.subscriptionId, params.operationId);
  if (external) return external;
  const sub = ctx.requireSubscription(params.subscriptionId, context);
  const rec = ctx.host.ledger?.lookup(receiptScope(sub), params.operationId);
  if (rec?.method === 'approval.reply') {
    if (!ctx.host.grants.allowsApprove(sub.deviceKey)) throw new Error('FORBIDDEN');
    return { status: rec.status === 'completed' ? 'accepted' : 'unknown' };
  }
  if (!ctx.host.grants.allowsSend(sub.deviceKey)) throw new Error('FORBIDDEN');
  const receipt = ctx.host.kernel.runs.findRemote(operationScope(context, sub, params.operationId));
  return receipt
    ? { status: 'accepted' as const, receipt: toRemoteReceipt(receipt) }
    : rec?.status === 'completed'
      ? { status: 'accepted' as const, receipt: rec.result }
      : { status: 'unknown' as const };
}

/** 分页列出授权工作区内的原生会话摘要。 */
export async function listRemoteSessions(
  ctx: RemoteLifecycleContext,
  params: { workspaceId: string; page?: number },
  deviceKey: string,
) {
  ctx.requireWorkspace(deviceKey, params.workspaceId);
  const redact = ctx.host.settings.captureRedactor(params.workspaceId);
  const page = await ctx.host.workspaces
    .manager(params.workspaceId)
    .list(params.page ?? 1, { pageSize: REMOTE_LIMITS.sessionPage });
  ctx.requireWorkspace(deviceKey, params.workspaceId);
  const items = page.items.map((item) =>
    projectSessionItem(
      item,
      ctx.host.kernel.findSlot(params.workspaceId, item.conversationId),
      ctx.host.kernel,
      redact,
    ),
  );
  return { page: page.page, pages: page.pages, total: page.total, items };
}

/** 在授权工作区创建一条新原生会话；若指定模型则按目录修订号校验。 */
export async function createRemoteSession(
  ctx: RemoteLifecycleContext,
  params: { workspaceId: string; modelId?: string; modelRevision?: string },
  deviceKey: string,
): Promise<{ workspaceId: string; conversationId: string }> {
  if (!ctx.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
  ctx.requireWorkspace(deviceKey, params.workspaceId);
  if (params.modelId) {
    resolveTurnBinding(
      ctx.host.settings,
      ctx.host.workspaces,
      params.workspaceId,
      params.modelId,
      params.modelRevision,
    );
  }
  const opened = await ctx.host.kernel.open(
    params.workspaceId,
    undefined,
    params.modelId,
    undefined,
    'remote',
  );
  ctx.bumpSummary(params.workspaceId);
  return { workspaceId: opened.workspaceId, conversationId: opened.conversationId };
}

/** 中断当前附着原生会话的在途运行。 */
export function cancelRemoteRun(
  ctx: RemoteLifecycleContext,
  context: RemoteCallContext,
  params: { subscriptionId: string },
  deviceKey: string,
): { cancelled: boolean } {
  if (!ctx.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
  const subscription = ctx.requireSubscription(params.subscriptionId, context);
  const slot = ctx.host.kernel.findSlot(subscription.workspaceId, subscription.conversationId);
  if (!slot || !slot.run || slot.run.phase === 'idle') return { cancelled: false };
  ctx.host.kernel.runs.cancel(slot, slot.run.runId);
  return { cancelled: true };
}

/** 重命名授权工作区内的原生会话。 */
export async function renameRemoteSession(
  ctx: RemoteLifecycleContext,
  params: { workspaceId: string; conversationId: string; title: string },
  deviceKey: string,
): Promise<Record<string, never>> {
  if (!ctx.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
  ctx.requireWorkspace(deviceKey, params.workspaceId);
  if (!ctx.host.renameSession) throw new Error('UNSUPPORTED_METHOD');
  await ctx.host.renameSession(params.workspaceId, params.conversationId, params.title);
  ctx.bumpSummary(params.workspaceId);
  return {};
}

/** 置顶或取消置顶授权工作区内的原生会话。 */
export async function pinRemoteSession(
  ctx: RemoteLifecycleContext,
  params: { workspaceId: string; conversationId: string; pinned: boolean },
  deviceKey: string,
): Promise<Record<string, never>> {
  if (!ctx.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
  ctx.requireWorkspace(deviceKey, params.workspaceId);
  if (!ctx.host.pinSession) throw new Error('UNSUPPORTED_METHOD');
  await ctx.host.pinSession(params.workspaceId, params.conversationId, params.pinned);
  ctx.bumpSummary(params.workspaceId);
  return {};
}

/** 删除授权工作区内的原生会话并失效相关远程订阅。 */
export async function deleteRemoteSession(
  ctx: RemoteLifecycleContext,
  params: { workspaceId: string; conversationId: string },
  deviceKey: string,
): Promise<Record<string, never>> {
  if (!ctx.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
  ctx.requireWorkspace(deviceKey, params.workspaceId);
  if (!ctx.host.deleteSession) throw new Error('UNSUPPORTED_METHOD');
  // 删除成功后才释放订阅：删除失败时会话仍然存活，提前失效会让客户端在重连前收不到任何事件。
  await ctx.host.deleteSession(params.workspaceId, params.conversationId);
  ctx.invalidateConversation(params.workspaceId, params.conversationId);
  ctx.bumpSummary(params.workspaceId);
  return {};
}
