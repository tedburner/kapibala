import { type RefObject, useCallback, useEffect, useRef } from 'react';
import type {
  RemoteExternalSessionSummary,
  RemoteHarnessEntry,
} from '../../shared/remote-window.js';
import type { RemoteWindowBridge } from './bridge.js';
import type {
  RemoteClientState,
  RemoteModelEntry,
  RemoteOpenResult,
  RemoteProviderEntry,
  RemoteSessionItem,
  RemoteWorkspaceSessions,
} from './remote-model.js';

/** 同一主机的目录/摘要/模型通知合并窗口（毫秒），与远程设计文档 §5.1 一致。 */
export const REMOTE_NOTIFICATION_COALESCE_MS = 250;

/** 一次合并刷新可能涵盖的视图子集。 */
export interface RemoteRefreshMask {
  workspaces: boolean;
  sessions: boolean;
  models: boolean;
}

/**
 * 远程通知合并调度器：将同一主机 250ms 内的多次通知折算为单组刷新，且同一主机同时只保留一组在飞刷新。
 * 前置约束：调用方在断线或卸载时必须调用 `cancel()`，避免残留定时器在旧链路触发请求。
 * 失败边界：`run` 内部异常被吞并收口，不阻塞后续通知重新触发刷新。
 * 设计取舍：在飞期间到达的新通知只置脏标记、不并发重发，待当前在飞结束后再按同一 250ms 窗口补发一轮。
 */
export class RemoteRefreshCoalescer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private dirty: RemoteRefreshMask = { workspaces: false, sessions: false, models: false };

  constructor(
    private readonly run: (mask: Readonly<RemoteRefreshMask>) => Promise<void>,
    private readonly delayMs = REMOTE_NOTIFICATION_COALESCE_MS,
  ) {}

  /** 标记需要刷新的子集，并按合并窗口预约一次执行。 */
  schedule(kind: 'summary' | 'workspaces' | 'models'): void {
    if (kind === 'summary' || kind === 'workspaces') {
      this.dirty.workspaces = true;
      this.dirty.sessions = true;
    } else {
      this.dirty.models = true;
    }
    if (!this.timer && !this.inFlight) {
      this.arm();
    }
  }

  /** 取消未执行的定时器并清空待刷脏标记（重连/卸载时调用）。 */
  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.dirty = { workspaces: false, sessions: false, models: false };
  }

  private arm(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.delayMs);
  }

  private async flush(): Promise<void> {
    if (this.inFlight) return;
    const mask: RemoteRefreshMask = { ...this.dirty };
    this.dirty = { workspaces: false, sessions: false, models: false };
    if (!mask.workspaces && !mask.sessions && !mask.models) return;
    const task = this.run(mask)
      .catch(() => {
        // 后台刷新失败保留当前视图，由下一次通知或重连重试。
      })
      .finally(() => {
        if (this.inFlight === task) this.inFlight = undefined;
        if ((this.dirty.workspaces || this.dirty.sessions || this.dirty.models) && !this.timer) {
          this.arm();
        }
      });
    this.inFlight = task;
    await task;
  }
}

