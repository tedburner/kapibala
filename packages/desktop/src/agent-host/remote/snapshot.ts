import type { RemoteApproval, RemoteSnapshot } from '@kiturone/kapibala-protocol/remote';
import { LIMITS } from '../../shared/contracts.js';
import type { Notification } from '../../shared/contracts.js';
import type { ControlIdentity } from '../../shared/wire-peer.js';
import type { DesktopSessionKernel } from '../session-kernel/session-kernel.js';
import type { Slot } from '../session-kernel/types.js';
import { clampText, remoteText } from './display-text.js';
import type { LoadedHistory, RemoteHistory } from './history.js';
import { type RemoteOperationView, toRemoteMessage } from './projection.js';

/** 快照投影所需的只读输入；不包含任何可变订阅状态。 */
export interface SnapshotInput {
  readonly kernel: DesktopSessionKernel;
  readonly timeline?: RemoteSnapshot['timeline'];
  readonly history: RemoteHistory;
  readonly generation: ControlIdentity;
  readonly subscription: {
    readonly id: string;
    readonly deviceKey: string;
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly conversationId: string;
    readonly title: string;
    readonly sessionEpoch: number;
    readonly seq: number;
    readonly slotId?: string;
    readonly history: LoadedHistory;
  };
  readonly approvals: (slot: Slot | undefined) => RemoteApproval[];
  /** 当前工作区的凭证脱敏器；首屏历史投影必须与本地视图使用同一份。 */
  readonly redact: (text: string) => string;
}

/** 缓存的待审批投影；只在通知出现时登记，结算或过期后删除。 */
export interface ApprovalProjection {
  readonly approvalId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly value: RemoteApproval;
}

/**
 * 组装一次会话快照。
 * 前置约束：槽位存在时以槽位的展示状态为准（含未落盘的流式消息），否则回退到落盘历史首屏。
 * 失败边界：活动尾部无法放入内部帧时拒绝本次订阅，避免端口发送失败后保留不可用订阅。
 * 设计取舍：快照与增量共用同一水位（`seq`），客户端因此可以在快照安装前先缓存增量再按序合并。
 */
export function buildSnapshot(input: SnapshotInput): RemoteSnapshot {
  const { subscription } = input;
  const slot = subscription.slotId
    ? input.kernel.findSlot(subscription.workspaceId, subscription.conversationId)
    : undefined;
  const state = slot?.handle.snapshot();
  const page = input.history.head(
    subscription.workspaceId,
    subscription.history,
    input.redact,
    subscription.deviceKey,
    state && {
      length: state.messages.length,
      at: (i) => toRemoteMessage(state.messages[i]!, input.redact),
    },
  );
  const messages = page.messages;
  const pendingMessages = state?.pendingMessages.map((m) => toRemoteMessage(m, input.redact)) ?? [];
  // 临时片段可能穿插在已提交消息之间。从尾部取齐本页 ID 后无需再扫描历史前缀。
  const order = messages.map((m) => m.id);
  if (state) {
    const ids = new Set([...order, ...pendingMessages.map((m) => m.id)]);
    order.length = 0;
    for (let i = state.order.length - 1; i >= 0 && ids.size; i--) {
      const id = state.order[i]!;
      if (ids.delete(id)) order.push(id);
    }
    order.reverse();
  }
  const operation: RemoteOperationView | undefined = state?.operation
    ? {
        id: state.operation.id,
        phase: state.operation.phase,
        ...(state.operation.result ? { result: state.operation.result } : {}),
      }
    : undefined; // 运行准入可能早于展示操作；混入 runId 会让归约器拒绝真正的启动事件。
  const generation = input.generation;
  const snapshot: RemoteSnapshot = {
    ...(input.timeline ? { timeline: input.timeline } : {}),
    hostInstanceId: generation.hostInstanceId,
    controlEpoch: generation.controlEpoch,
    subscriptionId: subscription.id,
    sessionEpoch: subscription.sessionEpoch,
    sequence: subscription.seq,
    workspaceId: subscription.workspaceId,
    workspaceName: subscription.workspaceName,
    conversationId: subscription.conversationId,
    title: subscription.title,
    messages,
    pendingMessages,
    order,
    ...(operation ? { operation } : {}),
    notices: [],
    approvals: subscription.slotId ? input.approvals(slot) : [],
    ...(page.nextCursor ? { historyCursor: page.nextCursor } : {}),
    truncated: page.truncated,
    generatedAt: Date.now(),
  };
  // 内部端口先于 Noise 分片，必须同时满足单帧限制并给回复信封留出空间。
  if (Buffer.byteLength(JSON.stringify(snapshot)) > LIMITS.frame - 1024)
    throw new Error('PAYLOAD_TOO_LARGE');
  return snapshot;
}

/**
 * 把审批通知投影成远程审批。
 * 设计取舍：脱敏改写了审批目标时把 `remoteSettleable` 置假——远端看到的信息不足以判断该操作，
 *   这类审批只允许本机结算，避免「看不全也能点同意」。
 */
export function projectApproval(
  event: Extract<Notification, { type: 'approval.requested' }>,
): ApprovalProjection {
  const description = approvalDescription(event.description);
  return {
    approvalId: event.approvalId,
    workspaceId: event.workspaceId,
    sessionId: event.sessionId,
    value: {
      approvalId: event.approvalId,
      runId: event.runId,
      toolName: remoteText(event.toolName).slice(0, 256),
      capabilities: event.capabilities.slice(0, 32).map((item) => clampText(item, 64)),
      description: clampText(description, 64 * 1024),
      sessionAllowed: event.sessionAllowed,
      projectRuleAllowed: event.projectRuleAllowed === true,
      ...(event.riskClass ? { riskClass: event.riskClass } : {}),
      expiresAt: event.expiresAt,
      remoteSettleable:
        event.description.length < 10000 &&
        !description.includes('[REDACTED]') &&
        !event.batchItems?.length,
    },
  };
}

/** 本地审批描述来自序列化工具参数；仅转交可辨认的目标，遗漏参数或目标已脱敏时只允许本机处理。 */
function approvalDescription(raw: string): string {
  try {
    const input = JSON.parse(raw) as Record<string, unknown>;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return '[REDACTED]';
    const fields = Object.entries(input);
    const targets = fields.filter(
      ([key, value]) =>
        ['path', 'filePath', 'command', 'CommandLine', 'query'].includes(key) &&
        typeof value === 'string',
    );
    const summary = targets.map(([key, value]) => [key, remoteText(String(value))].join(' = '));
    if (targets.length !== fields.length || !targets.length) summary.push('[REDACTED]');
    return summary.join('\n');
  } catch {
    return '[REDACTED]';
  }
}
