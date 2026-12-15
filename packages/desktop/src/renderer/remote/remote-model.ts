import {
  type PresentationEvent,
  type PresentationState,
  type ViewMessage,
  reducePresentation,
} from '@kiturone/kapibala-host/view-model';
import type {
  RemoteApproval,
  RemoteHostTransport,
  RemoteLinkPhase,
  RemoteSnapshot,
  RemoteWindowBinding,
} from '../../shared/remote-window.js';
import type {
  InboxItem,
  WorkspaceHierarchyNode,
  WorkspaceHierarchyView,
  WorkspaceHistoryPage,
  WorkspaceSpace,
} from '../stores/workspace-store-types.js';

/** 模型目录条目：与协议 `model.list` 结果同形的渲染层收窄视图。 */
export interface RemoteModelEntry {
  readonly id: string;
  readonly name: string;
  readonly vendorName?: string;
  readonly supportsVision?: boolean;
  readonly supportsThinking?: boolean;
}

/** 远程窗口的会话条目；只保留列表渲染需要的字段，不复用本机会话树结构。 */
export interface RemoteSessionItem {
  readonly conversationId: string;
  readonly title: string;
  readonly lastActivityAt: number;
  readonly messageCount: number;
  readonly pinned: boolean;
  readonly running: boolean;
  readonly approvalCount: number;
}

/** 单个远程工作区的会话分页快照，供侧栏复用 `WorkspaceTree` 展开多个工作区。 */
export interface RemoteWorkspaceSessions {
  readonly items: RemoteSessionItem[];
  readonly page: number;
  readonly pages: number;
  readonly total: number;
}

/** 远程窗口的全部可变状态；写入只发生在 hook 内，组件按只读方式消费。 */
export interface RemoteClientState {
  binding?: RemoteWindowBinding;
  phase: RemoteLinkPhase;
  transport?: RemoteHostTransport;
  reason?: string;
  workspaces: Array<{ id: string; name: string }>;
  workspaceId?: string;
  models: RemoteModelEntry[];
  modelRevision?: string;
  defaultModelId?: string;
  /** 按工作区缓存的会话分页，支撑侧栏同时展开多个工作区并独立翻页。 */
  sessionsByWorkspace: Readonly<Record<string, RemoteWorkspaceSessions>>;
  /** 各工作区折叠/展开状态；未记录的工作区默认仅展开当前活跃工作区。 */
  expandedWorkspaces: Readonly<Record<string, boolean>>;
  conversationId?: string;
  title?: string;
  messages: readonly ViewMessage[];
  approvals: RemoteApproval[];
  running: boolean;
  historyCursor?: string;
  truncated: boolean;
  loading: boolean;
  busy: boolean;
  attached: boolean;
  confirmed: number;
  error?: string;
}

// 主窗口切换主机或设置会卸载视图。只在当前进程按主机隔离未确认的操作号，不保存正文。
const pendingByHost = new Map<string, Map<string, string>>();

/** 只在重新附着相同主机和会话后核对原操作，独立窗口的状态不与别的渲染进程共享。 */
export function pendingOperations(hostId: string): Map<string, string> {
  let operations = pendingByHost.get(hostId);
  if (!operations) {
    operations = new Map();
    pendingByHost.set(hostId, operations);
  }
  return operations;
}

/** 成功移除配对才清理记录；旧异步回执只可能持有已移出的 Map。 */
export function forgetPendingOperations(hostId: string): void {
  pendingByHost.delete(hostId);
}

/** 首次绑定前禁用所有会话操作。 */
export const INITIAL_REMOTE_STATE: RemoteClientState = {
  phase: 'connecting',
  workspaces: [],
  models: [],
  sessionsByWorkspace: {},
  expandedWorkspaces: {},
  messages: [],
  approvals: [],
  running: false,
  truncated: false,
  loading: false,
  busy: false,
  attached: false,
  confirmed: 0,
};

