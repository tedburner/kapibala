/**
 * @fileoverview 主工作区双栏分屏宿主包装器（连接 `SplitPaneContainer`、`useSplitPaneState` 与会话实时摘要）。
 *
 * 设计取舍：独立封装双栏分屏与副栏会话预览渲染，避免 `AppShell.tsx` 超过 450 行硬上限。
 */

import type { ReactNode } from 'react';
import { useSessionStore } from '../../stores/index.js';
import { SplitPaneContainer } from './SplitPaneContainer.js';
import { useSplitPaneState } from './useSplitPaneState.js';

/** `WorkspaceStageHost` 入参。 */
export interface WorkspaceStageHostProps {
  readonly activeSessionKey: string | null;
  readonly isWorkspace: boolean;
  readonly primary: ReactNode;
  readonly onSelectSplitSession?: (sessionKey: string) => void;
}

/**
 * 在工作区视图下启用双栏分屏容器（支持 `Cmd/Ctrl+\` 切换、侧栏菜单打开与侧栏拖拽会话到右缘分屏）。
 */
export function WorkspaceStageHost({
  activeSessionKey,
  isWorkspace,
  primary,
  onSelectSplitSession,
}: WorkspaceStageHostProps) {
  const split = useSplitPaneState(activeSessionKey);
  const activeThread = useSessionStore((s) => s.activeThread);
  if (!isWorkspace) return <>{primary}</>;

  const secondaryTitle =
    activeThread && activeThread.sessionKey === split.secondarySessionKey
      ? activeThread.title
      : split.secondarySessionKey;

  const secondaryNode =
    split.splitOpen && split.secondarySessionKey ? (
      <div
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-[var(--text-secondary)]"
        data-testid="split-pane-secondary"
      >
        <div className="border-b border-[var(--border-subtle)] pb-2 pr-8">
          <div className="truncate text-sm font-medium text-[var(--text-primary)]">
            {secondaryTitle || split.secondarySessionKey}
          </div>
          <div className="mt-0.5 text-xs text-[var(--text-tertiary)]">
            按 ⌘\ / Ctrl+\ 或点击右上角关闭分屏
          </div>
        </div>
        {onSelectSplitSession && split.secondarySessionKey !== activeSessionKey ? (
          <div>
            <button
              type="button"
              className="rounded border border-[var(--border-subtle)] px-3 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              onClick={() => onSelectSplitSession(split.secondarySessionKey!)}
            >
              切为主栏焦点会话
            </button>
          </div>
        ) : (
          <div className="text-xs text-[var(--text-tertiary)]">
            当前副栏正对照显示焦点会话；从侧栏拖拽或右键任意会话可切换右侧对照视图。
          </div>
        )}
      </div>
    ) : undefined;

  return (
    <SplitPaneContainer
      primary={primary}
      secondary={secondaryNode}
      splitOpen={split.splitOpen}
      ratio={split.ratio}
      focusedPane={split.focusedPane}
      onFocusPane={split.setFocusedPane}
      onRatioChange={split.updateRatio}
      onDropSessionToSplit={split.openSplitWith}
      onCloseSplit={split.closeSplit}
    />
  );
}
