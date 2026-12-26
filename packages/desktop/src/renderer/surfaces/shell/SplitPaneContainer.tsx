/**
 * @fileoverview 桌面主区左右双栏分屏容器（支持拖拽会话到右缘开分屏与比例调节）。
 *
 * 设计取舍：首版限定最多 2 栏并排（左主右辅），分栏比例夹紧在 `[0.25, 0.75]`，
 * 避免小屏下嵌套过深挤压消息阅读区；焦点栏通过微弱墨线边框标识。
 */

import { type DragEvent, type ReactNode, useState } from 'react';
import { IconButton } from '../../ui/index.js';

/** 拖拽侧栏会话到分屏边缘时使用的自定义 MIME 类型。 */
export const KPBL_SESSION_DRAG_MIME = 'application/x-kpbl-session';

/** 夹紧分屏比例到安全区间 `[0.25, 0.75]`。 */
export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(0.75, Math.max(0.25, ratio));
}

/** `SplitPaneContainer` 入参。 */
export interface SplitPaneContainerProps {
  readonly primary: ReactNode;
  readonly secondary?: ReactNode;
  readonly splitOpen: boolean;
  readonly ratio?: number;
  readonly focusedPane?: 'primary' | 'secondary';
  readonly onFocusPane?: (pane: 'primary' | 'secondary') => void;
  readonly onRatioChange?: (nextRatio: number) => void;
  readonly onDropSessionToSplit?: (sessionId: string) => void;
  readonly onCloseSplit?: () => void;
}

/**
 * 左右双栏分屏容器：未开启分屏时仅渲染主栏并监听右缘会话拖放；开启分屏后支持焦点切换与关闭。
 */
export function SplitPaneContainer({
  primary,
  secondary,
  splitOpen,
  ratio = 0.5,
  focusedPane = 'primary',
  onFocusPane,
  onRatioChange,
  onDropSessionToSplit,
  onCloseSplit,
}: SplitPaneContainerProps) {
  const [dropActive, setDropActive] = useState(false);
  const clamped = clampSplitRatio(ratio);

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!onDropSessionToSplit) return;
    if (Array.from(e.dataTransfer?.types ?? []).includes(KPBL_SESSION_DRAG_MIME)) {
      e.preventDefault();
      if (!dropActive) setDropActive(true);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    setDropActive(false);
    const sessionId = e.dataTransfer?.getData(KPBL_SESSION_DRAG_MIME);
    if (sessionId && onDropSessionToSplit) {
      e.preventDefault();
      onDropSessionToSplit(sessionId);
    }
  };

  if (!splitOpen || !secondary) {
    return (
      <div
        className="relative flex min-h-0 flex-1"
        onDragOver={handleDragOver}
        onDragLeave={() => setDropActive(false)}
        onDrop={handleDrop}
        data-testid="split-pane-single"
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{primary}</div>
        {dropActive ? (
          <div
            className="absolute inset-y-2 w-1/3 rounded-lg border-2 border-dashed border-[var(--accent-primary)] bg-[var(--accent-primary)]/10"
            style={{ pointerEvents: 'none', right: 8 }}
            aria-label="释放以在右侧分屏打开会话"
          />
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="flex min-h-0 flex-1 divide-x divide-[var(--border-subtle)]"
      data-testid="split-pane-dual"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <div
        className={`flex min-h-0 min-w-0 flex-col ${
          focusedPane === 'primary' ? 'ring-1 ring-inset ring-[var(--accent-primary)]/35' : ''
        }`}
        style={{ flexBasis: `${Math.round(clamped * 100)}%` }}
        onMouseDown={() => onFocusPane?.('primary')}
      >
        {primary}
      </div>
      <button
        type="button"
        aria-label="调整分屏宽度"
        className="w-1 shrink-0 cursor-col-resize hover:bg-[var(--accent-primary)]"
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const rect = e.currentTarget.parentElement!.getBoundingClientRect();
          onRatioChange?.(clampSplitRatio((e.clientX - rect.left) / rect.width));
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
            onRatioChange?.(clampSplitRatio(clamped + (e.key === 'ArrowLeft' ? -0.05 : 0.05)));
        }}
      />
      <div
        className={`relative flex min-h-0 min-w-0 flex-1 flex-col ${
          focusedPane === 'secondary' ? 'ring-1 ring-inset ring-[var(--accent-primary)]/35' : ''
        }`}
        onMouseDown={(e) => {
          if (!(e.target as HTMLElement).closest('button')) onFocusPane?.('secondary');
        }}
      >
        {onCloseSplit ? (
          <div className="absolute" style={{ right: 8, top: 8, zIndex: 10 }}>
            <IconButton icon="x" size="sm" aria-label="关闭分屏" onClick={onCloseSplit} />
          </div>
        ) : null}
        {secondary}
      </div>
    </div>
  );
}
