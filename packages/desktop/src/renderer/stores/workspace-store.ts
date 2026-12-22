import type {
  ViewExternalSession,
  ViewExternalTransport,
} from '@kiturone/kapibala-host/view-model';
import { create } from 'zustand';
import { buildExternalSessionKey, buildNativeSessionKey } from '../adapters/unified-thread.js';
import type {
  InboxItem,
  SessionLiveStatusEntry,
  SessionLiveStatusKind,
  WorkspaceHierarchyNode,
  WorkspaceHierarchyView,
  WorkspaceHistoryPage,
  WorkspaceNativeSessionItem,
  WorkspaceSessionDelegation,
  WorkspaceSessionWorktree,
  WorkspaceSnapshotSyncPayload,
  WorkspaceSpace,
  WorkspaceStoreBridge,
} from './workspace-store-types.js';

export type {
  InboxItem,
  SessionLiveStatusEntry,
  SessionLiveStatusKind,
  WorkspaceHierarchyNode,
  WorkspaceHierarchyView,
  WorkspaceHistoryPage,
  WorkspaceNativeSessionItem,
  WorkspaceSessionDelegation,
  WorkspaceSessionWorktree,
  WorkspaceSnapshotSyncPayload,
  WorkspaceSpace,
  WorkspaceStoreBridge,
};

/** `WorkspaceStore` 状态与动作契约。 */
export interface WorkspaceStoreState {
  readonly spaces: readonly WorkspaceSpace[];
  readonly activeWorkspaceId: string | null;
  readonly historiesByWorkspace: Readonly<Record<string, WorkspaceHistoryPage>>;
  readonly externalByWorkspace: Readonly<Record<string, readonly ViewExternalSession[]>>;
  readonly liveStatuses: Readonly<Record<string, SessionLiveStatusEntry>>;
  readonly expandedWorkspaces: Readonly<Record<string, boolean>>;
  setBridge: (bridge: WorkspaceStoreBridge) => void;
  setSpaces: (spaces: readonly WorkspaceSpace[]) => void;
  setActiveWorkspaceId: (workspaceId: string | null) => void;
  toggleWorkspaceExpanded: (workspaceId: string) => void;
  setWorkspaceHistory: (workspaceId: string, page: WorkspaceHistoryPage) => void;
  setExternalSessions: (workspaceId: string, items: readonly ViewExternalSession[]) => void;
  upsertLiveStatus: (entry: SessionLiveStatusEntry) => void;
  removeLiveStatus: (sessionKey: string) => void;
  clearLiveStatuses: () => void;
  /** 单次事务批量同步空间、历史、外部会话与实时状态，避免多次 store 提交引发级联重渲染。 */
  syncSnapshot: (payload: WorkspaceSnapshotSyncPayload) => void;
  refreshSpaces: () => Promise<void>;
  loadHistoryPage: (workspaceId: string, page?: number) => Promise<void>;
}

const EMPTY_INBOX: readonly InboxItem[] = Object.freeze([]);
const EMPTY_NODES: readonly WorkspaceHierarchyNode[] = Object.freeze([]);
const STATUS_PRIORITY: Readonly<Record<SessionLiveStatusKind, number>> = {
  waiting_approval: 0,
  running: 1,
  watch_triggered: 2,
};
const TRANSPORT_BADGE: Readonly<
  Record<ViewExternalTransport, 'ACP' | 'CLI' | 'App-Server' | 'RPC'>
> = { acp: 'ACP', 'claude-cli': 'CLI', 'codex-app-server': 'App-Server', 'pi-rpc': 'RPC' };
const inboxBadgeOf = (status: SessionLiveStatusKind, count: number): string =>
  status === 'waiting_approval'
    ? count > 1
      ? `待审批 ${count}`
      : '待审批'
    : status === 'running'
      ? '运行中'
      : '监视已触发';