/** 目录与分页共用请求序号，页面切换或链路断开后丢弃旧结果，后台刷新失败保留上次列表。 */
export function useRemoteLists(
  bridge: RemoteWindowBridge | undefined,
  lists: RefObject<number>,
  stateRef: RefObject<RemoteClientState>,
  setState: (updater: (prev: RemoteClientState) => RemoteClientState) => void,
  patch: (next: Partial<RemoteClientState>) => void,
  fail: (error: unknown) => void,
  {
    directory,
    generation,
    detach,
    openSession,
  }: {
    directory: RefObject<number>;
    generation: RefObject<number>;
    detach: () => Promise<void>;
    openSession: (conversationId: string, workspaceId: string) => Promise<RemoteOpenResult>;
  },
) {
  const workspaceTickets = useRef(new Map<string, number>());

  const updateSessions = useCallback(
    (
      updater: (
        prev: Readonly<Record<string, RemoteWorkspaceSessions>>,
      ) => Readonly<Record<string, RemoteWorkspaceSessions>>,
    ) => {
      setState((prev) => ({ ...prev, sessionsByWorkspace: updater(prev.sessionsByWorkspace) }));
    },
    [setState],
  );

  const updateExternalSessions = useCallback(
    (
      updater: (
        prev: Readonly<Record<string, readonly RemoteExternalSessionSummary[]>>,
      ) => Readonly<Record<string, readonly RemoteExternalSessionSummary[]>>,
    ) => {
      setState((prev) => ({
        ...prev,
        externalSessionsByWorkspace: updater(prev.externalSessionsByWorkspace),
      }));
    },
    [setState],
  );

  /** 读取单个工作区的会话分页（及外部代理会话）并写入按工作区隔离的缓存。 */
  const loadWorkspaceSessions = useCallback(
    async (workspaceId: string, page = 1, reportError = false): Promise<void> => {
      if (!bridge) return;
      const epoch = lists.current;
      const ticket = (workspaceTickets.current.get(workspaceId) ?? 0) + 1;
      workspaceTickets.current.set(workspaceId, ticket);
      try {
        const [sessions, externalResult] = await Promise.all([
          bridge.call('session.list', { workspaceId, page }) as Promise<{
            items: RemoteSessionItem[];
            page: number;
            pages: number;
            total: number;
          }>,
          (
            bridge.call('external.list', { workspaceId }) as Promise<{
              items: RemoteExternalSessionSummary[];
            }>
          ).catch(() => undefined),
        ]);
        if (epoch !== lists.current || workspaceTickets.current.get(workspaceId) !== ticket) return;
        updateSessions((prev) => ({
          ...prev,
          [workspaceId]: {
            items: sessions.items,
            page: sessions.page,
            pages: sessions.pages,
            total: sessions.total,
          },
        }));
        if (Array.isArray(externalResult?.items)) {
          updateExternalSessions((prev) => ({ ...prev, [workspaceId]: externalResult.items }));
        }
      } catch (error) {
        if (
          reportError &&
          epoch === lists.current &&
          workspaceTickets.current.get(workspaceId) === ticket
        ) {
          fail(error);
        }
      }
    },
    [bridge, fail, lists, updateExternalSessions, updateSessions],
  );

  /** 拉取主机已启用的外部代理目录；旧版本主机不支持时静默降级为空列表。 */
  const refreshHarnesses = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    const epoch = lists.current;
    try {
      const result = (await bridge.call('harness.list', {})) as {
        harnesses?: RemoteHarnessEntry[];
      };
      if (epoch !== lists.current || !Array.isArray(result?.harnesses)) return;
      patch({ harnesses: result.harnesses });
    } catch {
      // 旧主机未实现 harness.list 时降级为仅展示原生模型。
    }
  }, [bridge, lists, patch]);

  /** 仅刷新指定工作区的模型与厂商目录，不中断会话订阅也不影响已输入草稿。 */
  const refreshModels = useCallback(
    async (workspaceId = stateRef.current.workspaceId): Promise<void> => {
      if (!bridge || !workspaceId) return;
      const epoch = lists.current;
      try {
        const catalog = (await bridge.call('model.list', { workspaceId })) as {
          models: RemoteModelEntry[];
          providers?: RemoteProviderEntry[];
          revision: string;
          defaultModelId?: string;
        };
        if (epoch !== lists.current || stateRef.current.workspaceId !== workspaceId) return;
        patch({
          models: catalog.models,
          providers: catalog.providers ?? [],
          modelRevision: catalog.revision,
          defaultModelId: catalog.defaultModelId,
        });
      } catch {
        // 目录刷新失败保留原错误提示，等待用户重试或下次切换工作区。
      }
    },
    [bridge, lists, patch, stateRef],
  );

  /** 并行刷新全部已授工作区当前页的会话列表，保持多工作区展开态实时更新。 */
  const refreshAllSessions = useCallback(
    async (
      workspaces: ReadonlyArray<{ readonly id: string }> = stateRef.current.workspaces,
    ): Promise<void> => {
      if (!bridge || workspaces.length === 0) return;
      const cached = stateRef.current.sessionsByWorkspace;
      await Promise.allSettled(
        workspaces.map((ws) => loadWorkspaceSessions(ws.id, cached[ws.id]?.page ?? 1)),
      );
    },
    [bridge, loadWorkspaceSessions, stateRef],
  );

  /** 目录变更与重新连接分开处理；已选工作区仍可用时保持会话订阅与在途回执。 */
  const bootstrap = useCallback(
    async (refresh = false, refreshCurrentSessions = false): Promise<void> => {
      if (!bridge) return;
      const ticket = ++directory.current;
      try {
        const result = (await bridge.call('workspace.list', {})) as {
          workspaces: Array<{ id: string; name: string }>;
        };
        if (ticket !== directory.current) return;
        const validIds = new Set(result.workspaces.map((item) => item.id));
        const { workspaceId: current, conversationId, workspaces } = stateRef.current;
        const workspaceId = current && validIds.has(current) ? current : result.workspaces[0]?.id;

        updateSessions((prev) => {
          const next: Record<string, RemoteWorkspaceSessions> = {};
          for (const [id, value] of Object.entries(prev)) {
            if (validIds.has(id)) next[id] = value;
          }
          return next;
        });
        updateExternalSessions((prev) => {
          const next: Record<string, readonly RemoteExternalSessionSummary[]> = {};
          for (const [id, value] of Object.entries(prev)) {
            if (validIds.has(id)) next[id] = value;
          }
          return next;
        });

        if (refresh && current && current === workspaceId && workspaces.length > 0) {
          patch({ workspaces: result.workspaces });
          if (refreshCurrentSessions) await refreshAllSessions(result.workspaces);
          return;
        }

        const selection = ++generation.current;
        if (current && current !== workspaceId) {
          lists.current++;
          void detach();
          patch({
            attached: false,
            loading: false,
            busy: false,
            models: [],
            approvals: [],
            messages: [],
            title: undefined,
          });
        }
        const resume = workspaceId && workspaceId === current ? conversationId : undefined;
        setState((prev) => ({
          ...prev,
          workspaces: result.workspaces,
          workspaceId,
          conversationId: resume,
          ...(workspaceId && !prev.expandedWorkspaces[workspaceId]
            ? { expandedWorkspaces: { ...prev.expandedWorkspaces, [workspaceId]: true } }
            : {}),
        }));
        if (result.workspaces.length > 0) {
          const cached = stateRef.current.sessionsByWorkspace;
          const restWorkspaces = result.workspaces.filter((ws) => ws.id !== workspaceId);
          // 优先拉取当前工作区的会话列表与目录，避免其它工作区的 Relay 往返阻塞首屏回显。
          await Promise.all([
            workspaceId
              ? loadWorkspaceSessions(workspaceId, cached[workspaceId]?.page ?? 1)
              : Promise.resolve(),
            refreshHarnesses(),
            workspaceId ? refreshModels(workspaceId) : Promise.resolve(),
          ]);
          if (restWorkspaces.length > 0) {
            void refreshAllSessions(restWorkspaces);
          }
          if (workspaceId && resume && selection === generation.current) {
            await openSession(resume, workspaceId);
          }
        }
      } catch (error) {
        if (ticket === directory.current) fail(error);
      }
    },
    [
      bridge,
      detach,
      fail,
      loadWorkspaceSessions,
      openSession,
      patch,
      refreshAllSessions,
      refreshHarnesses,
      refreshModels,
      directory,
      generation,
      lists,
      setState,
      stateRef,
      updateExternalSessions,
      updateSessions,
    ],
  );

  const runRefreshRef = useRef<(mask: Readonly<RemoteRefreshMask>) => Promise<void>>(
    async () => {},
  );
  runRefreshRef.current = async (mask) => {
    const tasks: Promise<void>[] = [];
    if (mask.workspaces) {
      tasks.push(bootstrap(true, mask.sessions));
    } else if (mask.sessions) {
      tasks.push(refreshAllSessions());
    }
    if (mask.models && stateRef.current.workspaceId) {
      tasks.push(refreshModels(stateRef.current.workspaceId));
    }
    await Promise.all(tasks);
  };

  const coalescerRef = useRef<RemoteRefreshCoalescer | undefined>(undefined);
  if (!coalescerRef.current) {
    coalescerRef.current = new RemoteRefreshCoalescer((mask) => runRefreshRef.current(mask));
  }

  useEffect(() => () => coalescerRef.current?.cancel(), []);

  const scheduleRefresh = useCallback((kind: 'summary' | 'workspaces' | 'models') => {
    coalescerRef.current?.schedule(kind);
  }, []);

  const cancelScheduledRefresh = useCallback(() => {
    coalescerRef.current?.cancel();
  }, []);

  /** 折叠或展开远程工作区，交互语义与本机 `WorkspaceStore.toggleWorkspaceExpanded` 一致。 */
  const toggleWorkspace = useCallback(
    (workspaceId: string): void => {
      const current = stateRef.current;
      const nextOpen = !(
        current.expandedWorkspaces[workspaceId] ?? workspaceId === current.workspaceId
      );
      setState((prev) => ({
        ...prev,
        expandedWorkspaces: { ...prev.expandedWorkspaces, [workspaceId]: nextOpen },
      }));
      if (nextOpen && !current.sessionsByWorkspace[workspaceId]) {
        void loadWorkspaceSessions(workspaceId, 1, true);
      }
    },
    [loadWorkspaceSessions, setState, stateRef],
  );

  return {
    loadWorkspaceSessions,
    refreshModels,
    refreshAllSessions,
    toggleWorkspace,
    bootstrap,
    scheduleRefresh,
    cancelScheduledRefresh,
  };
}
