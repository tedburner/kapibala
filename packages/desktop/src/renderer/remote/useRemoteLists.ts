import { type RefObject, useCallback, useEffect, useRef } from 'react';
import type { RemoteWindowBridge } from './bridge.js';
import type { RemoteClientState, RemoteModelEntry, RemoteSessionItem } from './remote-model.js';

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
    openSession: (conversationId: string, workspaceId: string) => Promise<void>;
  },
) {
  /** 读取一个工作区的模型目录与会话首页。 */
  const loadWorkspace = useCallback(
    async (workspaceId: string, page = 1): Promise<void> => {
      if (!bridge) return;
      const ticket = ++lists.current;
      patch({ workspaceId, loading: true, error: undefined });
      try {
        const [catalog, sessions] = await Promise.all([
          bridge.call('model.list', { workspaceId }) as Promise<{
            models: RemoteModelEntry[];
            revision: string;
            defaultModelId?: string;
          }>,
          bridge.call('session.list', { workspaceId, page }) as Promise<{
            items: RemoteSessionItem[];
            page: number;
            pages: number;
            total: number;
          }>,
        ]);
        if (ticket !== lists.current) return;
        patch({
          models: catalog.models,
          modelRevision: catalog.revision,
          defaultModelId: catalog.defaultModelId,
          sessions: sessions.items,
          sessionPage: sessions.page,
          sessionPages: sessions.pages,
          sessionTotal: sessions.total,
          loading: false,
        });
      } catch (error) {
        if (ticket === lists.current) fail(error);
      }
    },
    [bridge, fail, patch, lists],
  );

  /** 仅刷新当前工作区的模型目录，不中断会话订阅也不影响已输入草稿。 */
  const refreshModels = useCallback(
    async (workspaceId = stateRef.current.workspaceId): Promise<void> => {
      if (!bridge || !workspaceId) return;
      try {
        const catalog = (await bridge.call('model.list', { workspaceId })) as {
          models: RemoteModelEntry[];
          revision: string;
          defaultModelId?: string;
        };
        if (stateRef.current.workspaceId !== workspaceId) return;
        patch({
          models: catalog.models,
          modelRevision: catalog.revision,
          defaultModelId: catalog.defaultModelId,
        });
      } catch {
        // 目录刷新失败保留原错误提示，等待用户重试或下次切换工作区。
      }
    },
    [bridge, patch, stateRef],
  );

  const refreshSessions = useCallback(async (): Promise<void> => {
    const { workspaceId, sessionPage } = stateRef.current;
    if (!bridge || !workspaceId || stateRef.current.loading) return;
    const ticket = ++lists.current;
    try {
      const sessions = (await bridge.call('session.list', {
        workspaceId,
        page: sessionPage,
      })) as { items: RemoteSessionItem[]; page: number; pages: number; total: number };
      if (ticket !== lists.current) return;
      patch({
        sessions: sessions.items,
        sessionPage: sessions.page,
        sessionPages: sessions.pages,
        sessionTotal: sessions.total,
      });
    } catch {
      // 列表刷新失败不覆盖当前会话视图；下一次阶段或摘要事件会再试。
    }
  }, [bridge, patch, lists, stateRef]);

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
        const { workspaceId: current, conversationId, sessionPage, workspaces } = stateRef.current;
        const workspaceId =
          current && result.workspaces.some((item) => item.id === current)
            ? current
            : result.workspaces[0]?.id;
        if (refresh && current && current === workspaceId && workspaces.length > 0) {
          patch({ workspaces: result.workspaces });
          if (refreshCurrentSessions) await refreshSessions();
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
            sessions: [],
            models: [],
            approvals: [],
            messages: [],
            title: undefined,
          });
        }
        const resume = workspaceId && workspaceId === current ? conversationId : undefined;
        patch({ workspaces: result.workspaces, workspaceId, conversationId: resume });
        if (workspaceId) {
          await loadWorkspace(workspaceId, resume ? sessionPage : 1);
          if (resume && selection === generation.current) await openSession(resume, workspaceId);
        }
      } catch (error) {
        if (ticket === directory.current) fail(error);
      }
    },
    [
      bridge,
      detach,
      fail,
      loadWorkspace,
      openSession,
      patch,
      refreshSessions,
      directory,
      generation,
      lists,
      stateRef,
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
      tasks.push(refreshSessions());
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

  return {
    loadWorkspace,
    refreshModels,
    refreshSessions,
    bootstrap,
    scheduleRefresh,
    cancelScheduledRefresh,
  };
}