/**
 * 聚合全空间动态运行收件箱条目（`waiting_approval -> running -> watch_triggered`）；
 * 空闲时返回冻结空数组以使 `InboxSection` 零高度隐藏（017 §6.1）。
 */
export function selectInboxItems(
  state: Pick<WorkspaceStoreState, 'spaces' | 'liveStatuses' | 'externalByWorkspace'>,
): readonly InboxItem[] {
  const spaceNames = new Map(state.spaces.map((s) => [s.id, s.name]));
  const merged = new Map<string, InboxItem>();

  for (const entry of Object.values(state.liveStatuses)) {
    const count = Math.max(entry.status === 'waiting_approval' ? 1 : 0, entry.approvalCount ?? 0);
    merged.set(entry.sessionKey, {
      sessionKey: entry.sessionKey,
      workspaceId: entry.workspaceId,
      workspaceName: entry.workspaceName ?? spaceNames.get(entry.workspaceId) ?? '工作区',
      title: entry.title.trim() || '未命名对话',
      status: entry.status,
      badgeLabel: inboxBadgeOf(entry.status, count),
      harnessLabel: entry.harnessLabel,
      approvalCount: count,
      updatedAt: entry.updatedAt,
    });
  }

  for (const [workspaceId, externals] of Object.entries(state.externalByWorkspace)) {
    for (const ext of externals) {
      const isWaiting = ext.pendingApprovalCount > 0 || ext.status === 'waiting_approval';
      const isRunning =
        ext.status === 'starting' || ext.status === 'running' || ext.status === 'cancelling';
      if (!isWaiting && !isRunning) continue;
      const sessionKey = buildExternalSessionKey(ext.id);
      if (merged.has(sessionKey)) continue;
      const status: SessionLiveStatusKind = isWaiting ? 'waiting_approval' : 'running';
      const count = isWaiting ? Math.max(1, ext.pendingApprovalCount) : 0;
      merged.set(sessionKey, {
        sessionKey,
        workspaceId,
        workspaceName: spaceNames.get(workspaceId) ?? '工作区',
        title: ext.title.trim() || `${ext.harnessName} 会话`,
        status,
        badgeLabel: inboxBadgeOf(status, count),
        harnessLabel: ext.harnessName,
        approvalCount: count,
        updatedAt: ext.updatedAt,
      });
    }
  }

  if (merged.size === 0) return EMPTY_INBOX;
  return [...merged.values()].sort((a, b) => {
    const diff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    return diff !== 0 ? diff : b.updatedAt - a.updatedAt;
  });
}

/**
 * 构建指定空间的层级会话树：委派子会话缩进挂载于父会话 `children`（前缀 `↳`），空临时组自动隐藏。
 */
