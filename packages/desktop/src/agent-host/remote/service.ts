import { randomUUID } from 'node:crypto';
import {
  ApprovalReplyParams,
  MessageSendParams,
  ModelListParams,
  REMOTE_EVENTS,
  type RemoteApproval,
  type RemoteSnapshot,
  SessionAttachParams,
  SessionDetachParams,
  TimelineFetchParams,
  TimelineHistoryParams,
  TimelineResumeParams,
  TimelineSubscribeParams,
  TimelineUnsubscribeParams,
  WorkspaceListParams,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import type { Notification } from '../../shared/contracts.js';
import type { Lane } from '../../shared/wire-peer.js';
import type { Slot } from '../session-kernel/types.js';
import { modelCatalog } from './catalog.js';
import { StreamingTextRedactor } from './display-text.js';
import { RemoteExternalCoordinator } from './external.js';
import type { RemoteCallContext, RemoteMethodTable } from './host-endpoint.js';
import { registerRemoteLifecycleMethods } from './lifecycle.js';
import { toRemoteReceipt } from './projection.js';
import { type ApprovalProjection, buildSnapshot, projectApproval } from './snapshot.js';
import {
  type ConnectionRecord,
  type RemoteServiceHost,
  type Subscription,
  ensureRemoteSlot,
  projectSubscriptionEvents,
} from './subscription.js';
import { isRemoteTeamChangeVisible } from './teams.js';
import { subscribeRemoteTimeline } from './timeline-peer.js';
import { registerRemoteWorkbenchMethods } from './workbench.js';
import { RemoteWrites } from './writes.js';
export type { RemoteServiceHost } from './subscription.js';

/**
 * agent-host 的远程业务实现：会话浏览、模型目录、历史分页、发送、回执与审批。
 * 前置约束：身份全部来自主进程注入的连接记录，方法只能经 `RemoteMethodTable` 白名单进入；
 *   每个连接最多一个活跃订阅，切换会话必须先释放旧订阅。
 * 失败边界：授权失效、跨工作区访问、容量不足与历史代际变化都以固定错误码拒绝，不追加消息也不泄漏内部措辞。
 * 设计取舍：订阅不写 `slot.view`——本地视图与远程订阅各自持有水位和队列，
 *   本地窗口与远程访问端同时观察同一会话时互不影响，远程独占槽位也能按空闲规则回收。
 *   订阅失效只影响自己，慢端或队列溢出不会打断本地窗口与已受理的运行。
 */
export class RemoteService {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly byConnection = new Map<string, string>();
  private readonly connections = new Map<string, ConnectionRecord>();
  private readonly approvals = new Map<string, ApprovalProjection>();
  private directoryRevision = 0;
  /** 工作区摘要修订号：审批与运行状态变化都会推进它，供未附着的首页合并刷新。 */
  private readonly summaryRevision = new Map<string, number>();
  /** 会话历史代际：内容被替换时递增，让旧订阅的增量不再被信任。 */
  private readonly epochs = new Map<string, number>();
  private readonly lastHistoryEpoch = new Map<string, string>();
  private readonly attaching = new Map<string, symbol>();
  private readonly external: RemoteExternalCoordinator;

  constructor(private readonly host: RemoteServiceHost) {
    this.external = new RemoteExternalCoordinator(
      host,
      (connectionId) => {
        const nativeSub = this.byConnection.get(connectionId);
        if (nativeSub) this.drop(nativeSub);
      },
      (workspaceId) => this.bumpSummary(workspaceId),
    );
  }

  /** 把全部业务方法登记到远程白名单；重复登记会在宿主装配阶段直接失败。 */
  register(table: RemoteMethodTable): void {
    const reg = <T, R>(
      name: string,
      schema: z.ZodType<T>,
      fn: (ctx: RemoteCallContext, p: T, key: string) => R,
    ) => table.register(name, (ctx) => this.scope(ctx, schema, (p, key) => fn(ctx, p, key)));
    reg('workspace.list', WorkspaceListParams, (_c, _p, key) =>
      this.host.grants.listWorkspaces(key, this.host.workspaces),
    );
    reg('model.list', ModelListParams, (_c, p, key) => this.listModels(p, key));
    reg('session.attach', SessionAttachParams, (c, p, key) => this.attach(c, p, key));
    reg('session.detach', SessionDetachParams, (c, p) => this.detach(c, p));
    const writes = new RemoteWrites(this.host, this.approvals, (id, ctx) =>
      this.requireSubscription(id, ctx),
    );
    reg('message.send', MessageSendParams, (c, p, key) => writes.send(c, p, key));
    reg('approval.reply', ApprovalReplyParams, (c, p, key) => writes.reply(c, p, key));
    const source = this.host.timeline;
    if (source) {
      reg('timeline.subscribe', TimelineSubscribeParams, async (context, p) => {
        const connectionId = context.connection.connectionId;
        const native = this.requireSubscription(this.byConnection.get(connectionId) ?? '', context);
        if (
          (p.workspaceId && p.workspaceId !== native.workspaceId) ||
          (p.sessionId !== native.conversationId && p.sessionId !== native.slotId)
        )
          throw new Error('FORBIDDEN');
        const slot = await ensureRemoteSlot(this.host.kernel, native);
        this.requireSubscription(native.id, context);
        return this.bindTimeline(native, context, slot, p);
      });
      reg('timeline.fetch', TimelineFetchParams, (ctx, p) => {
        const entry = this.requireTimeline(ctx, p.subscriptionId);
        if (entry.sessionId !== p.sessionId) throw new Error('SUBSCRIPTION_UNKNOWN');
        const page = source.store.fetch({
          ...p,
          subject: p.subscriptionId,
          sessionId: entry.native.slotId!,
          projectionId: entry.projectionId,
          ...(p.projectionId !== entry.projectionId
            ? { epoch: undefined, afterSeq: undefined }
            : {}),
          projectItem: source.project,
        });
        return { ...page, items: page.items.map((item) => ({ ...item, sessionId: p.sessionId })) };
      });
      reg('timeline.history', TimelineHistoryParams, (ctx, p) => {
        const { native, projectionId, sessionId, id } = this.requireTimeline(ctx);
        if (sessionId !== p.sessionId || projectionId !== p.projectionId)
          throw new Error('SUBSCRIPTION_UNKNOWN');
        return source.store.history({
          ...p,
          subject: id,
          sessionId: native.slotId!,
          projectItem: (item) => ({ ...source.project(item), sessionId: p.sessionId }),
        });
      });
      reg('timeline.resume', TimelineResumeParams, (ctx, p) => {
        this.requireTimeline(ctx, p.subscriptionId);
        return source.hub.resume(p);
      });
      reg('timeline.unsubscribe', TimelineUnsubscribeParams, (ctx, p) => {
        this.releaseTimeline(this.requireTimeline(ctx, p.subscriptionId).native);
        return { unsubscribed: true };
      });
    }
    const lc = {
      host: this.host,
      externalOperation: (context: RemoteCallContext, id: string, op: string) =>
        this.external.lookupOperation(context, id, op),
      requireWorkspace: (key: string, wsId: string) => this.requireWorkspace(key, wsId),
      requireSubscription: (id: string, ctx: RemoteCallContext) =>
        this.requireSubscription(id, ctx),
      invalidateConversation: (wsId: string, convId: string) => {
        for (const [id, sub] of [...this.subscriptions]) {
          if (sub.workspaceId === wsId && sub.conversationId === convId) {
            this.invalidateSubscription(id, 'SESSION_DELETED');
          }
        }
      },
      bumpSummary: (wsId: string) => this.bumpSummary(wsId),
    };
    registerRemoteLifecycleMethods(reg, lc);
    registerRemoteWorkbenchMethods(reg, lc);
    this.external.register(reg);
  }

  /** 主进程关闭一条连接时释放它名下的订阅与登记。 */
  releaseConnection(connectionId: string): void {
    const subscriptionId = this.byConnection.get(connectionId);
    if (subscriptionId) this.drop(subscriptionId);
    this.external.releaseConnection(connectionId);
    this.connections.delete(connectionId);
    this.attaching.delete(connectionId);
  }

  /** 授权收窄后只保留仍在授权名单内的连接；其余连接的订阅立即释放，存活连接刷新可见工作区。 */
  retainConnections(active: readonly string[], changed: ReadonlySet<string>): void {
    const keep = new Set(active);
    for (const id of this.connections.keys()) if (!keep.has(id)) this.releaseConnection(id);
    this.workspaceListChanged(undefined, changed);
  }

  /** 本地新增项目只通知可以访问它的设备，授权变动则按设备刷新，避免泄露其他项目名称。 */
  workspaceListChanged(workspaceId?: string, changed?: ReadonlySet<string>): void {
    const revision = ++this.directoryRevision;
    for (const [id, { deviceKey }] of this.connections) {
      if (changed && !changed.has(deviceKey)) continue;
      if (
        workspaceId &&
        !this.host.grants.allowsWorkspace(deviceKey, workspaceId, this.host.workspaces)
      )
        continue;
      this.emitTo(id, REMOTE_EVENTS.workspaceListChanged, null, { revision });
    }
  }

  /** 服务换代：通知全部访问端重新认证并释放订阅。 */
  invalidate(reason: string): void {
    this.host.history.invalidateCursors();
    const generation = this.host.generation();
    const event = {
      hostInstanceId: generation.hostInstanceId,
      controlEpoch: generation.controlEpoch,
      reason,
    };
    for (const connectionId of this.connections.keys())
      this.emitTo(connectionId, REMOTE_EVENTS.serviceInvalidated, null, event);
    for (const subscription of [...this.subscriptions.values()]) this.drop(subscription.id);
    this.external.clearAll();
    this.subscriptions.clear();
    this.byConnection.clear();
    this.connections.clear();
    this.attaching.clear();
    this.approvals.clear();
  }

  /**
   * 把宿主通知转成远程事件。
   * 前置约束：只转发与会话订阅相关的三类通知；其余本地通知（终端、外部会话、检查面）不出本机。
   * 失败边界：没有匹配订阅时静默丢弃，不影响本地投递。
   */
  onNotification(event: Notification): void {
    if (event.type === 'approval.requested') {
      const projection = projectApproval(event);
      this.approvals.set(event.approvalId, projection);
      this.bumpSummary(event.workspaceId);
      this.emitForSlot(event.workspaceId, event.sessionId, REMOTE_EVENTS.approvalRequested, {
        approval: projection.value,
      });
      return;
    }
    if (event.type === 'approval.closed') {
      const known = this.approvals.get(event.approvalId);
      if (!known) return;
      this.approvals.delete(event.approvalId);
      this.bumpSummary(known.workspaceId);
      this.emitForSlot(known.workspaceId, known.sessionId, REMOTE_EVENTS.approvalClosed, {
        approvalId: event.approvalId,
        reason: event.reason ?? 'resolved',
      });
      return;
    }
    if (event.type === 'run.changed') {
      const receipt = toRemoteReceipt(event.receipt);
      this.bumpSummary(receipt.workspaceId);
      this.emitForSlot(receipt.workspaceId, receipt.sessionId, REMOTE_EVENTS.runChanged, {
        receipt,
      });
    }
  }

  /** 统一入口：校验设备授权、解析参数并登记连接，供连接级通知使用。 */
  private scope<T, R>(
    context: RemoteCallContext,
    schema: z.ZodType<T>,
    run: (params: T, deviceKey: string) => R | Promise<R>,
  ): R | Promise<R> {
    const device = this.host.grants.device(context.connection.deviceKey);
    if (!device || device.grantGeneration !== context.connection.grantGeneration)
      throw new Error('UNAUTHENTICATED');
    const parsed = schema.safeParse(context.params);
    if (!parsed.success) throw new Error('INVALID_REQUEST');
    this.connections.set(context.connection.connectionId, {
      deviceKey: device.deviceKey,
      transport: context.connection.transport,
    });
    return run(parsed.data, device.deviceKey);
  }

  private requireWorkspace(deviceKey: string, workspaceId: string): void {
    if (!this.host.grants.allowsWorkspace(deviceKey, workspaceId, this.host.workspaces))
      throw new Error('WORKSPACE_NOT_FOUND');
  }

  private listModels(params: { workspaceId: string }, deviceKey: string) {
    this.requireWorkspace(deviceKey, params.workspaceId);
    return modelCatalog(this.host.settings, params.workspaceId);
  }

  private async attach(
    context: RemoteCallContext,
    params: z.infer<typeof SessionAttachParams>,
    deviceKey: string,
  ): Promise<RemoteSnapshot> {
    this.requireWorkspace(deviceKey, params.workspaceId);
    const workspace = this.host.workspaces.get(params.workspaceId, true);
    const id = context.connection.connectionId;
    this.external.releaseConnection(id);
    const ticket = Symbol();
    this.attaching.set(id, ticket);
    const old = this.byConnection.get(id);
    if (old) this.drop(old);
    const key = `${params.workspaceId}\u0000${params.conversationId}`;
    const redact = this.host.settings.captureRedactor(params.workspaceId);
    const loaded = await this.host.history.load(params.workspaceId, params.conversationId);
    if (this.attaching.get(id) !== ticket) throw new Error('SUBSCRIPTION_UNKNOWN');
    this.requireWorkspace(deviceKey, params.workspaceId);
    if (this.host.grants.device(deviceKey)?.grantGeneration !== context.connection.grantGeneration)
      throw new Error('UNAUTHENTICATED');
    this.host.workspaces.get(params.workspaceId, true);
    const previous = this.lastHistoryEpoch.get(key);
    if (previous !== undefined && previous !== loaded.epoch) this.bumpEpoch(key);
    this.lastHistoryEpoch.set(key, loaded.epoch);
    const subscription: Subscription = {
      id: randomUUID(),
      connectionId: context.connection.connectionId,
      deviceKey,
      workspaceId: params.workspaceId,
      workspaceName: workspace.name,
      conversationId: loaded.conversationId,
      transport: context.connection.transport,
      history: loaded,
      title: this.host.history.title(loaded.title, redact),
      sessionEpoch: this.epoch(key),
      seq: 0,
      sourceSeq: 0,
      stopWatch: () => {},
    };
    this.subscriptions.set(subscription.id, subscription);
    this.byConnection.set(subscription.connectionId, subscription.id);
    subscription.stopWatch = this.host.kernel.watch(
      params.workspaceId,
      loaded.conversationId,
      (slot) => this.onSlotChanged(subscription, slot),
    );
    const slot = this.host.kernel.findSlot(params.workspaceId, loaded.conversationId);
    if (slot) this.attachSlot(subscription, slot);
    try {
      // 未打开的会话可能只允许浏览归档，无法取得槽位时照常返回历史。
      const source = this.host.timeline;
      let timeline: RemoteSnapshot['timeline'];
      if (params.withTimeline && source) {
        const active =
          slot ?? (await ensureRemoteSlot(this.host.kernel, subscription).catch(() => undefined));
        this.requireSubscription(subscription.id, context);
        if (active && active.scope.sessionId === subscription.slotId) {
          const seq = active.handle.snapshot().sequence;
          const flushed = await source.flushSlot(active);
          this.requireSubscription(subscription.id, context);
          if (
            flushed &&
            active === this.host.kernel.findSlot(params.workspaceId, loaded.conversationId) &&
            active.handle.snapshot().sequence === seq
          )
            timeline = this.bindTimeline(subscription, context, active);
        }
      }
      return buildSnapshot({
        kernel: this.host.kernel,
        history: this.host.history,
        generation: this.host.generation(),
        subscription,
        approvals: (slot) => this.approvalsFor(slot),
        redact,
        timeline,
      });
    } catch (error) {
      this.drop(subscription.id);
      throw error;
    }
  }

  private detach(
    context: RemoteCallContext,
    params: { subscriptionId: string },
  ): Record<string, never> {
    if (this.external.detachIfOwned(params.subscriptionId, context)) return {};
    this.requireSubscription(params.subscriptionId, context);
    this.drop(params.subscriptionId);
    return {};
  }

  /** 通知授权设备某个工作区的会话列表摘要已变化（供外部会话变更转发）。 */
  workspaceSummaryChanged(workspaceId: string): void {
    this.bumpSummary(workspaceId);
  }

  private requireSubscription(subscriptionId: string, context: RemoteCallContext): Subscription {
    const subscription = this.subscriptions.get(subscriptionId);
    if (
      !subscription ||
      subscription.connectionId !== context.connection.connectionId ||
      subscription.deviceKey !== context.connection.deviceKey ||
      this.host.grants.device(subscription.deviceKey)?.grantGeneration !==
        context.connection.grantGeneration
    )
      throw new Error('SUBSCRIPTION_UNKNOWN');
    this.requireWorkspace(subscription.deviceKey, subscription.workspaceId);
    this.host.workspaces.get(subscription.workspaceId, true);
    return subscription;
  }

  /** 槽位出现或释放时切换数据源；水位无法衔接时让订阅失效，要求客户端重新附着。 */
  private onSlotChanged(subscription: Subscription, slot: Slot | undefined): void {
    if (!this.ensureSubscriptionActive(subscription)) return;
    if (slot && subscription.slotId === slot.scope.sessionId) return;
    // 释放时即切换为新快照。若等下次发送触发重建才失效，会撤销正在使用的发送订阅。
    if (!slot || slot.handle.snapshot().sequence < subscription.sourceSeq) {
      this.invalidateSubscription(subscription.id, 'SESSION_RESTARTED');
      return;
    }
    this.attachSlot(subscription, slot);
  }

  /** 订阅槽位的展示增量；跨片段脱敏、复核工作区信任，并在发送拥塞时经控制通道使订阅失效。 */
  private attachSlot(subscription: Subscription, slot: Slot): void {
    subscription.unsubscribeEvents?.();
    subscription.streamRedactor?.clear();
    subscription.slotId = slot.scope.sessionId;
    subscription.sourceSeq = Math.max(subscription.sourceSeq, slot.handle.snapshot().sequence);
    const redact = this.host.settings.captureRedactor(subscription.workspaceId);
    const streamRedactor = new StreamingTextRedactor(redact);
    subscription.streamRedactor = streamRedactor;
    subscription.unsubscribeEvents = slot.handle.subscribeEvents((event) => {
      if (!this.ensureSubscriptionActive(subscription)) return;
      if (event.sequence <= subscription.sourceSeq) return;
      subscription.sourceSeq = event.sequence;
      if (event.change.type === 'history_replaced') {
        this.invalidateSubscription(subscription.id, 'HISTORY_STALE');
        return;
      }
      for (const item of projectSubscriptionEvents(subscription, event, redact, streamRedactor)) {
        if (this.subscriptions.get(subscription.id) !== subscription) return;
        this.emitSubscriptionData(subscription, REMOTE_EVENTS.sessionEvent, {
          sessionEpoch: subscription.sessionEpoch,
          seq: item.seq,
          event: item.projected,
        });
      }
    });
  }

  /** 校验订阅存活且工作区仍可共享；失信或物理根失效时立即终止订阅并阻断投递。 */
  private ensureSubscriptionActive(subscription: Subscription): boolean {
    if (this.subscriptions.get(subscription.id) !== subscription) return false;
    if (
      this.host.grants.allowsWorkspace(
        subscription.deviceKey,
        subscription.workspaceId,
        this.host.workspaces,
      )
    )
      return true;
    this.invalidateSubscription(subscription.id, 'WORKSPACE_UNAVAILABLE');
    return false;
  }

  /** 向单个订阅推送数据事件；数据窗口拥塞导致发送失败时，改由控制通道通知失效并回收订阅。 */
  private emitSubscriptionData(
    subscription: Subscription,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const sent = this.emitTo(subscription.connectionId, method, subscription.id, params, 'data');
    if (sent && typeof (sent as PromiseLike<unknown>).then === 'function') {
      void (sent as Promise<boolean>).then((ok) => {
        if (!ok && this.subscriptions.get(subscription.id) === subscription)
          this.invalidateSubscription(subscription.id, 'OUTPUT_CONGESTED');
      });
    }
  }

  /** 经控制通道向客户端发送订阅失效通知并立即释放本地订阅状态。 */
  private invalidateSubscription(subscriptionId: string, reason: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return;
    this.drop(subscriptionId);
    void this.emitTo(
      subscription.connectionId,
      REMOTE_EVENTS.sessionInvalidated,
      subscription.id,
      { reason },
      'control',
    );
  }

  /** 在快照读取的同一同步边界登记只读订阅。旧客户端单独订阅时仍保留原始事件流。 */
  private bindTimeline(
    native: Subscription,
    context: RemoteCallContext,
    slot: Slot,
    request?: TimelineSubscribeParams,
  ) {
    this.releaseTimeline(native);
    return subscribeRemoteTimeline(
      this.host.timeline!,
      native,
      slot.scope.sessionId,
      context.connection.grantGeneration,
      request,
      {
        active: () => this.ensureSubscriptionActive(native),
        send: (method, id, data, lane) => this.emitTo(native.connectionId, method, id, data, lane),
        invalidate: () => this.invalidateSubscription(native.id, 'OUTPUT_CONGESTED'),
      },
    );
  }

  private approvalsFor(slot: Slot | undefined): RemoteApproval[] {
    if (!slot) return [];
    return this.host.kernel.interactions
      .approvalsOf(slot)
      .map((pending) => this.approvals.get(pending.approvalId)?.value)
      .filter((value): value is RemoteApproval => value !== undefined)
      .slice(0, 8);
  }

  private bumpSummary(workspaceId: string): void {
    const revision = (this.summaryRevision.get(workspaceId) ?? 0) + 1;
    this.summaryRevision.set(workspaceId, revision);
    for (const [connectionId, record] of this.connections) {
      if (!this.host.grants.allowsWorkspace(record.deviceKey, workspaceId, this.host.workspaces))
        continue;
      this.emitTo(connectionId, REMOTE_EVENTS.workspaceSummaryChanged, null, {
        workspaceId,
        revision,
      });
    }
  }

  private readonly teamsRevisionByConn = new Map<string, number>();

  /** 向具备该 Team 变更来源项目授权的远端连接推送严格脱敏的 RemoteTeamsChangedEvent（按连接独立递增序号，杜绝跨项目侧信道）。 */
  teamsChanged(teamId: string, projectKey?: string): void {
    for (const [connectionId, record] of this.connections) {
      if (!isRemoteTeamChangeVisible(this.host, record.deviceKey, teamId, projectKey)) continue;
      const revision = (this.teamsRevisionByConn.get(connectionId) ?? 0) + 1;
      this.teamsRevisionByConn.set(connectionId, revision);
      this.emitTo(connectionId, REMOTE_EVENTS.teamsChanged, null, { revision });
    }
  }

  private emitForSlot(
    workspaceId: string,
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    for (const subscription of [...this.subscriptions.values()]) {
      if (subscription.workspaceId !== workspaceId || subscription.slotId !== sessionId) continue;
      if (!this.ensureSubscriptionActive(subscription)) continue;
      this.emitSubscriptionData(subscription, method, params);
    }
  }

  private emitTo(
    connectionId: string,
    method: string,
    subscriptionId: string | null,
    params: Record<string, unknown>,
    lane: Lane = 'data',
  ): unknown {
    return this.host.emit(
      {
        kind: 'event',
        connectionId,
        method,
        params: subscriptionId ? { ...params, subscriptionId } : params,
      },
      lane,
    );
  }

  /** 每次取页和恢复都重新检查原生订阅所属连接、设备代际及工作区授权。 */
  private requireTimeline(ctx: RemoteCallContext, id?: string) {
    const native = this.requireSubscription(
      this.byConnection.get(ctx.connection.connectionId) ?? '',
      ctx,
    );
    const entry = native.timeline;
    if (!native.slotId || !entry || (id !== undefined && entry.id !== id))
      throw new Error('SUBSCRIPTION_UNKNOWN');
    this.host.timeline!.hub.authorize(entry.peer, entry.id, native.slotId, entry.projectionId);
    return { ...entry, native };
  }

  private releaseTimeline(native: Subscription) {
    if (!native.timeline) return;
    this.host.timeline?.hub.unsubscribe(native.timeline.id);
    native.timeline = undefined;
  }

  private drop(subscriptionId: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return;
    this.releaseTimeline(subscription);
    this.subscriptions.delete(subscriptionId);
    if (this.byConnection.get(subscription.connectionId) === subscriptionId)
      this.byConnection.delete(subscription.connectionId);
    subscription.streamRedactor?.clear();
    subscription.unsubscribeEvents?.();
    subscription.stopWatch();
  }

  private epoch(key: string): number {
    return this.epochs.get(key) ?? 1;
  }

  private bumpEpoch(key: string): void {
    this.epochs.set(key, this.epoch(key) + 1);
  }
}
