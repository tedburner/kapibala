import type { ToastItem } from '../ui/index.js';
import type { ArchivedUndoToast } from './useSessionLifecycle.js';

/** 从 App 运行时、会话动作与 i18n 构造全量 Toast 队列及关闭处理器。 */
export function useAppToastBindings(
  rt: {
    readonly activeExternal?: { readonly sessionId: string };
    readonly externalToasts: readonly {
      readonly id: string;
      readonly level: ToastItem['level'];
      readonly text: string;
      readonly workspaceId: string;
      readonly sessionId: string;
    }[];
    readonly dismissedNotices: Readonly<Record<string, boolean>>;
    readonly spacesRef: { readonly current: readonly { readonly id: string }[] };
    readonly setExternalToasts: (
      updater: (
        prev: readonly {
          readonly id: string;
          readonly level: ToastItem['level'];
          readonly text: string;
          readonly workspaceId: string;
          readonly sessionId: string;
        }[],
      ) => readonly {
        readonly id: string;
        readonly level: ToastItem['level'];
        readonly text: string;
        readonly workspaceId: string;
        readonly sessionId: string;
      }[],
    ) => void;
    readonly dismissNotice: (id: string) => void;
    readonly act: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  },
  actions: {
    readonly archiveToasts: readonly ArchivedUndoToast[];
    readonly undoArchiveToast: (item: ArchivedUndoToast) => void;
    readonly dismissArchiveToast: (id: string) => void;
    readonly openExternalSession: (sp: never, sessionId: string) => Promise<void>;
  },
  activeNotices: readonly {
    readonly id: string;
    readonly level: ToastItem['level'];
    readonly text: string;
  }[],
  labels: {
    readonly archiveTitleOf: (title: string) => string;
    readonly undo: string;
    readonly view: string;
  },
) {
  const toasts = buildAppToasts({
    archiveToasts: actions.archiveToasts,
    externalToasts: rt.externalToasts,
    activeExternalSessionId: rt.activeExternal?.sessionId,
    activeNotices,
    dismissedNotices: rt.dismissedNotices,
    archiveTitleOf: labels.archiveTitleOf,
    undoLabel: labels.undo,
    viewLabel: labels.view,
    onUndoArchive: actions.undoArchiveToast,
    onViewExternal: (workspaceId, sessionId, toastId) => {
      rt.setExternalToasts((prev) => prev.filter((x) => x.id !== toastId));
      const sp = rt.spacesRef.current.find((s) => s.id === workspaceId);
      if (sp) void rt.act(() => actions.openExternalSession(sp as never, sessionId));
    },
  });
  const onDismissToast = (id: string) =>
    dismissAppToast(id, {
      dismissNotice: rt.dismissNotice,
      dismissExternal: (raw) => rt.setExternalToasts((p) => p.filter((x) => x.id !== raw)),
      dismissArchive: actions.dismissArchiveToast,
    });
  return { toasts, onDismissToast } as const;
}

/** 统一分发通知关闭事件（归档撤销 / 后台外部代理 / 当前会话诊断）。 */
export function dismissAppToast(
  id: string,
  handlers: {
    readonly dismissNotice: (noticeId: string) => void;
    readonly dismissExternal: (extId: string) => void;
    readonly dismissArchive: (archiveId: string) => void;
  },
): void {
  if (id.startsWith('notice:')) handlers.dismissNotice(id.slice('notice:'.length));
  else if (id.startsWith('ext:')) handlers.dismissExternal(id.slice('ext:'.length));
  else if (id.startsWith('archive:')) handlers.dismissArchive(id.slice('archive:'.length));
}

/** 汇总归档撤销通知、后台外部代理通知与当前会话诊断通知为统一 `ToastItem[]` 列表。 */
export function buildAppToasts(params: {
  readonly archiveToasts: readonly ArchivedUndoToast[];
  readonly externalToasts: readonly {
    readonly id: string;
    readonly level: ToastItem['level'];
    readonly text: string;
    readonly workspaceId: string;
    readonly sessionId: string;
  }[];
  readonly activeExternalSessionId?: string;
  readonly activeNotices: readonly {
    readonly id: string;
    readonly level: ToastItem['level'];
    readonly text: string;
  }[];
  readonly dismissedNotices: Readonly<Record<string, boolean>>;
  readonly archiveTitleOf: (title: string) => string;
  readonly undoLabel: string;
  readonly viewLabel: string;
  readonly onUndoArchive: (item: ArchivedUndoToast) => void;
  readonly onViewExternal: (workspaceId: string, sessionId: string, toastId: string) => void;
}): readonly ToastItem[] {
  return [
    ...params.archiveToasts.map((item) => ({
      id: `archive:${item.id}`,
      level: 'info' as const,
      title: params.archiveTitleOf(item.title),
      actionLabel: params.undoLabel,
      durationMs: 5000,
      onAction: () => params.onUndoArchive(item),
    })),
    ...params.externalToasts
      .filter((item) => item.sessionId !== params.activeExternalSessionId)
      .map((item) => ({
        id: `ext:${item.id}`,
        level: item.level,
        title: item.text,
        actionLabel: params.viewLabel,
        onAction: () => params.onViewExternal(item.workspaceId, item.sessionId, item.id),
      })),
    ...params.activeNotices
      .filter((n) => !params.dismissedNotices[n.id])
      .map((n) => ({ id: `notice:${n.id}`, level: n.level, title: n.text, durationMs: 3000 })),
  ];
}