export function selectWorkspaceHierarchy(
  state: Pick<WorkspaceStoreState, 'historiesByWorkspace' | 'externalByWorkspace' | 'liveStatuses'>,
  workspaceId: string,
): WorkspaceHierarchyView {
  const historyItems = state.historiesByWorkspace[workspaceId]?.items ?? [];
  const externals = state.externalByWorkspace[workspaceId] ?? [];
  const persistedIds = new Set(historyItems.map((item) => item.conversationId));
  const parentLookup = new Map<string, WorkspaceNativeSessionItem>();
  for (const item of historyItems) {
    parentLookup.set(item.conversationId, item);
    if (item.sessionId) parentLookup.set(item.sessionId, item);
  }

  const childrenByParent = new Map<string, WorkspaceHierarchyNode[]>();
  const buildNativeNode = (
    item: WorkspaceNativeSessionItem,
    children: readonly WorkspaceHierarchyNode[] = EMPTY_NODES,
  ): WorkspaceHierarchyNode => {
    const sessionKey = buildNativeSessionKey(workspaceId, item.conversationId);
    const live = state.liveStatuses[sessionKey];
    const isRunning = live?.status === 'running' || live?.status === 'waiting_approval';
    return {
      sessionKey,
      kind: 'native',
      workspaceId,
      id: item.conversationId,
      title: item.title.trim() || '未命名对话',
      pinned: Boolean(item.pinned),
      lastActivityAt: item.lastActivityAt,
      liveStatus: live?.status,
      statusText: live
        ? inboxBadgeOf(live.status, live.approvalCount ?? 0)
        : item.delegation
          ? '✓ 完成'
          : undefined,
      worktree: item.worktree,
      diffSummary:
        item.diffSummary && (item.diffSummary.additions > 0 || item.diffSummary.deletions > 0)
          ? item.diffSummary
          : undefined,
      delegationTaskName: item.delegation?.taskName,
      canArchive: !isRunning,
      canPin: !item.delegation,
      canRename: true,
      children,
    };
  };

  const rootNativeItems: WorkspaceNativeSessionItem[] = [];
  for (const item of historyItems) {
    const parent = item.delegation ? parentLookup.get(item.delegation.parentSessionId) : undefined;
    if (parent && parent.conversationId !== item.conversationId) {
      const bucket = childrenByParent.get(parent.conversationId) ?? [];
      bucket.push(buildNativeNode(item));
      childrenByParent.set(parent.conversationId, bucket);
    } else {
      rootNativeItems.push(item);
    }
  }

  const nativeNodes = rootNativeItems.map((item) =>
    buildNativeNode(item, childrenByParent.get(item.conversationId) ?? EMPTY_NODES),
  );
  const externalNodes: WorkspaceHierarchyNode[] = externals.map((ext) => {
    const sessionKey = buildExternalSessionKey(ext.id);
    const isWaiting = ext.pendingApprovalCount > 0 || ext.status === 'waiting_approval';
    const isRunning =
      ext.status === 'starting' || ext.status === 'running' || ext.status === 'cancelling';
    const liveStatus: SessionLiveStatusKind | undefined = isWaiting
      ? 'waiting_approval'
      : isRunning
        ? 'running'
        : state.liveStatuses[sessionKey]?.status;
    return {
      sessionKey,
      kind: 'external',
      workspaceId,
      id: ext.id,
      title: ext.title.trim() || `${ext.harnessName} 会话`,
      pinned: false,
      lastActivityAt: ext.updatedAt,
      liveStatus,
      statusText: liveStatus
        ? inboxBadgeOf(liveStatus, Math.max(1, ext.pendingApprovalCount))
        : ext.status === 'failed'
          ? '失败'
          : undefined,
      harnessLabel: ext.harnessName,
      transportLabel: TRANSPORT_BADGE[ext.transport],
      canArchive: !isRunning && !isWaiting,
      canPin: false,
      canRename: false,
      children: EMPTY_NODES,
    };
  });

  const rootNodes = [...nativeNodes, ...externalNodes].sort((a, b) =>
    a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.lastActivityAt - a.lastActivityAt,
  );
  const temporaryNodes: WorkspaceHierarchyNode[] = Object.values(state.liveStatuses)
    .filter(
      (entry) =>
        entry.workspaceId === workspaceId &&
        Boolean(entry.conversationId) &&
        (!persistedIds.has(entry.conversationId!) || entry.isTemporary),
    )
    .map((entry) => ({
      sessionKey: entry.sessionKey,
      kind: 'native',
      workspaceId,
      id: entry.conversationId!,
      title: entry.title.trim() || '未命名对话',
      pinned: false,
      lastActivityAt: entry.updatedAt,
      liveStatus: entry.status,
      statusText: inboxBadgeOf(entry.status, entry.approvalCount ?? 0),
      canArchive: false,
      canPin: false,
      canRename: false,
      children: EMPTY_NODES,
    }));

  return {
    workspaceId,
    temporaryNodes,
    showTemporaryGroup: temporaryNodes.length > 0,
    rootNodes,
  };
}

