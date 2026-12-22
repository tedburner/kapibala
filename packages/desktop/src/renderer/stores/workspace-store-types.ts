import type { ViewExternalSession } from '@kiturone/kapibala-host/view-model';

/** 登记空间（默认空间或项目空间）视图契约。 */
export interface WorkspaceSpace {
  readonly id: string;
  readonly kind: 'default' | 'project';
  readonly name: string;
  readonly root: string;
  readonly trusted: boolean;
  readonly trustToken: string;
  readonly recentId?: string;
  readonly createdAt?: number;
  readonly gitCapable?: boolean;
}

/** 本地 `/delegate` 委派子会话的父级归属摘要（D3.2）。 */
export interface WorkspaceSessionDelegation {
  readonly parentSessionId: string;
  readonly parentTitle?: string;
  readonly taskName: string;
}

/** 会话绑定的受管 Git Worktree 摘要。 */
export interface WorkspaceSessionWorktree {
  readonly id: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly baseRef?: string;
}

/** 空间历史分页内的单条本地会话条目。 */
export interface WorkspaceNativeSessionItem {
  readonly conversationId: string;
  readonly sessionId?: string;
  readonly title: string;
  readonly messageCount: number;
  readonly lastActivityAt: number;
  readonly pinned?: boolean;
  readonly unavailableReason?: string;
  readonly delegation?: WorkspaceSessionDelegation;
  readonly worktree?: WorkspaceSessionWorktree;
  readonly diffSummary?: { readonly additions: number; readonly deletions: number };
}

/** 单空间本地会话分页快照。 */
export interface WorkspaceHistoryPage {
  readonly items: readonly WorkspaceNativeSessionItem[];
  readonly page: number;
  readonly pages: number;
  readonly total: number;
}

/** 动态收件箱与侧栏胶囊的实时活跃类别（优先级：`waiting_approval > running > watch_triggered`）。 */
export type SessionLiveStatusKind = 'waiting_approval' | 'running' | 'watch_triggered';

/** 宿主运行句柄与后台监视触发器汇总后的活跃会话条目。 */
export interface SessionLiveStatusEntry {
  readonly sessionKey: string;
  readonly workspaceId: string;
  readonly workspaceName?: string;
  readonly conversationId?: string;
  readonly externalSessionId?: string;
  readonly title: string;
  readonly harnessLabel?: string;
  readonly status: SessionLiveStatusKind;
  readonly approvalCount?: number;
  readonly watchCount?: number;
  readonly isTemporary?: boolean;
  readonly updatedAt: number;
}

/** `InboxSection` 消费的单条动态收件箱项；全空间空闲时返回空数组使收件箱完全不占位（017 §6.1）。 */
export interface InboxItem {
  readonly sessionKey: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly title: string;
  readonly status: SessionLiveStatusKind;
  readonly badgeLabel: string;
  readonly harnessLabel?: string;
  readonly approvalCount: number;
  readonly updatedAt: number;
}

/** `WorkspaceTree` 渲染的层级会话树节点：委派子会话挂载于父会话 `children` 下（前缀 `↳`）。 */
export interface WorkspaceHierarchyNode {
  readonly sessionKey: string;
  readonly kind: 'native' | 'external';
  readonly workspaceId: string;
  readonly id: string;
  readonly title: string;
  readonly pinned: boolean;
  readonly lastActivityAt: number;
  readonly liveStatus?: SessionLiveStatusKind;
  readonly statusText?: string;
  readonly harnessLabel?: string;
  readonly transportLabel?: 'ACP' | 'CLI' | 'App-Server' | 'RPC';
  readonly worktree?: WorkspaceSessionWorktree;
  readonly diffSummary?: { readonly additions: number; readonly deletions: number };
  readonly delegationTaskName?: string;
  readonly canArchive: boolean;
  readonly canPin: boolean;
  readonly canRename: boolean;
  readonly children: readonly WorkspaceHierarchyNode[];
}

/** 单空间层级会话树投影：`showTemporaryGroup` 在无临时对话时恒为 `false`（禁渲染「暂无临时对话」）。 */
export interface WorkspaceHierarchyView {
  readonly workspaceId: string;
  readonly temporaryNodes: readonly WorkspaceHierarchyNode[];
  readonly showTemporaryGroup: boolean;
  readonly rootNodes: readonly WorkspaceHierarchyNode[];
}

/** 可注入的宿主工作区桥接接口，解耦 Electron Preload 以便在纯 Node 环境单测全部行为。 */
export interface WorkspaceStoreBridge {
  readonly listSpaces?: () => Promise<readonly WorkspaceSpace[]>;
  readonly loadHistoryPage?: (workspaceId: string, page: number) => Promise<WorkspaceHistoryPage>;
  readonly renameSession?: (wsId: string, convId: string, title: string) => Promise<void>;
  readonly pinSession?: (wsId: string, convId: string, pinned: boolean) => Promise<void>;
  readonly archiveSession?: (wsId: string, convId: string) => Promise<void>;
  readonly deleteSession?: (wsId: string, convId: string) => Promise<void>;
  readonly deleteExternalSession?: (wsId: string, sessionId: string) => Promise<void>;
}

/** `syncSnapshot` 批量同步载荷契约。 */
export interface WorkspaceSnapshotSyncPayload {
  readonly spaces: readonly WorkspaceSpace[];
  readonly activeWorkspaceId: string | null;
  readonly historiesByWorkspace: Readonly<Record<string, WorkspaceHistoryPage>>;
  readonly externalByWorkspace: Readonly<Record<string, readonly ViewExternalSession[]>>;
  readonly liveStatuses: Readonly<Record<string, SessionLiveStatusEntry>>;
}
