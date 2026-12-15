import type { EventLogger } from '@kiturone/kapibala';
import type { PresentationEvent } from '@kiturone/kapibala-host/view-model';
import type { RemoteHostEvent, RemoteTransport } from '../../shared/remote-contracts.js';
import type { ControlIdentity, Lane } from '../../shared/transport.js';
import type { DesktopSessionKernel } from '../session-kernel/session-kernel.js';
import type { Slot } from '../session-kernel/types.js';
import type { SettingsService } from '../settings-service.js';
import type { Workspaces } from '../workspaces.js';
import { type StreamingTextRedactor, clampText, remoteText } from './display-text.js';
import type { RemoteGrantStore } from './grants.js';
import type { LoadedHistory, RemoteHistory } from './history.js';
import type { RemoteCallContext } from './host-endpoint.js';
import { projectEvent } from './projection.js';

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
  /** 向主进程推送连接级或订阅级事件；返回 Promise<boolean> 时用于感知数据通道拥塞。 */
  emit(event: RemoteHostEvent, lane?: Lane): unknown;
}

/** 已授权连接的登记：连接级通知（工作区摘要）不依赖是否附着了会话。 */
export interface ConnectionRecord {
  readonly deviceKey: string;
  readonly transport: RemoteTransport;
}

/** 会话列表条目投影：剥离绝对路径与秘密，并合并内存槽位的运行与审批状态。 */
export function projectSessionItem(
  item: {
    readonly conversationId: string;
    readonly title: string;
    readonly lastActivityAt: number;
    readonly messageCount: number;
    readonly pinned?: boolean;
  },
  slot: Slot | undefined,
  kernel: DesktopSessionKernel,
  redact: (text: string) => string,
) {
  return {
    conversationId: item.conversationId,
    title: clampText(remoteText(redact(item.title)) || item.conversationId.slice(0, 8), 512),
    lastActivityAt: item.lastActivityAt,
    messageCount: item.messageCount,
    pinned: item.pinned === true,
    running: Boolean(slot?.run && slot.run.phase !== 'idle'),
    approvalCount: slot ? kernel.interactions.approvalsOf(slot).length : 0,
  };
}

/** 一个已附着会话的远程订阅；与本地 `slot.view` 完全独立，互不覆盖。 */
export interface Subscription {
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
  /** 远程订阅自身发出的连续事件序号，从 0 递增，不受本地已过滤事件影响。 */
  seq: number;
  /** 宿主展示槽位的来源水位，用于去重与槽位重启检测。 */
  sourceSeq: number;
  /** 当前槽位的流式脱敏缓冲，跨片段遮盖本机路径与凭据。 */
  streamRedactor?: StreamingTextRedactor;
  /** 当前数据源槽位；缺省表示只从落盘历史读取。 */
  slotId?: string;
  stopWatch: () => void;
  unsubscribeEvents?: () => void;
}

/** 远程发送前按需打开槽位；已打开时直接复用。 */
export async function ensureRemoteSlot(
  kernel: DesktopSessionKernel,
  subscription: Subscription,
): Promise<Slot> {
  const existing = kernel.findSlot(subscription.workspaceId, subscription.conversationId);
  if (existing) return existing;
  const opened = await kernel.open(
    subscription.workspaceId,
    subscription.conversationId,
    undefined,
    undefined,
    'remote',
  );
  return kernel.slot({ workspaceId: opened.workspaceId, sessionId: opened.sessionId });
}

/** 订阅和槽位都可能因断线而更换，回执仅在同设备、同宿主与同历史代际内可重查。 */
export function operationScope(ctx: RemoteCallContext, sub: Subscription, id: string): string {
  return JSON.stringify([
    ctx.generation.hostInstanceId,
    ctx.generation.controlEpoch,
    sub.deviceKey,
    sub.workspaceId,
    sub.conversationId,
    sub.history.epoch,
    sub.sessionEpoch,
    id,
  ]);
}

/**
 * 把一条宿主展示事件经有状态流式脱敏后，转成 0~2 条带连续远程序列的投影事件。
 * 前置约束：调用方已排除 `history_replaced` 并完成来源水位去重；`subscription.seq` 由本函数按需推进。
 * 设计取舍：流式尾部被暂存时返回空数组，块结束时先补发残留 `append` 再发 `block_stopped`，保证远程序列严格连续。
 */
export function projectSubscriptionEvents(
  subscription: Subscription,
  event: PresentationEvent,
  redact: (text: string) => string,
  streamRedactor: StreamingTextRedactor,
): Array<{ seq: number; projected: Record<string, unknown> }> {
  const out: Array<{ seq: number; projected: Record<string, unknown> }> = [];
  const pushProjected = (source: PresentationEvent, appendText?: string): void => {
    const seq = subscription.seq + 1;
    const projected = projectEvent(source, redact, {
      sequence: seq,
      ...(appendText !== undefined ? { appendText } : {}),
    });
    if (!projected) return;
    subscription.seq = seq;
    out.push({ seq, projected });
  };
  if (event.change.type === 'append') {
    const text = streamRedactor.push(
      event.change.messageId,
      event.change.blockId,
      event.change.kind,
      event.change.text,
    );
    if (text) pushProjected(event, text);
    return out;
  }
  if (event.change.type === 'block_stopped') {
    const flushed = streamRedactor.flushBlock(event.change.blockId);
    if (flushed) {
      pushProjected(
        {
          conversationId: event.conversationId,
          branchId: event.branchId,
          viewEpoch: event.viewEpoch,
          sequence: event.sequence,
          ...(event.operationId ? { operationId: event.operationId } : {}),
          change: {
            type: 'append',
            messageId: flushed.messageId,
            blockId: flushed.blockId,
            kind: flushed.kind,
            text: flushed.text,
          },
        },
        flushed.text,
      );
    }
  } else if (event.change.type === 'stream_reset') {
    streamRedactor.clearMessage(event.change.messageId);
  } else if (event.change.type === 'message_committed') {
    streamRedactor.clearMessage(event.change.message.id);
    if (event.change.provisionalId) streamRedactor.clearMessage(event.change.provisionalId);
  }
  pushProjected(event);
  return out;
}