/** 创建隔离的 `WorkspaceStore` 实例。 */
export function createWorkspaceStore(initialBridge: WorkspaceStoreBridge = {}) {
  let bridge = initialBridge;
  return create<WorkspaceStoreState>((set, get) => ({
    spaces: [],
    activeWorkspaceId: null,
    historiesByWorkspace: {},
    externalByWorkspace: {},
    liveStatuses: {},
    expandedWorkspaces: {},
    setBridge: (nextBridge) => {
      bridge = nextBridge;
    },
    setSpaces: (spaces) =>
      set((state) => ({
        spaces,
        activeWorkspaceId:
          state.activeWorkspaceId && spaces.some((s) => s.id === state.activeWorkspaceId)
            ? state.activeWorkspaceId
            : (spaces[0]?.id ?? null),
      })),
    setActiveWorkspaceId: (workspaceId) =>
      set((state) => ({
        activeWorkspaceId: workspaceId,
        expandedWorkspaces: workspaceId
          ? { ...state.expandedWorkspaces, [workspaceId]: true }
          : state.expandedWorkspaces,
      })),
    toggleWorkspaceExpanded: (workspaceId) =>
      set((state) => ({
        expandedWorkspaces: {
          ...state.expandedWorkspaces,
          [workspaceId]: !(
            state.expandedWorkspaces[workspaceId] ?? workspaceId === state.activeWorkspaceId
          ),
        },
      })),
    setWorkspaceHistory: (workspaceId, page) =>
      set((state) => ({
        historiesByWorkspace: { ...state.historiesByWorkspace, [workspaceId]: page },
      })),
    setExternalSessions: (workspaceId, items) =>
      set((state) => ({
        externalByWorkspace: { ...state.externalByWorkspace, [workspaceId]: items },
      })),
    upsertLiveStatus: (entry) =>
      set((state) => ({ liveStatuses: { ...state.liveStatuses, [entry.sessionKey]: entry } })),
    removeLiveStatus: (sessionKey) =>
      set((state) => {
        if (!(sessionKey in state.liveStatuses)) return state;
        const next = { ...state.liveStatuses };
        delete next[sessionKey];
        return { liveStatuses: next };
      }),
    clearLiveStatuses: () => set({ liveStatuses: {} }),
    syncSnapshot: (p) =>
      set((s) => ({
        spaces: p.spaces,
        activeWorkspaceId: p.activeWorkspaceId,
        expandedWorkspaces:
          p.activeWorkspaceId && !s.expandedWorkspaces[p.activeWorkspaceId]
            ? { ...s.expandedWorkspaces, [p.activeWorkspaceId]: true }
            : s.expandedWorkspaces,
        historiesByWorkspace: { ...s.historiesByWorkspace, ...p.historiesByWorkspace },
        externalByWorkspace: { ...s.externalByWorkspace, ...p.externalByWorkspace },
        liveStatuses: p.liveStatuses,
      })),
    refreshSpaces: async () => {
      if (!bridge.listSpaces) return;
      get().setSpaces(await bridge.listSpaces());
    },
    loadHistoryPage: async (workspaceId, page = 1) => {
      if (!bridge.loadHistoryPage) return;
      get().setWorkspaceHistory(workspaceId, await bridge.loadHistoryPage(workspaceId, page));
    },
  }));
}

/**
 * 将工作区写入侧栏列表并保持既有项目顺序稳定：已存在时原地更新，避免点击切换项目触发重排；
 * 新增默认空间置顶，新增项目空间追加在末尾。
 */
export function upsertWorkspaceSpace<T extends Pick<WorkspaceSpace, 'id' | 'kind'>>(
  previous: readonly T[],
  space: T,
): T[] {
  if (previous.some((item) => item.id === space.id)) {
    return previous.map((item) => (item.id === space.id ? space : item));
  }
  return space.kind === 'default' ? [space, ...previous] : [...previous, space];
}

/** 渲染进程默认单例 `WorkspaceStore` Hook。 */
export const useWorkspaceStore = createWorkspaceStore();
