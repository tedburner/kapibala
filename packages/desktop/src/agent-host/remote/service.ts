import { randomUUID } from 'node:crypto';
import type { EventLogger } from '@kiturone/kapibala';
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
import type { RemoteHostEvent, RemoteTransport } from '../../shared/remote-contracts.js';
import type { ControlIdentity } from '../../shared/transport.js';
import type { DesktopSessionKernel } from '../session-kernel/session-kernel.js';
import type { Slot } from '../session-kernel/types.js';
import type { SettingsService } from '../settings-service.js';
import type { Workspaces } from '../workspaces.js';
import { modelCatalog, resolveTurnBinding } from './catalog.js';
import type { RemoteGrantStore } from './grants.js';
import { type LoadedHistory, type RemoteHistory, clampText } from './history.js';
import type { RemoteCallContext, RemoteMethodTable } from './host-endpoint.js';
import { toRemoteReceipt } from './projection.js';
import { type ApprovalProjection, buildSnapshot, projectApproval } from './snapshot.js';

/** 远程业务层用到的宿主服务；不持有 DesktopHost，避免反向依赖。 */
export interface RemoteServiceHost {
  readonly workspaces: Workspaces;
  readonly settings: SettingsService;
  readonly kernel: DesktopSessionKernel;
  readonly grants: RemoteGrantStore;
  readonly history: RemoteHistory;
  /** 当前服务代际；由端点接入时提供，事件与快照都绑定它。 */
  generation(): ControlIdentity;
  readonly logger: EventLogger | undefined;
  /** 向主进程推送连接级或订阅级事件。 */
  emit(event: RemoteHostEvent): void;
}

/** 一个已附着会话的远程订阅；与本地 `slot.view` 完全独立，互不覆盖。 */
interface Subscription {
  readonly id: string;
  readonly connectionId: string;
  readonly deviceKey: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly conversationId: string;
  readonly transport: RemoteTransport;
  readonly history: LoadedHistory;
  title: string;
  sessionEpoch: number;
  seq: number;
  /** 当前数据源槽位；缺省表示只从落盘历史读取。 */
  slotId?: string;
  stopWatch: () => void;
  unsubscribeEvents?: () => void;
  /** 是否还能继续追加增量；槽位释放后转为只读历史视图。 */
  live: boolean;
}

