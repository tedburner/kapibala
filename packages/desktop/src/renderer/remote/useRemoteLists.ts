import { type RefObject, useCallback } from 'react';
import type { RemoteWindowBridge } from './bridge.js';
import type { RemoteClientState, RemoteModelEntry, RemoteSessionItem } from './remote-model.js';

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
    async (refresh = false): Promise<void> => {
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
      directory,
      generation,
      lists,
      stateRef,
    ],
  );

  return { loadWorkspace, refreshSessions, bootstrap };
}
