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

  return { loadWorkspace, refreshSessions };
}