/** 已授权连接的登记：连接级通知（工作区摘要）不依赖是否附着了会话。 */
interface ConnectionRecord {
  readonly deviceKey: string;
  readonly transport: RemoteTransport;
}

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
  /** 工作区摘要修订号：审批与运行状态变化都会推进它，供未附着的首页合并刷新。 */
  private readonly summaryRevision = new Map<string, number>();
  /** 会话历史代际：内容被替换时递增，让旧订阅的增量不再被信任。 */
  private readonly epochs = new Map<string, number>();
  private readonly lastHistoryEpoch = new Map<string, string>();
  /** 远程发起的运行 ID → 订阅 ID；用于远程并发运行子预算判定。 */
  private readonly remoteRuns = new Map<string, string>();

  constructor(private readonly host: RemoteServiceHost) {}

  /** 把首版全部业务方法登记到远程白名单；重复登记会在宿主装配阶段直接失败。 */
  register(table: RemoteMethodTable): void {
    table.register('workspace.list', (ctx) =>
      this.scope(ctx, WorkspaceListParams, (_params, key) => this.listWorkspaces(ctx, key)),
    );
    table.register('model.list', (ctx) =>
      this.scope(ctx, ModelListParams, (params, key) => this.listModels(params, key)),
    );
    table.register('session.list', (ctx) =>
      this.scope(ctx, SessionListParams, (params, key) => this.listSessions(params, key)),
    );
    table.register('session.attach', (ctx) =>
      this.scope(ctx, SessionAttachParams, (params, key) => this.attach(ctx, params, key)),
    );
    table.register('session.detach', (ctx) =>
      this.scope(ctx, SessionDetachParams, (params) => this.detach(params)),
    );
    table.register('session.history', (ctx) =>
      this.scope(ctx, SessionHistoryParams, (params) => this.history(ctx, params)),
    );
    table.register('message.send', (ctx) =>
      this.scope(ctx, MessageSendParams, (params, key) => this.send(ctx, params, key)),
    );
    table.register('operation.get', (ctx) =>
      this.scope(ctx, OperationGetParams, (params) => this.operation(params)),
    );
    table.register('approval.reply', (ctx) =>
      this.scope(ctx, ApprovalReplyParams, (params, key) => this.reply(ctx, params, key)),
    );
  }

  /** 主进程关闭一条连接时释放它名下的订阅与登记。 */
  releaseConnection(connectionId: string): void {
    const subscriptionId = this.byConnection.get(connectionId);
    if (subscriptionId) this.drop(subscriptionId);
    this.connections.delete(connectionId);
  }

  /** 授权收窄后只保留仍在授权名单内的连接；其余连接的订阅立即释放。 */
  retainConnections(active: readonly string[]): void {
    const keep = new Set(active);
    for (const [connectionId, subscriptionId] of [...this.byConnection]) {
      if (keep.has(connectionId)) continue;
      this.drop(subscriptionId);
      this.connections.delete(connectionId);
    }
  }

  /** 服务换代：通知全部访问端重新认证并释放订阅。 */
  invalidate(reason: string): void {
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
      if (receipt.phase === 'idle') this.remoteRuns.delete(receipt.runId);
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
    if (!device) throw new Error('REMOTE_UNAUTHORIZED');
    this.connections.set(context.connection.connectionId, {
      deviceKey: device.deviceKey,
      transport: context.connection.transport,
    });
    return run(schema.parse(context.params), device.deviceKey);
  }

  private requireWorkspace(deviceKey: string, workspaceId: string): void {
    if (!this.host.grants.allowsWorkspace(deviceKey, workspaceId))
      throw new Error('WORKSPACE_NOT_FOUND');
  }

  private listWorkspaces(
    _context: RemoteCallContext,
    deviceKey: string,
  ): { workspaces: { id: string; name: string }[] } {
    const workspaces = this.host.workspaces
      .list()
      .filter((workspace) => this.host.grants.allowsWorkspace(deviceKey, workspace.id))
      .map((workspace) => ({ id: workspace.id, name: workspace.name }));
    return { workspaces: workspaces.slice(0, 64) };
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
    const items = page.items.map((item) => {
      const slot = this.host.kernel.findSlot(params.workspaceId, item.conversationId);
      return {
        conversationId: item.conversationId,
        title: clampText(redact(item.title) || item.conversationId.slice(0, 8), 512),
        lastActivityAt: item.lastActivityAt,
        messageCount: item.messageCount,
        pinned: item.pinned === true,
        running: Boolean(slot?.run && slot.run.phase !== 'idle'),
        approvalCount: slot ? this.host.kernel.interactions.approvalsOf(slot).length : 0,
      };
    });
    return { page: page.page, pages: page.pages, total: page.total, items };
  }

  private async attach(
    context: RemoteCallContext,
    params: { workspaceId: string; conversationId: string },
    deviceKey: string,
  ): Promise<RemoteSnapshot> {
    this.requireWorkspace(deviceKey, params.workspaceId);
    const workspace = this.host.workspaces.get(params.workspaceId, true);
    this.releaseConnection(context.connection.connectionId);
    const key = `${params.workspaceId}\u0000${params.conversationId}`;
    const redact = this.host.settings.captureRedactor(params.workspaceId);
    const loaded = await this.host.history.load(params.workspaceId, params.conversationId);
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
      stopWatch: () => {},
      live: false,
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
    return this.snapshot(subscription, redact);
  }

  private detach(params: { subscriptionId: string }): Record<string, never> {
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
    const page = this.host.history.page(subscription.workspaceId, loaded, redact, params.cursor);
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
    const known = this.host.kernel.runs.find(params.operationId);
    if (known) return toRemoteReceipt(known);
    const slot = await this.ensureSlot(subscription);
    const turnModelBinding = params.modelId
      ? resolveTurnBinding(
          this.host.settings,
          this.host.workspaces,
          subscription.workspaceId,
          params.modelId,
          params.modelRevision,
        )
      : undefined;
    if (this.activeRemoteRuns() >= REMOTE_LIMITS.remoteRuns) throw new Error('RUN_LIMIT');
    const receipt = await this.host.kernel.runs.start(
      {
        workspaceId: subscription.workspaceId,
        sessionId: slot.scope.sessionId,
        operationId: params.operationId,
        input: params.text,
        ...(turnModelBinding ? { turnModelBinding } : {}),
      },
      undefined,
      { requireLocalView: false },
    );
    this.remoteRuns.set(receipt.runId, subscription.id);
    this.audit('remote.run_accepted', {
      transport: subscription.transport,
      deviceDigest: subscription.deviceKey,
      status: receipt.phase,
    });
    return toRemoteReceipt(receipt);
  }

  private operation(params: { operationId: string }) {
    const receipt = this.host.kernel.runs.find(params.operationId);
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
    if (!pending) throw new Error('APPROVAL_EXPIRED');
    if (pending.slot.scope.workspaceId !== subscription.workspaceId) throw new Error('FORBIDDEN');
    if (pending.slot.handle.conversationId !== subscription.conversationId)
      throw new Error('FORBIDDEN');
    const projection = this.approvals.get(params.approvalId);
    if (projection && !projection.value.remoteSettleable) throw new Error('FORBIDDEN');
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

  /** 远程发送前按需打开槽位；已打开时直接复用。 */
  private async ensureSlot(subscription: Subscription): Promise<Slot> {
    const existing = this.host.kernel.findSlot(
      subscription.workspaceId,
      subscription.conversationId,
    );
    if (existing) return existing;
    const remoteOnly = this.host.kernel.allSlots().filter((slot) => slot.remoteOnly === true);
    if (remoteOnly.length >= REMOTE_LIMITS.remoteSessions) throw new Error('SESSION_LIMIT');
    const opened = await this.host.kernel.open(
      subscription.workspaceId,
      subscription.conversationId,
      undefined,
      undefined,
      'remote',
    );
    return this.host.kernel.slot({
      workspaceId: opened.workspaceId,
      sessionId: opened.sessionId,
    });
  }

  private activeRemoteRuns(): number {
    let count = 0;
    for (const [runId, subscriptionId] of [...this.remoteRuns]) {
      const subscription = this.subscriptions.get(subscriptionId);
      const slot = subscription
        ? this.host.kernel.findSlot(subscription.workspaceId, subscription.conversationId)
        : undefined;
      if (slot?.run?.runId === runId && slot.run.phase !== 'idle') count++;
      else this.remoteRuns.delete(runId);
    }
    return count;
  }

  private requireSubscription(subscriptionId: string, context: RemoteCallContext): Subscription {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription || subscription.connectionId !== context.connection.connectionId)
      throw new Error('SESSION_NOT_FOUND');
    return subscription;
  }

  /** 槽位出现或释放时切换数据源；水位无法衔接时让订阅失效，要求客户端重新附着。 */
  private onSlotChanged(subscription: Subscription, slot: Slot | undefined): void {
    if (this.subscriptions.get(subscription.id) !== subscription) return;
    if (!slot) {
      subscription.unsubscribeEvents?.();
      subscription.unsubscribeEvents = undefined;
      subscription.slotId = undefined;
      subscription.live = false;
      return;
    }
    if (subscription.slotId === slot.scope.sessionId) return;
    const state = slot.handle.snapshot();
    if (state.sequence < subscription.seq) {
      // 槽位重建后水位回退：旧订阅的增量已无法衔接，交给客户端重新附着取新快照。
      this.emitTo(subscription.connectionId, REMOTE_EVENTS.sessionInvalidated, subscription.id, {
        reason: 'SESSION_RESTARTED',
      });
      this.drop(subscription.id);
      return;
    }
    this.attachSlot(subscription, slot);
  }

  /** 订阅槽位的展示增量；只在订阅仍存活时转发，序列必须严格大于已发布水位。 */
  private attachSlot(subscription: Subscription, slot: Slot): void {
    subscription.unsubscribeEvents?.();
    subscription.slotId = slot.scope.sessionId;
    subscription.live = true;
    subscription.seq = Math.max(subscription.seq, slot.handle.snapshot().sequence);
    subscription.unsubscribeEvents = slot.handle.subscribeEvents((event) => {
      if (this.subscriptions.get(subscription.id) !== subscription) return;
      if (event.sequence <= subscription.seq) return;
      subscription.seq = event.sequence;
      this.emitTo(subscription.connectionId, REMOTE_EVENTS.sessionEvent, subscription.id, {
        sessionEpoch: subscription.sessionEpoch,
        seq: event.sequence,
        event: event as unknown as Record<string, unknown>,
      });
    });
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
      if (!this.host.grants.allowsWorkspace(record.deviceKey, workspaceId)) continue;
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
    for (const subscription of this.subscriptions.values()) {
      if (subscription.workspaceId !== workspaceId || subscription.slotId !== sessionId) continue;
      this.emitTo(subscription.connectionId, method, subscription.id, params);
    }
  }

  private emitTo(
    connectionId: string,
    method: string,
    subscriptionId: string | null,
    params: Record<string, unknown>,
  ): void {
    this.host.emit({
      kind: 'event',
      connectionId,
      method,
      params: subscriptionId ? { ...params, subscriptionId } : params,
    });
  }

  private drop(subscriptionId: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return;
    this.subscriptions.delete(subscriptionId);
    if (this.byConnection.get(subscription.connectionId) === subscriptionId)
      this.byConnection.delete(subscription.connectionId);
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
