import type { EventLogger } from '@kiturone/kapibala';
import type {
  BotRuntime,
  ExternalSessionService,
  TeamRuntime,
} from '@kiturone/kapibala-host/internal';
import type { PresentationEvent } from '@kiturone/kapibala-host/view-model';
import type { Output } from '../../shared/contracts.js';
import type { RemoteHostEvent, RemoteTransport } from '../../shared/remote-contracts.js';
import type { ControlIdentity, Lane } from '../../shared/wire-peer.js';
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
  readonly ledger?: import('../../daemon/operation-ledger.js').OperationLedger;
  readonly timeline?: import('../../daemon/timeline/source.js').TimelineSource;
  readonly workspaces: Workspaces;
  readonly settings: SettingsService;
  readonly kernel: DesktopSessionKernel;
  readonly grants: RemoteGrantStore;
  readonly history: RemoteHistory;
  /** 可选外部代理服务；接入后支持远程浏览、创建与操作 ACP / CLI 外部代理会话。 */
  readonly external?: ExternalSessionService;
  /** 可选 Bot 运行时提供方；用于 `bots_read` 远端只读摘要投影。 */
  readonly bots?: () => BotRuntime;
  /** 可选 Team 运行时提供方；用于 `teams_read` 远端只读摘要投影。 */
  readonly teams?: () => TeamRuntime;
  /** 可选原生会话重命名入口；缺省时回退到 `UNSUPPORTED_METHOD`。 */
  readonly renameSession?: (
    workspaceId: string,
    conversationId: string,
    title: string,
  ) => Promise<void>;
  /** 可选原生会话置顶入口；缺省时回退到 `UNSUPPORTED_METHOD`。 */
  readonly pinSession?: (
    workspaceId: string,
    conversationId: string,
    pinned: boolean,
  ) => Promise<void>;
  /** 可选原生会话删除入口；缺省时回退到 `UNSUPPORTED_METHOD`。 */
  readonly deleteSession?: (workspaceId: string, conversationId: string) => Promise<void>;
  /** 可选原生会话归档入口；缺省时回退到 `UNSUPPORTED_METHOD`。 */
  readonly archiveSession?: (workspaceId: string, conversationId: string) => Promise<void>;
  /** 可选工作区文件清单与只读文件内容读取（已做沙箱与脱敏）；`worktreeId` 存在时读取受管工作树。 */
  readonly listFiles?: (
    workspaceId: string,
    query?: string,
    worktreeId?: string,
  ) => { readonly files: string[] };
  readonly readFile?: (
    workspaceId: string,
    targetPath: string,
    worktreeId?: string,
  ) => { readonly path: string; readonly content: string; readonly truncated?: boolean };
  /** 可选图片附件暂存入口。 */
  readonly stageBlob?: (base64: string, name?: string) => Promise<Record<string, unknown>>;
  readonly stageWorkspaceFile?: (
    workspaceId: string,
    relativePath: string,
  ) => Promise<Record<string, unknown>>;
  /** 可选历史会话引用候选与检索。 */
  readonly referenceCandidates?: (workspaceId: string, limit?: number) => Promise<unknown>;
  readonly referenceSearch?: (
    workspaceId: string,
    query: string,
    limit?: number,
  ) => Promise<unknown>;
  /**
   * 可选会话检查点列表与 Diff 对比。
   * 前置约束：参数字段与 `@kiturone/kapibala-protocol/remote` 的 `CheckpointListParams` / `CheckpointDiffParams`
   * 一一对应（检查点以 `ordinal` 定位）；返回值即宿主契约的 `Output`，Diff 只含 `files[].patch`，无顶层 `patch`。
   */
  readonly listCheckpoints?: (params: {
    workspaceId: string;
    sessionId?: string;
    conversationId?: string;
    externalSessionId?: string;
  }) => Promise<Output<'checkpoint.list'>>;
  readonly diffCheckpoints?: (params: {
    workspaceId: string;
    sessionId?: string;
    conversationId?: string;
    externalSessionId?: string;
    ordinal?: number;
    fromOrdinal?: number;
    toOrdinal?: number;
    includeLiveWorktree?: boolean;
  }) => Promise<Output<'checkpoint.diff'>>;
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
  /** 每个原生订阅仅持有一路时间线，随订阅失效同步释放。 */
  timeline?: {
    id: string;
    sessionId: string;
    projectionId: string;
    peer: import('../../daemon/timeline/hub.js').TimelineDeliveryPeer;
    exclusive: boolean;
  };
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

/** 只用已授权设备、工作区、会话和持久分支代际定位回执。禁止按瞬态连接身份查询。 */
export function receiptScope(sub: Subscription) {
  return {
    subject: JSON.stringify([sub.deviceKey, sub.history.epoch]),
    workspaceId: sub.workspaceId,
    sessionId: sub.conversationId,
    epoch: 0,
  };
}

/** 内存和磁盘采用相同的稳定作用域，重连后仍需先通过当前订阅的授权检查。 */
export function operationScope(_ctx: RemoteCallContext, sub: Subscription, id: string): string {
  return JSON.stringify([receiptScope(sub), id]);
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
    // 增量客户端只维护跨帧脱敏缓冲，不生成第二份投影，也不消耗旧事件的序号。
    if (subscription.timeline?.exclusive) return;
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
