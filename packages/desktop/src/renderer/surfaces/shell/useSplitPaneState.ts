/**
 * @fileoverview 桌面双栏分屏状态 Hook（管理副栏会话、分栏比例与 `Cmd/Ctrl+\` 快捷键）。
 *
 * 设计取舍：将双栏状态与快捷键抽离于 `AppShell.tsx` 之外，避免突破 450 行硬上限。
 */

import { useCallback, useEffect, useState } from 'react';
import { clampSplitRatio } from './SplitPaneContainer.js';

/** 双栏分屏焦点栏标识。 */
export type SplitFocusedPane = 'primary' | 'secondary';

const OPEN_SPLIT_EVENT = 'kpbl:open-split-session';

/** 通过窗口自定义事件请求在右侧分屏打开指定会话（避免向侧栏多层透传回调）。 */
export function dispatchOpenSplitSession(sessionKey: string): void {
  if (typeof window === 'undefined' || !sessionKey) return;
  window.dispatchEvent(new CustomEvent<string>(OPEN_SPLIT_EVENT, { detail: sessionKey }));
}

/** 管理桌面主区左右双栏分屏状态与 `Cmd/Ctrl+\` 切换。 */
export function useSplitPaneState(activeSessionKey: string | null) {
  const [splitOpen, setSplitOpen] = useState(false);
  const [secondarySessionKey, setSecondarySessionKey] = useState<string | null>(null);
  const [ratio, setRatio] = useState(0.5);
  const [focusedPane, setFocusedPane] = useState<SplitFocusedPane>('primary');

  const openSplitWith = useCallback((sessionKey: string) => {
    setSecondarySessionKey(sessionKey);
    setSplitOpen(true);
    setFocusedPane('secondary');
  }, []);

  const closeSplit = useCallback(() => {
    setSplitOpen(false);
    setFocusedPane('primary');
  }, []);

  const toggleSplit = useCallback(() => {
    setSplitOpen((prev) => {
      if (prev) {
        setFocusedPane('primary');
        return false;
      }
      if (!secondarySessionKey && activeSessionKey) {
        setSecondarySessionKey(activeSessionKey);
      }
      return Boolean(secondarySessionKey ?? activeSessionKey);
    });
  }, [activeSessionKey, secondarySessionKey]);

  const updateRatio = useCallback((next: number) => {
    setRatio(clampSplitRatio(next));
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === '\\') {
        event.preventDefault();
        toggleSplit();
      }
    };
    const onOpenSplit = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (typeof detail === 'string' && detail) openSplitWith(detail);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener(OPEN_SPLIT_EVENT, onOpenSplit);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(OPEN_SPLIT_EVENT, onOpenSplit);
    };
  }, [openSplitWith, toggleSplit]);

  return {
    splitOpen,
    secondarySessionKey,
    ratio,
    focusedPane,
    setFocusedPane,
    openSplitWith,
    closeSplit,
    toggleSplit,
    updateRatio,
  };
}
