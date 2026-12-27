import { useEffect } from 'react';
import type { DesktopAPI } from '../../shared/contracts.js';
import { applyExternalDelta } from '../../shared/external-delta.js';
import { applyDesktopPreferencesToDom, useSettingsStore } from '../stores/index.js';
import type { PreferredShellId } from '../surfaces/settings/index.js';
import { emitTerminalStreamData } from '../surfaces/workbench/index.js';
import { DesktopLedgerBridge } from './desktop-ledger-bridge.js';
import { subscribeExternal } from './external-subscription.js';
import { rememberDecision } from './review-decisions.js';
import type { ActiveExternalState, SessionTerminalSnapshotMap } from './useDesktopRuntime.js';

export interface ExternalToastNotice {
  readonly id: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly text: string;
  readonly level: 'info' | 'warning' | 'error';
}

/**
 * 订阅 `DesktopAPI.onEvent` 的外部代理状态变更、常规偏好同步、提醒吐司与保活 PTY 终端流事件。
 */
export function useDesktopEventStream(params: {
  readonly api: DesktopAPI;
  readonly activeExternalRef: React.MutableRefObject<ActiveExternalState | undefined>;
  readonly setActiveExternal: React.Dispatch<React.SetStateAction<ActiveExternalState | undefined>>;
  readonly setExternalToasts: React.Dispatch<React.SetStateAction<readonly ExternalToastNotice[]>>;
  readonly setTerminalBySession: React.Dispatch<React.SetStateAction<SessionTerminalSnapshotMap>>;
  readonly setPreferredShell?: React.Dispatch<React.SetStateAction<PreferredShellId>>;
  readonly refreshExternalList: (spaceId?: string) => Promise<void>;
  readonly detachActiveExternal: () => Promise<void>;
}): void {
  const {
    api,
    activeExternalRef,
    setActiveExternal,
    setExternalToasts,
    setTerminalBySession,
    setPreferredShell,
    refreshExternalList,
    detachActiveExternal,
  } = params;

  useEffect(() => {
    const ledger = new DesktopLedgerBridge();
    const off = api.onEvent((event) => {
      if (event.type === 'approval.reviewed') return rememberDecision(event);
      if (event.type === 'preferences.changed') {
        useSettingsStore.getState().hydratePreferences(event.preferences);
        setPreferredShell?.(event.preferences.general.preferredShell);
        return;
      }
      if (event.type === 'theme.changed') {
        const s = useSettingsStore.getState();
        applyDesktopPreferencesToDom({
          themeMode: s.themeMode,
          systemMode: event.mode,
          resolvedLocale: s.resolvedLocale,
          typography: s.typography,
          codeWordWrap: s.general.codeWordWrap,
        });
        return;
      }
      if (event.type === 'external.listChanged') {
        void refreshExternalList(event.workspaceId);
        return;
      }
      if (
        event.type === 'external.delta' &&
        event.baseSequence === activeExternalRef.current?.snapshot.sequence
      ) {
        const prev = activeExternalRef.current;
        if (
          !prev ||
          prev.subscriptionId !== event.subscriptionId ||
          event.sequence < prev.snapshot.sequence
        )
          return;
        const now = Date.now();
        for (const msg of event.upsertedMessages)
          ledger.markLiveWrite(event.sessionId, msg.id, now);
        const mergedSnapshot = applyExternalDelta(prev.snapshot, event);
        const next = { ...prev, snapshot: mergedSnapshot };
        activeExternalRef.current = next;
        // 推送为增量事件。立即推进水位，流式文本仅提交窗口内最新投影，审批和终态同步显示。
        ledger.pushSnapshot(event.subscriptionId, () => {
          const latest = activeExternalRef.current;
          if (latest?.subscriptionId === event.subscriptionId) setActiveExternal(latest);
        });
        if (
          !next.snapshot.messages.some((m) => m.state === 'streaming') ||
          next.snapshot.approvals.length ||
          prev.snapshot.approvals.length ||
          next.snapshot.session.status !== prev.snapshot.session.status
        )
          ledger.flushStream(event.subscriptionId);
        return;
      }
      if (event.type === 'external.snapshotInvalidated' || event.type === 'external.delta') {
        if (
          event.type === 'external.delta' &&
          event.sequence <= (activeExternalRef.current?.snapshot.sequence ?? -1)
        )
          return;
        ledger.flushStream(event.subscriptionId);
        const cur = activeExternalRef.current;
        if (!cur || cur.subscriptionId !== event.subscriptionId) return;
        const requestedAt = Date.now();
        const nextSubId = crypto.randomUUID();
        void subscribeExternal(api, {
          workspaceId: cur.workspaceId,
          sessionId: cur.sessionId,
          subscriptionId: nextSubId,
        })
          .then((snapshot) => {
            ledger.flushStream(event.subscriptionId);
            const latest = activeExternalRef.current;
            if (!latest || latest.subscriptionId !== event.subscriptionId) {
              void api.external.unsubscribe(nextSubId).catch(() => {});
              return;
            }
            const reconciledMessages = ledger.reconcileSnapshot(
              cur.sessionId,
              latest.snapshot.messages,
              snapshot.messages,
              requestedAt,
            );
            const updated = {
              ...latest,
              subscriptionId: nextSubId,
              snapshot:
                latest.snapshot.sequence > snapshot.sequence
                  ? latest.snapshot
                  : { ...snapshot, messages: [...reconciledMessages] },
            };
            activeExternalRef.current = updated;
            setActiveExternal(updated);
            void api.external.unsubscribe(event.subscriptionId).catch(() => {});
          })
          .catch(() => {});
        return;
      }
      if (event.type === 'external.attention') {
        if (activeExternalRef.current?.sessionId === event.sessionId) return;
        const text =
          event.kind === 'approval_requested'
            ? `${event.harnessName} 请求授权 · ${event.title || '外部任务'}`
            : event.kind === 'turn_failed'
              ? `${event.harnessName} 任务失败 · ${event.title || '外部任务'}`
              : `${event.harnessName} 已完成本轮 · ${event.title || '外部任务'}`;
        const level =
          event.kind === 'turn_failed'
            ? 'error'
            : event.kind === 'approval_requested'
              ? 'warning'
              : 'info';
        const toastId = crypto.randomUUID();
        setExternalToasts((prev) =>
          [
            {
              id: toastId,
              workspaceId: event.workspaceId,
              sessionId: event.sessionId,
              text,
              level,
            } as const,
            ...prev,
          ].slice(0, 4),
        );
        if (event.kind === 'turn_completed') {
          window.setTimeout(() => {
            setExternalToasts((prev) => prev.filter((t) => t.id !== toastId));
          }, 5000);
        }
        return;
      }
      if (event.type === 'terminal.data') {
        // 增量输出直接写入模块级回放缓冲并推送给已挂载 XtermViewport，严禁触发 React state 重渲染。
        emitTerminalStreamData(event.sessionKey, event.terminalId, event.data);
        return;
      }
      if (event.type === 'terminal.exit') {
        setTerminalBySession((prev) => {
          const snap = prev[event.sessionKey];
          if (!snap) return prev;
          return {
            ...prev,
            [event.sessionKey]: {
              ...snap,
              terminals: snap.terminals.map((t) =>
                t.id === event.terminalId
                  ? { ...t, status: 'exited', exitCode: event.exitCode }
                  : t,
              ),
            },
          };
        });
      }
    });
    return () => {
      off();
      ledger.dispose();
      void detachActiveExternal();
    };
  }, [
    activeExternalRef,
    api,
    detachActiveExternal,
    refreshExternalList,
    setActiveExternal,
    setExternalToasts,
    setPreferredShell,
    setTerminalBySession,
  ]);
}

/** 渲染可能落后于待刷的流式快照；仅同一订阅可沿用更新的序号。 */
export function latestExternal(newest?: ActiveExternalState, rendered?: ActiveExternalState) {
  return newest &&
    rendered &&
    newest.subscriptionId === rendered.subscriptionId &&
    newest.snapshot.sequence > rendered.snapshot.sequence
    ? newest
    : rendered;
}
