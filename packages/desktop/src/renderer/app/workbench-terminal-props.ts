import type { Dispatch, SetStateAction } from 'react';
import type { DesktopAPI } from '../../shared/contracts.js';
import type { WorkbenchStageProps } from '../surfaces/workbench/index.js';
import { failureMessage } from './desktop-helpers.js';
import type { useDesktopRuntime } from './useDesktopRuntime.js';

type DesktopRuntime = ReturnType<typeof useDesktopRuntime>;
type TerminalSnapshot = NonNullable<DesktopRuntime['terminalBySession'][string]>;

/** 组装右侧工作台「终端」子页所需属性与 PTY RPC 动作集合。 */
export function buildWorkbenchTerminalProps(params: {
  readonly api: DesktopAPI;
  readonly workspaceId: string;
  readonly sessionKey: string;
  readonly repoLabel?: string;
  readonly currentTermSnap?: TerminalSnapshot;
  readonly selectedShell?: string;
  readonly terminalRestartGen: Readonly<Record<string, number>>;
  readonly setSelectedShellBySession: Dispatch<SetStateAction<Record<string, string>>>;
  readonly setTerminalRestartGen: Dispatch<SetStateAction<Record<string, number>>>;
  readonly setTerminalBySession: DesktopRuntime['setTerminalBySession'];
  readonly setError: (message: string) => void;
}): NonNullable<WorkbenchStageProps['terminalProps']> {
  const {
    api,
    workspaceId,
    sessionKey,
    repoLabel,
    currentTermSnap,
    selectedShell,
    terminalRestartGen,
    setSelectedShellBySession,
    setTerminalRestartGen,
    setTerminalBySession,
    setError,
  } = params;

  return {
    repoLabel,
    terminals: (currentTermSnap?.terminals ?? []).map((t) => ({
      ...t,
      generation: terminalRestartGen[`${sessionKey}:${t.id}`] ?? 0,
    })),
    activeTerminalId: currentTermSnap?.activeTerminalId,
    shells: currentTermSnap?.shells ?? [],
    selectedShell,
    unavailableReason: currentTermSnap?.unavailableReason,
    onSelectShell: (shellId) =>
      setSelectedShellBySession((prev) => ({ ...prev, [sessionKey]: shellId })),
    onSelectTerminal: (terminalId) =>
      setTerminalBySession((prev) => {
        const cur = prev[sessionKey];
        return cur ? { ...prev, [sessionKey]: { ...cur, activeTerminalId: terminalId } } : prev;
      }),
    onCreateTerminal: (shellId) => {
      void api.terminal
        .create({ workspaceId, sessionKey, ...(shellId ? { shellId } : {}) })
        .then((snap) => setTerminalBySession((prev) => ({ ...prev, [sessionKey]: snap })))
        .catch((e) => setError(failureMessage(e)));
    },
    onRestartTerminal: (terminalId) => {
      void api.terminal
        .create({
          workspaceId,
          sessionKey,
          replaceTerminalId: terminalId,
          ...(selectedShell ? { shellId: selectedShell } : {}),
        })
        .then((snap) => {
          const genKey = `${sessionKey}:${terminalId}`;
          setTerminalRestartGen((prev) => ({ ...prev, [genKey]: (prev[genKey] ?? 0) + 1 }));
          setTerminalBySession((prev) => ({ ...prev, [sessionKey]: snap }));
        })
        .catch((e) => setError(failureMessage(e)));
    },
    onWriteTerminal: (terminalId, data) => {
      void api.terminal.write({ workspaceId, sessionKey, terminalId, data }).catch(() => {});
    },
    onResizeTerminal: (terminalId, cols, rows) => {
      void api.terminal.resize({ workspaceId, sessionKey, terminalId, cols, rows }).catch(() => {});
    },
    onClearTerminal: (terminalId) => {
      void api.terminal
        .clear({ workspaceId, sessionKey, terminalId })
        .then(() =>
          setTerminalBySession((prev) => {
            const cur = prev[sessionKey];
            if (!cur) return prev;
            return {
              ...prev,
              [sessionKey]: {
                ...cur,
                terminals: cur.terminals.map((t) =>
                  t.id === terminalId ? { ...t, replayBuffer: '' } : t,
                ),
              },
            };
          }),
        )
        .catch(() => {});
    },
    onCloseTerminal: (terminalId) => {
      void api.terminal
        .close({ workspaceId, sessionKey, terminalId })
        .then((snap) => setTerminalBySession((prev) => ({ ...prev, [sessionKey]: snap })))
        .catch((e) => setError(failureMessage(e)));
    },
  };
}
