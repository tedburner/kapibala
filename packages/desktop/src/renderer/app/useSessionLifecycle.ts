import { useState } from 'react';
import type { DesktopAPI } from '../../shared/contracts.js';
import { buildExternalSessionKey, buildNativeSessionKey } from '../adapters/index.js';
import {
  type WorkspaceHierarchyNode,
  useDiffAnnotationStore,
  useSessionStore,
  useSettingsStore,
  useShellStore,
} from '../stores/index.js';
import type { ExternalSessionDeleteTarget, SessionTarget } from '../surfaces/dialogs/index.js';
import { failureMessage } from './desktop-helpers.js';
import type { OpenedSession, useDesktopRuntime } from './useDesktopRuntime.js';

type RuntimeBag = ReturnType<typeof useDesktopRuntime>;

const scopeOf = (opened: OpenedSession) => ({
  workspaceId: opened.workspaceId,
  sessionId: opened.sessionId,
});

/** 归档成功后的可撤销通知条目，支持 5 秒内一键恢复原生或外部代理会话。 */
export interface ArchivedUndoToast {
  readonly id: string;
  readonly kind: 'native' | 'external';
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly title: string;
}

/**
 * 会话生命周期与确认弹窗状态子 Hook（改名、置顶、直接归档与撤销、永久删除确认、分叉摘要、取消运行、外部进程停止）。
 */
