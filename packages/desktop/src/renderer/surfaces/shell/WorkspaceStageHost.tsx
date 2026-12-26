/**
 * @fileoverview 主工作区双栏分屏宿主包装器（连接 `SplitPaneContainer` 与 `useSplitPaneState`）。
 *
 * 设计取舍：独立封装双栏分屏与副栏摘要卡片渲染，避免 `AppShell.tsx` 超过 450 行硬上限。
 */

import type { ReactNode } from 'react';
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
 * 在工作区视图下启用双栏分屏容器（支持 `Cmd/Ctrl+\` 切换与侧栏拖拽会话到右缘分屏）。
 */
export function WorkspaceStageHost({
  activeSessionKey,
  isWorkspace,
  primary,
  onSelectSplitSession,
}: WorkspaceStageHostProps) {
  const split = useSplitPaneState(activeSessionKey);
  if (!isWorkspace) return <>{primary}</>;

  const secondaryNode =
    split.splitOpen && split.secondarySessionKey ? (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[var(--text-secondary)]"
        data-testid="split-pane-secondary"
      >
        <div className="text-sm font-medium text-[var(--text-primary)]">
          分屏会话：{split.secondarySessionKey}
        </div>
        <div className="text-xs">按 ⌘\ / Ctrl+\ 或点击右上角按钮关闭双栏分屏</div>
        {onSelectSplitSession && split.secondarySessionKey !== activeSessionKey ? (
          <button
            type="button"
            className="mt-2 rounded border border-[var(--border-subtle)] px-3 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            onClick={() => onSelectSplitSession(split.secondarySessionKey!)}
          >
            切为主栏焦点会话
          </button>
        ) : null}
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
