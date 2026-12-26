/**
 * @fileoverview 桌面双栏分屏状态 Hook（管理副栏会话、分栏比例与 `Cmd/Ctrl+\` 快捷键）。
 *
 * 设计取舍：将双栏状态与快捷键抽离于 `AppShell.tsx` 之外，避免突破 450 行硬上限。
 */

import { useCallback, useEffect, useState } from 'react';
import { clampSplitRatio } from './SplitPaneContainer.js';

/** 双栏分屏焦点栏标识。 */
export type SplitFocusedPane = 'primary' | 'secondary';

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
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleSplit]);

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
