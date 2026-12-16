import type { ViewExternalConfigOption } from '@kiturone/kapibala-host/view-model';
import type {
  RemoteExternalSessionSummary,
  RemoteExternalSnapshot,
  RemoteHarnessEntry,
} from '../../shared/remote-window.js';
import type {
  InboxItem,
  WorkspaceHierarchyNode,
  WorkspaceHierarchyView,
  WorkspaceHistoryPage,
  WorkspaceSpace,
} from '../stores/workspace-store-types.js';
import type {
  RemoteModelEntry,
  RemoteProviderEntry,
  RemoteWorkspaceSessions,
} from './remote-model.js';

/** 与 `ModelHarnessPicker` 结构兼容的远程模型/厂商/外部代理只读条目（不引入 `.tsx` 依赖）。 */
export interface RemotePickerModelOption {
  readonly id: string;
  readonly name: string;
  readonly modelName: string;
  readonly providerKey: string;
  readonly supportsVision?: boolean;
}
export interface RemotePickerProviderOption {
  readonly key: string;
  readonly name: string;
}
export interface RemotePickerHarnessOption {
  readonly id: string;
  readonly name: string;
  readonly transport: RemoteHarnessEntry['transport'];
  readonly cachedConfigOptions?: readonly ViewExternalConfigOption[];
  readonly cachedConfigUpdatedAt?: number;
}

/** 构造远程会话在侧栏树与收件箱中使用的唯一键，区分原生与外部代理会话防止碰撞。 */
export function remoteSessionKey(
  workspaceId: string,
  sessionId: string,
  kind: 'native' | 'external' = 'native',
): string {
  return kind === 'external' ? `ext:${workspaceId}:${sessionId}` : `${workspaceId}:${sessionId}`;
}

function mapExternalTransportLabel(
  transport: RemoteExternalSessionSummary['transport'],
): 'ACP' | 'CLI' | 'App-Server' | 'RPC' {
  if (transport === 'acp') return 'ACP';
  if (transport === 'codex-app-server') return 'App-Server';
  if (transport === 'pi-rpc') return 'RPC';
  return 'CLI';
}

/**
 * 将远程工作区与原生/外部会话缓存投影为本机 `WorkspaceTree` / `InboxSection` 消费的视图模型。
 *
 * 设计取舍：
 * - 直接复用本机侧栏组件，不维护第二套远程工作区/会话树 UI；
 * - 原生会话支持重命名、置顶、删除，外部代理会话支持删除与跨空间收件箱直达。
 */
export function projectRemoteSidebar(
  workspaces: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  sessionsByWorkspace: Readonly<Record<string, RemoteWorkspaceSessions>>,
  externalSessionsByWorkspace: Readonly<
    Record<string, readonly RemoteExternalSessionSummary[]>
  > = {},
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
    const nativeNodes: WorkspaceHierarchyNode[] = items.map((session) => {
      const sessionKey = remoteSessionKey(ws.id, session.conversationId, 'native');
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
        canArchive: true,
        canRename: true,
        canPin: true,
        children: [],
      };
    });

    const extItems = externalSessionsByWorkspace[ws.id] ?? [];
    const extNodes: WorkspaceHierarchyNode[] = extItems.map((ext) => {
      const sessionKey = remoteSessionKey(ws.id, ext.id, 'external');
      const hasApproval = ext.pendingApprovalCount > 0 || ext.status === 'waiting_approval';
      const isRunning = ext.status === 'running' || ext.status === 'starting';
      const liveStatus = hasApproval
        ? ('waiting_approval' as const)
        : isRunning
          ? ('running' as const)
          : undefined;
      const statusText = hasApproval
        ? ext.pendingApprovalCount > 1
          ? `待审批 ${ext.pendingApprovalCount}`
          : '待审批'
        : isRunning
          ? '运行中'
          : undefined;

      if (liveStatus && statusText) {
        inboxItems.push({
          sessionKey,
          workspaceId: ws.id,
          workspaceName: ws.name,
          title: ext.title,
          status: liveStatus,
          badgeLabel: statusText,
          harnessLabel: ext.harnessName,
          approvalCount: ext.pendingApprovalCount,
          updatedAt: ext.updatedAt,
        });
      }

      return {
        sessionKey,
        kind: 'external',
        workspaceId: ws.id,
        id: ext.id,
        title: ext.title,
        pinned: false,
        lastActivityAt: ext.updatedAt,
        ...(liveStatus ? { liveStatus } : {}),
        ...(statusText ? { statusText } : {}),
        harnessLabel: ext.harnessName,
        transportLabel: mapExternalTransportLabel(ext.transport),
        canArchive: false,
        canRename: false,
        canPin: false,
        children: [],
      };
    });

    const rootNodes = [...nativeNodes, ...extNodes].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.lastActivityAt - a.lastActivityAt;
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

/** 将远程模型、厂商与外部代理目录映射为本机 `ModelHarnessPicker` 入参格式。 */
export function projectRemotePickerOptions(
  models: readonly RemoteModelEntry[],
  providers: readonly RemoteProviderEntry[],
  harnesses: readonly RemoteHarnessEntry[],
  liveExternalConfig?: {
    readonly harnessId: string;
    readonly configOptions?: RemoteExternalSnapshot['configOptions'];
  },
): {
  readonly models: RemotePickerModelOption[];
  readonly providers: RemotePickerProviderOption[];
  readonly harnesses: RemotePickerHarnessOption[];
} {
  const pickerModels: RemotePickerModelOption[] = models.map((item) => ({
    id: item.id,
    name: item.name,
    modelName: item.modelName ?? item.name,
    providerKey: item.providerKey ?? item.vendorName ?? 'other',
    ...(item.supportsVision ? { supportsVision: true } : {}),
  }));

  const providerMap = new Map<string, RemotePickerProviderOption>();
  for (const p of providers) providerMap.set(p.key, { key: p.key, name: p.name });
  for (const m of pickerModels) {
    if (!providerMap.has(m.providerKey)) {
      providerMap.set(m.providerKey, { key: m.providerKey, name: m.providerKey });
    }
  }

  const pickerHarnesses: RemotePickerHarnessOption[] = harnesses.map((h) => ({
    id: h.id,
    name: h.name,
    transport: h.transport,
    ...(liveExternalConfig?.harnessId === h.id && liveExternalConfig.configOptions
      ? { cachedConfigOptions: liveExternalConfig.configOptions }
      : h.cachedConfigOptions
        ? { cachedConfigOptions: h.cachedConfigOptions }
        : {}),
    ...(h.cachedConfigUpdatedAt !== undefined
      ? { cachedConfigUpdatedAt: h.cachedConfigUpdatedAt }
      : {}),
  }));

  return {
    models: pickerModels,
    providers: [...providerMap.values()],
    harnesses: pickerHarnesses,
  };
}