export function useSessionLifecycle(api: DesktopAPI, rt: RuntimeBag) {
  const [pendingRename, setPendingRename] = useState<
    SessionTarget & { readonly kind?: 'native' | 'external' }
  >();
  const [pendingArchive, setPendingArchive] = useState<
    SessionTarget & { readonly kind?: 'native' | 'external' }
  >();
  const [pendingDelete, setPendingDelete] = useState<SessionTarget>();
  const [pendingExternalDelete, setPendingExternalDelete] = useState<ExternalSessionDeleteTarget>();
  const [archiveToasts, setArchiveToasts] = useState<readonly ArchivedUndoToast[]>([]);

  const refreshAllSpaces = async () => {
    for (const sp of rt.spaces) if (sp.trusted) await rt.refreshHistory(sp);
    rt.bumpArchiveRevision();
  };

  const pruneSessionRendererState = (sessionKey: string) => {
    useShellStore.getState().clearSessionWorkbench(sessionKey);
    useDiffAnnotationStore.getState().clearSessionAnnotations(sessionKey);
    rt.clearSessionTerminals(sessionKey);
  };

  const pushArchiveToast = (
    kind: 'native' | 'external',
    workspaceId: string,
    sessionId: string,
    title: string,
  ) => {
    const id = `${kind}:${workspaceId}:${sessionId}`;
    setArchiveToasts((prev) => [
      ...prev.filter((item) => item.id !== id),
      { id, kind, workspaceId, sessionId, title },
    ]);
  };

  const dismissArchiveToast = (id: string) => {
    setArchiveToasts((prev) => prev.filter((item) => item.id !== id));
  };

  const undoArchiveToast = (toast: ArchivedUndoToast) =>
    void rt.act(async () => {
      dismissArchiveToast(toast.id);
      if (toast.kind === 'external') {
        await api.external.unarchive({
          workspaceId: toast.workspaceId,
          sessionId: toast.sessionId,
        });
        await rt.refreshExternalList(toast.workspaceId);
        rt.bumpArchiveRevision();
        return;
      }
      await api.session.restore({
        workspaceId: toast.workspaceId,
        conversationId: toast.sessionId,
      });
      await refreshAllSpaces();
    });

  const executeArchive = (
    workspaceId: string,
    conversationId: string,
    title = '未命名对话',
    kind: 'native' | 'external' = 'native',
  ) =>
    void rt.act(async () => {
      if (kind === 'external') {
        await api.external.archive({ workspaceId, sessionId: conversationId });
        pruneSessionRendererState(buildExternalSessionKey(conversationId));
        if (rt.activeExternalRef.current?.sessionId === conversationId) {
          await rt.detachActiveExternal();
          useSessionStore.getState().openLaunchpad();
        }
        await rt.refreshExternalList(workspaceId);
        rt.bumpArchiveRevision();
        pushArchiveToast('external', workspaceId, conversationId, title);
        return;
      }
      await api.session.archive({ workspaceId, conversationId });
      pruneSessionRendererState(buildNativeSessionKey(workspaceId, conversationId));
      if (rt.opened?.workspaceId === workspaceId && rt.opened.conversationId === conversationId) {
        rt.setOpened(undefined);
        await rt.client.clear();
        useSessionStore.getState().openLaunchpad();
      }
      await refreshAllSpaces();
      pushArchiveToast('native', workspaceId, conversationId, title);
    });

  const executeNativeDelete = (workspaceId: string, conversationId: string) =>
    void rt.act(async () => {
      await api.session.delete({ workspaceId, conversationId });
      pruneSessionRendererState(buildNativeSessionKey(workspaceId, conversationId));
      if (rt.opened?.workspaceId === workspaceId && rt.opened.conversationId === conversationId) {
        rt.setOpened(undefined);
        await rt.client.clear();
        useSessionStore.getState().openLaunchpad();
      }
      await refreshAllSpaces();
    });

  const executeExternalDelete = (workspaceId: string, sessionId: string) =>
    void rt.act(async () => {
      await api.external.delete({ workspaceId, sessionId });
      pruneSessionRendererState(buildExternalSessionKey(sessionId));
      if (rt.activeExternalRef.current?.sessionId === sessionId) {
        await rt.detachActiveExternal();
        useSessionStore.getState().openLaunchpad();
      }
      await rt.refreshExternalList(workspaceId);
    });

  return {
    pendingRename,
    setPendingRename,
    pendingArchive,
    setPendingArchive,
    pendingDelete,
    setPendingDelete,
    pendingExternalDelete,
    setPendingExternalDelete,
    archiveToasts,
    dismissArchiveToast,
    undoArchiveToast,
    refreshAllSpaces,
    closeCurrentSession: () =>
      rt.act(async () => {
        if (rt.activeExternal) {
          await rt.detachActiveExternal();
          useSessionStore.getState().openLaunchpad();
          return;
        }
        if (!rt.opened) return;
        const closing = rt.opened;
        await api.session.close(scopeOf(closing));
        pruneSessionRendererState(
          buildNativeSessionKey(closing.workspaceId, closing.conversationId),
        );
        rt.setOpened(undefined);
        await rt.client.clear();
        useSessionStore.getState().openLaunchpad();
        await rt.refreshHistory();
      }),
    branchWithSummary: () =>
      rt.opened &&
      void rt.act(async () => {
        await api.session.branchWithSummary({
          workspaceId: rt.opened!.workspaceId,
          conversationId: rt.opened!.conversationId,
        });
        await rt.client.resync();
        await rt.refreshHistory();
      }),
    forkSession: () =>
      rt.opened &&
      void rt.act(async () => {
        await api.run.command({ ...scopeOf(rt.opened!), input: '/branch' });
        await rt.client.resync();
        await rt.refreshHistory();
      }),
    openTurnCheckpointDiff: (turnOrdinal: number) => {
      if (!rt.activeThread) return;
      useShellStore.getState().openWorkbenchTab(rt.activeThread.sessionKey, {
        kind: 'diff',
        targetKey: `cp:${turnOrdinal}`,
        payload: { turnOrdinal },
      });
    },
    cancelActiveRun: () => {
      if (rt.activeThread?.sessionKey) {
        useSessionStore.getState().markScopeCancelled(rt.activeThread.sessionKey);
      }
      if (rt.activeExternal) {
        void api.external
          .cancel({
            workspaceId: rt.activeExternal.workspaceId,
            sessionId: rt.activeExternal.sessionId,
          })
          .catch((e) => rt.setError(failureMessage(e)));
      } else if (rt.opened && rt.run) {
        void api.run
          .cancel({ ...scopeOf(rt.opened), runId: rt.run.runId })
          .catch((e) => rt.setError(failureMessage(e)));
      }
    },
    renameActiveSession:
      rt.opened || rt.activeExternal
        ? (nextTitle: string) =>
            rt.act(async () => {
              if (rt.activeExternal) {
                const cur = rt.activeExternal;
                await api.external.rename({
                  workspaceId: cur.workspaceId,
                  sessionId: cur.sessionId,
                  title: nextTitle,
                });
                rt.setActiveExternal((prev) =>
                  prev && prev.sessionId === cur.sessionId
                    ? {
                        ...prev,
                        snapshot: {
                          ...prev.snapshot,
                          session: { ...prev.snapshot.session, title: nextTitle },
                        },
                      }
                    : prev,
                );
                await rt.refreshExternalList(cur.workspaceId);
                return;
              }
              await api.session.rename({
                workspaceId: rt.opened!.workspaceId,
                conversationId: rt.opened!.conversationId,
                title: nextTitle,
              });
              await rt.refreshHistory();
            })
        : undefined,
    confirmRename: (title: string) => {
      if (!pendingRename) return;
      const target = pendingRename;
      setPendingRename(undefined);
      void rt.act(async () => {
        if (target.kind === 'external') {
          await api.external.rename({
            workspaceId: target.workspaceId,
            sessionId: target.conversationId,
            title,
          });
          rt.setActiveExternal((prev) =>
            prev && prev.sessionId === target.conversationId
              ? {
                  ...prev,
                  snapshot: {
                    ...prev.snapshot,
                    session: { ...prev.snapshot.session, title },
                  },
                }
              : prev,
          );
          await rt.refreshExternalList(target.workspaceId);
          return;
        }
        await api.session.rename({
          workspaceId: target.workspaceId,
          conversationId: target.conversationId,
          title,
        });
        const sp = rt.spaces.find((s) => s.id === target.workspaceId);
        if (sp) await rt.refreshHistory(sp);
      });
    },
    confirmArchive: () => {
      if (!pendingArchive) return;
      const target = pendingArchive;
      setPendingArchive(undefined);
      executeArchive(target.workspaceId, target.conversationId, target.title, target.kind);
    },
    confirmDelete: () => {
      if (!pendingDelete) return;
      const target = pendingDelete;
      setPendingDelete(undefined);
      executeNativeDelete(target.workspaceId, target.conversationId);
    },
    confirmExternalDelete: () => {
      if (!pendingExternalDelete) return;
      const target = pendingExternalDelete;
      setPendingExternalDelete(undefined);
      executeExternalDelete(target.workspaceId, target.sessionId);
    },
    archiveNode: (
      workspaceId: string,
      conversationId: string,
      title = '未命名对话',
      kind: 'native' | 'external' = 'native',
    ) => {
      if (useSettingsStore.getState().confirmations.archiveSession) {
        setPendingArchive({ workspaceId, conversationId, title, kind });
        return;
      }
      executeArchive(workspaceId, conversationId, title, kind);
    },
    requestDeleteNode: (node: WorkspaceHierarchyNode) => {
      const needConfirm = useSettingsStore.getState().confirmations.deleteSession;
      if (node.kind === 'external') {
        if (!needConfirm) {
          executeExternalDelete(node.workspaceId, node.id);
          return;
        }
        setPendingExternalDelete({
          workspaceId: node.workspaceId,
          sessionId: node.id,
          harnessName: node.harnessLabel ?? '外部代理',
          title: node.title,
        });
      } else {
        if (!needConfirm) {
          executeNativeDelete(node.workspaceId, node.id);
          return;
        }
        setPendingDelete({
          workspaceId: node.workspaceId,
          conversationId: node.id,
          title: node.title,
        });
      }
    },
    togglePinNode: (workspaceId: string, conversationId: string, currentlyPinned: boolean) =>
      void rt.act(async () => {
        await api.session.pin({ workspaceId, conversationId, pinned: !currentlyPinned });
        const sp = rt.spaces.find((s) => s.id === workspaceId);
        if (sp) await rt.refreshHistory(sp);
      }),
    closeActiveExternalProcess: () =>
      rt.activeExternal &&
      void rt.act(async () => {
        const cur = rt.activeExternal!;
        await api.external.close({ workspaceId: cur.workspaceId, sessionId: cur.sessionId });
        rt.clearSessionTerminals(buildExternalSessionKey(cur.sessionId));
        const snap = await api.external.snapshot({
          workspaceId: cur.workspaceId,
          sessionId: cur.sessionId,
        });
        rt.setActiveExternal((prev) =>
          prev && prev.sessionId === cur.sessionId ? { ...prev, snapshot: snap } : prev,
        );
        await rt.refreshExternalList(cur.workspaceId);
      }),
  };
}
