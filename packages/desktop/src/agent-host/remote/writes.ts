import type { RemoteImageAttachment, RemoteRunReceipt } from '@kiturone/kapibala-protocol/remote';
import { computeOperationDigest } from '../../daemon/operation-ledger.js';
import { resolveTurnBinding } from './catalog.js';
import type { RemoteCallContext } from './host-endpoint.js';
import { toRemoteReceipt } from './projection.js';
import type { ApprovalProjection } from './snapshot.js';
import {
  type RemoteServiceHost,
  type Subscription,
  ensureRemoteSlot,
  operationScope,
  receiptScope,
} from './subscription.js';

/** 在已校验设备与订阅下登记操作。仅持久化摘要与受理事实，重试不重复提交原始正文。 */
export class RemoteWrites {
  constructor(
    private readonly host: RemoteServiceHost,
    private readonly approvals: ReadonlyMap<string, ApprovalProjection>,
    private readonly requireSubscription: (id: string, context: RemoteCallContext) => Subscription,
  ) {}
  /** 获取槽位后复核当前授权。回执持久化存疑时保留原操作标识，禁止自动重放。 */
  async send(
    context: RemoteCallContext,
    params: {
      subscriptionId: string;
      operationId: string;
      text: string;
      modelId?: string;
      modelRevision?: string;
      attachments?: RemoteImageAttachment[];
    },
    deviceKey: string,
  ): Promise<RemoteRunReceipt> {
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const subscription = this.requireSubscription(params.subscriptionId, context);
    // 回执优先：统一使用 OperationLedger 摘要口径，避免 RunLedger 与持久账本参数冲突校验分叉；
    // 先检查持久账本已受理记录，避免失败操作重放时无谓打开会话槽位。
    const scope = operationScope(context, subscription, params.operationId);
    const digest = computeOperationDigest('message.send', params);
    const ledger = this.host.ledger;
    const existingReceipt = ledger?.lookup(receiptScope(subscription), params.operationId);
    if (existingReceipt) {
      const checked = ledger?.register({
        ...receiptScope(subscription),
        method: 'message.send',
        operationId: params.operationId,
        params,
      });
      if (checked?.receipt.status === 'completed' && checked.receipt.result)
        return checked.receipt.result as RemoteRunReceipt;
      throw new Error(checked?.receipt.errorCode ?? 'OPERATION_UNKNOWN');
    }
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
    const intent = ledger?.register({
      ...receiptScope(subscription),
      method: 'message.send',
      operationId: params.operationId,
      params,
    });
    if (intent?.duplicate) {
      if (intent.receipt.status === 'completed' && intent.receipt.result)
        return intent.receipt.result as RemoteRunReceipt;
      throw new Error(intent.receipt.errorCode ?? 'OPERATION_UNKNOWN');
    }
    const receipt = await this.host.kernel.runs
      .start(
        {
          workspaceId: subscription.workspaceId,
          sessionId: slot.scope.sessionId,
          operationId: params.operationId,
          input: params.text,
          ...(params.attachments && params.attachments.length > 0
            ? { attachments: params.attachments }
            : {}),
          ...(turnModelBinding ? { turnModelBinding } : {}),
        },
        undefined,
        { requireLocalView: false, remote: { scope, digest } },
      )
      .catch((error) => {
        if (intent)
          this.safeSettle(intent.receipt.key, { status: 'failed', errorCode: 'OPERATION_FAILED' });
        throw error;
      });
    if (intent)
      this.safeSettle(intent.receipt.key, {
        status: 'completed',
        result: toRemoteReceipt(receipt),
      });
    this.audit('remote.run_accepted', {
      transport: subscription.transport,
      deviceDigest: subscription.deviceKey,
      status: receipt.phase,
    });
    return toRemoteReceipt(receipt);
  }

  /** 当前会话、运行和截止时间都匹配才可结算一条审批。 */
  reply(
    context: RemoteCallContext,
    params: {
      subscriptionId: string;
      approvalId: string;
      operationId?: string;
      runId: string;
      choice: 'allow_once' | 'deny_once';
    },
    deviceKey: string,
  ): { settled: boolean } {
    if (!this.host.grants.allowsApprove(deviceKey)) throw new Error('FORBIDDEN');
    const subscription = this.requireSubscription(params.subscriptionId, context);
    const ledger = this.host.ledger;
    const scope = receiptScope(subscription);
    const existing = params.operationId && ledger?.lookup(scope, params.operationId);
    if (existing && params.operationId) {
      ledger?.register({
        ...scope,
        method: 'approval.reply',
        operationId: params.operationId,
        params,
      });
      if (existing.status !== 'completed') throw new Error('OPERATION_UNKNOWN');
      return { settled: true };
    }
    const pending = this.host.kernel.interactions.approval(params.approvalId);
    if (!pending || pending.expiresAt <= Date.now()) throw new Error('APPROVAL_EXPIRED');
    if (pending.slot.scope.workspaceId !== subscription.workspaceId) throw new Error('FORBIDDEN');
    if (pending.slot.handle.conversationId !== subscription.conversationId)
      throw new Error('FORBIDDEN');
    const projection = this.approvals.get(params.approvalId);
    if (!projection?.value.remoteSettleable) throw new Error('FORBIDDEN');
    if (pending.runId !== params.runId) throw new Error('APPROVAL_EXPIRED');
    const intent = params.operationId
      ? ledger?.register({
          ...scope,
          method: 'approval.reply',
          operationId: params.operationId,
          params,
        })
      : undefined;
    try {
      this.host.kernel.interactions.settleApproval(pending.slot, {
        workspaceId: subscription.workspaceId,
        sessionId: pending.slot.scope.sessionId,
        approvalId: params.approvalId,
        runId: params.runId,
        choice: params.choice,
      });
    } catch (error) {
      if (intent) {
        const errorCode =
          error instanceof Error && error.message ? error.message : 'OPERATION_FAILED';
        this.safeSettle(intent.receipt.key, { status: 'failed', errorCode });
      }
      throw error;
    }
    if (intent) this.safeSettle(intent.receipt.key, { status: 'completed' });
    this.audit('remote.approval_settled', {
      transport: subscription.transport,
      deviceDigest: deviceKey,
      decision: params.choice,
    });
    return { settled: true };
  }

  private safeSettle(
    key: string,
    outcome:
      | { readonly status: 'completed'; readonly result?: unknown }
      | { readonly status: 'failed'; readonly errorCode: string },
  ): void {
    try {
      this.host.ledger?.settle(key, outcome);
    } catch {
      // 落盘异常不得阻断已启动运行或已结算审批的返回路径
    }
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