/** 构造远程会话在侧栏树与收件箱中使用的唯一键，确保跨工作区会话不会碰撞。 */
export function remoteSessionKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}:${conversationId}`;
}

/**
 * 将远程工作区与按工作区缓存的会话分页投影为本机 `WorkspaceTree` / `InboxSection` 消费的视图模型。
 *
 * 设计取舍：
 * - 直接复用本机侧栏组件，不维护第二套远程工作区/会话树 UI；
 * - 远程会话暂不开放本地重命名、置顶、归档等写操作，相关能力标记统一置 `false`。
 */
export function projectRemoteSidebar(
  workspaces: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  sessionsByWorkspace: Readonly<Record<string, RemoteWorkspaceSessions>>,
): {
  readonly spaces: WorkspaceSpace[];
  readonly hierarchies: Record<string, WorkspaceHierarchyView>;
  readonly historiesByWorkspace: Record<string, WorkspaceHistoryPage>;
  readonly inboxItems: InboxItem[];
} {
  const spaces: WorkspaceSpace[] = [];
  const hierarchies: Record<string, WorkspaceHierarchyView> = {};
  const historiesByWorkspace: Record<string, WorkspaceHistoryPage> = {};
  const inboxItems: InboxItem[] = [];

  for (const ws of workspaces) {
    spaces.push({
      id: ws.id,
      kind: 'project',
      name: ws.name,
      root: ws.name,
      trusted: true,
      trustToken: '',
    });

    const pageData = sessionsByWorkspace[ws.id];
    const items = pageData?.items ?? [];
    const rootNodes: WorkspaceHierarchyNode[] = items.map((session) => {
      const sessionKey = remoteSessionKey(ws.id, session.conversationId);
      const hasApproval = session.approvalCount > 0;
      const liveStatus = hasApproval
        ? ('waiting_approval' as const)
        : session.running
          ? ('running' as const)
          : undefined;
      const statusText = hasApproval
        ? session.approvalCount > 1
          ? `待审批 ${session.approvalCount}`
          : '待审批'
        : session.running
          ? '运行中'
          : undefined;

      if (liveStatus && statusText) {
        inboxItems.push({
          sessionKey,
          workspaceId: ws.id,
          workspaceName: ws.name,
          title: session.title,
          status: liveStatus,
          badgeLabel: statusText,
          approvalCount: session.approvalCount,
          updatedAt: session.lastActivityAt,
        });
      }

      return {
        sessionKey,
        kind: 'native',
        workspaceId: ws.id,
        id: session.conversationId,
        title: session.title,
        pinned: session.pinned,
        lastActivityAt: session.lastActivityAt,
        ...(liveStatus ? { liveStatus } : {}),
        ...(statusText ? { statusText } : {}),
        canArchive: false,
        canRename: false,
        canPin: false,
        children: [],
      };
    });

    hierarchies[ws.id] = {
      workspaceId: ws.id,
      rootNodes,
      temporaryNodes: [],
      showTemporaryGroup: false,
    };

    if (pageData) {
      historiesByWorkspace[ws.id] = {
        items: [],
        page: pageData.page,
        pages: pageData.pages,
        total: pageData.total,
      };
    }
  }

  inboxItems.sort((a, b) => {
    const rank = (status: InboxItem['status']) => (status === 'waiting_approval' ? 0 : 1);
    const diff = rank(a.status) - rank(b.status);
    return diff !== 0 ? diff : b.updatedAt - a.updatedAt;
  });

  return { spaces, hierarchies, historiesByWorkspace, inboxItems };
}

/** 生成一次发送的幂等键；渲染进程不一定有 `crypto.randomUUID`，逐段兜底到随机字节。 */
export function operationId(): string {
  const cryptoLike = globalThis.crypto;
  if (cryptoLike?.randomUUID) return cryptoLike.randomUUID();
  const bytes = cryptoLike.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** 把桥接拒绝原因收敛成固定错误码；未知异常不向用户泄漏内部措辞。 */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : 'REMOTE_FAILED';
}

/**
 * 把主机快照转成展示状态。
 * 前置约束：视图身份先留空——快照不携带分支与展示代际，必须由第一条增量补齐；
 *   在补齐之前到达的增量按「同一次附着」处理，补齐之后只接受同一分支。
 * 设计取舍：快照与增量共用宿主归约器，临时消息、流式块与历史替换的合并规则只有一份。
 */
export function toPresentation(snapshot: RemoteSnapshot): PresentationState {
  return {
    identity: { conversationId: snapshot.conversationId, branchId: '', viewEpoch: -1 },
    sequence: snapshot.sequence,
    messages: [...snapshot.messages],
    pendingMessages: [...snapshot.pendingMessages],
    order: [...snapshot.order],
    expanded: {},
    notices: [...snapshot.notices],
    ...(snapshot.operation ? { operation: snapshot.operation } : {}),
    ...(snapshot.todos ? { todos: snapshot.todos } : {}),
    ...(snapshot.retryStatus ? { retryStatus: snapshot.retryStatus } : {}),
  };
}

/**
 * 校验远程序列连续性并归约一条会话增量；跳号时返回 `'gap'` 提示调用方重新拉取权威快照。
 */
export function reduceRemoteEvent(
  current: PresentationState,
  params: unknown,
): { status: 'gap' } | { status: 'ignored' } | { status: 'updated'; state: PresentationState } {
  const payload = params as { seq?: number; event?: PresentationEvent };
  const event = payload.event;
  if (!event || typeof event !== 'object') return { status: 'ignored' };
  const seq = typeof payload.seq === 'number' ? payload.seq : event.sequence;
  if (seq <= current.sequence) return { status: 'ignored' };
  if (seq > current.sequence + 1) return { status: 'gap' };
  const base = !current.identity.branchId
    ? {
        ...current,
        identity: {
          conversationId: event.conversationId,
          branchId: event.branchId,
          viewEpoch: event.viewEpoch,
        },
      }
    : current;
  if (base.identity.branchId !== event.branchId) return { status: 'ignored' };
  const next = reducePresentation(base, event);
  return next === base ? { status: 'ignored' } : { status: 'updated', state: next };
}
