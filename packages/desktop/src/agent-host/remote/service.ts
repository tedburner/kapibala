import { createHash, randomUUID } from 'node:crypto';
import {
  ApprovalReplyParams,
  MessageSendParams,
  ModelListParams,
  OperationGetParams,
  REMOTE_EVENTS,
  REMOTE_LIMITS,
  type RemoteApproval,
  type RemoteRunReceipt,
  type RemoteSnapshot,
  SessionAttachParams,
  SessionDetachParams,
  SessionHistoryParams,
  SessionListParams,
  WorkspaceListParams,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import type { Notification } from '../../shared/contracts.js';
import type { Lane } from '../../shared/transport.js';
import type { Slot } from '../session-kernel/types.js';
import { modelCatalog, resolveTurnBinding } from './catalog.js';
import { StreamingTextRedactor } from './display-text.js';
import type { RemoteCallContext, RemoteMethodTable } from './host-endpoint.js';
import { toRemoteReceipt } from './projection.js';
import { type ApprovalProjection, buildSnapshot, projectApproval } from './snapshot.js';
import {
  type ConnectionRecord,
  type RemoteServiceHost,
  type Subscription,
  ensureRemoteSlot,
  operationScope,
  projectSessionItem,
  projectSubscriptionEvents,
} from './subscription.js';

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

  constructor(private readonly host: RemoteServiceHost) {}

  /** 把首版全部业务方法登记到远程白名单；重复登记会在宿主装配阶段直接失败。 */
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
    reg('session.list', SessionListParams, (_c, p, key) => this.listSessions(p, key));
    reg('session.attach', SessionAttachParams, (c, p, key) => this.attach(c, p, key));
    reg('session.detach', SessionDetachParams, (c, p) => this.detach(c, p));
    reg('session.history', SessionHistoryParams, (c, p) => this.history(c, p));
    reg('message.send', MessageSendParams, (c, p, key) => this.send(c, p, key));
    reg('operation.get', OperationGetParams, (c, p) => this.operation(c, p));
    reg('approval.reply', ApprovalReplyParams, (c, p, key) => this.reply(c, p, key));
  }

  /** 主进程关闭一条连接时释放它名下的订阅与登记。 */
  releaseConnection(connectionId: string): void {
    const subscriptionId = this.byConnection.get(connectionId);
    if (subscriptionId) this.drop(subscriptionId);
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

  private async listSessions(params: { workspaceId: string; page?: number }, deviceKey: string) {
    this.requireWorkspace(deviceKey, params.workspaceId);
    const redact = this.host.settings.captureRedactor(params.workspaceId);
    const page = await this.host.workspaces
      .manager(params.workspaceId)
      .list(params.page ?? 1, { pageSize: REMOTE_LIMITS.sessionPage });
    this.requireWorkspace(deviceKey, params.workspaceId);
    const items = page.items.map((item) =>
      projectSessionItem(
        item,
        this.host.kernel.findSlot(params.workspaceId, item.conversationId),
        this.host.kernel,
        redact,
      ),
    );
    return { page: page.page, pages: page.pages, total: page.total, items };
  }

  private async attach(
    context: RemoteCallContext,
    params: { workspaceId: string; conversationId: string },
    deviceKey: string,
  ): Promise<RemoteSnapshot> {
    this.requireWorkspace(deviceKey, params.workspaceId);
    const workspace = this.host.workspaces.get(params.workspaceId, true);
    const id = context.connection.connectionId;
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
      return this.snapshot(subscription, redact);
    } catch (error) {
      this.drop(subscription.id);
      throw error;
    }
  }

  private detach(
    context: RemoteCallContext,
    params: { subscriptionId: string },
  ): Record<string, never> {
    this.requireSubscription(params.subscriptionId, context);
    this.drop(params.subscriptionId);
    return {};
  }

  private async history(
    context: RemoteCallContext,
    params: { subscriptionId: string; cursor: string },
  ) {
    const subscription = this.requireSubscription(params.subscriptionId, context);
    const loaded = await this.host.history.load(
      subscription.workspaceId,
      subscription.conversationId,
    );
    const redact = this.host.settings.captureRedactor(subscription.workspaceId);
    this.requireSubscription(params.subscriptionId, context);
    const page = this.host.history.page(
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

  private async send(
    context: RemoteCallContext,
    params: {
      subscriptionId: string;
      operationId: string;
      text: string;
      modelId?: string;
      modelRevision?: string;
    },
    deviceKey: string,
  ): Promise<RemoteRunReceipt> {
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const subscription = this.requireSubscription(params.subscriptionId, context);
    // 回执优先：同一操作在槽位回收后重放时仍返回原结果，而不是被当作新发送。
    const scope = operationScope(context, subscription, params.operationId);
    const digest = createHash('sha256')
      .update(JSON.stringify([params.text, params.modelId, params.modelRevision]))
      .digest('hex');
    const known = this.host.kernel.runs.findRemote(scope, digest);
    if (known) return toRemoteReceipt(known);
    const slot = await ensureRemoteSlot(this.host.kernel, subscription);
    this.requireSubscription(params.subscriptionId, context);
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const turnModelBinding = params.modelId
      ? resolveTurnBinding(
          this.host.settings,
          this.host.workspaces,
          subscription.workspaceId,
          params.modelId,
          params.modelRevision,
        )
      : undefined;
    const receipt = await this.host.kernel.runs.start(
      {
        workspaceId: subscription.workspaceId,
        sessionId: slot.scope.sessionId,
        operationId: params.operationId,
        input: params.text,
        ...(turnModelBinding ? { turnModelBinding } : {}),
      },
      undefined,
      { requireLocalView: false, remote: { scope, digest } },
    );
    this.audit('remote.run_accepted', {
      transport: subscription.transport,
      deviceDigest: subscription.deviceKey,
      status: receipt.phase,
    });
    return toRemoteReceipt(receipt);
  }

  private operation(
    context: RemoteCallContext,
    params: { subscriptionId: string; operationId: string },
  ) {
    const sub = this.requireSubscription(params.subscriptionId, context);
    if (!this.host.grants.allowsSend(sub.deviceKey)) throw new Error('FORBIDDEN');
    const receipt = this.host.kernel.runs.findRemote(
      operationScope(context, sub, params.operationId),
    );
    return receipt
      ? { status: 'accepted' as const, receipt: toRemoteReceipt(receipt) }
      : { status: 'unknown' as const };
  }

  private reply(
    context: RemoteCallContext,
    params: {
      subscriptionId: string;
      approvalId: string;
      runId: string;
      choice: 'allow_once' | 'deny_once';
    },
    deviceKey: string,
  ): { settled: boolean } {
    if (!this.host.grants.allowsApprove(deviceKey)) throw new Error('FORBIDDEN');
    const subscription = this.requireSubscription(params.subscriptionId, context);
    const pending = this.host.kernel.interactions.approval(params.approvalId);
    if (!pending || pending.expiresAt <= Date.now()) throw new Error('APPROVAL_EXPIRED');
    if (pending.slot.scope.workspaceId !== subscription.workspaceId) throw new Error('FORBIDDEN');
    if (pending.slot.handle.conversationId !== subscription.conversationId)
      throw new Error('FORBIDDEN');
    const projection = this.approvals.get(params.approvalId);
    if (!projection?.value.remoteSettleable) throw new Error('FORBIDDEN');
    this.host.kernel.interactions.settleApproval(pending.slot, {
      workspaceId: subscription.workspaceId,
      sessionId: pending.slot.scope.sessionId,
      approvalId: params.approvalId,
      runId: params.runId,
      choice: params.choice,
    });
    this.audit('remote.approval_settled', {
      transport: subscription.transport,
      deviceDigest: deviceKey,
      decision: params.choice,
    });
    return { settled: true };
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

  private snapshot(subscription: Subscription, redact: (text: string) => string): RemoteSnapshot {
    return buildSnapshot({
      kernel: this.host.kernel,
      history: this.host.history,
      generation: this.host.generation(),
      subscription,
      approvals: (slot) => this.approvalsFor(slot),
      redact,
    });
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

  private drop(subscriptionId: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return;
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

  private audit(event: string, fields: Record<string, string | number>): void {
    void this.host.logger
      ?.recordAudit({
        level: 'info',
        domain: 'host.remote',
        event,
        sessionId: 'desktop-remote',
        fields,
      })
      .catch(() => {});
  }
}
