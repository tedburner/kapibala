/**
 * @fileoverview GTD 结清 5 秒撤销 Hook（防抢占输入框撤销）。
 *
 * 设计约束：仅当用户刚点击结清且焦点不在 `INPUT` / `TEXTAREA` / `contentEditable` 内时，
 * 才响应 `Cmd/Ctrl+Z` 恢复该会话结清前状态。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/** 结清撤销窗口时长（毫秒）。 */
export const GTD_UNDO_WINDOW_MS = 5_000;

/** 最近一次可撤销的结清记录。 */
export interface PendingGtdUndo {
  readonly sessionId: string;
  readonly title: string;
  readonly previousSettledAt?: number;
}

/** 判断当前事件目标是否属于可编辑输入控件，避免拦截正常文本撤销。 */
export function isEditableUndoTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { readonly tagName?: string; readonly isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** 管理 GTD 结清后的 5 秒撤销窗口与全局 `Cmd/Ctrl+Z` 监听。 */
export function useGtdUndo(onRestore: (sessionId: string, previousSettledAt?: number) => void) {
  const [pending, setPending] = useState<PendingGtdUndo | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPending = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setPending(null);
  }, []);

  const recordSettle = useCallback((entry: PendingGtdUndo) => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    setPending(entry);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setPending(null);
    }, GTD_UNDO_WINDOW_MS);
  }, []);

  const triggerUndo = useCallback(() => {
    if (!pending) return;
    const item = pending;
    clearPending();
    onRestore(item.sessionId, item.previousSettledAt);
  }, [clearPending, onRestore, pending]);

  useEffect(() => {
    if (!pending || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      if (isEditableUndoTarget(e.target)) return;
      e.preventDefault();
      triggerUndo();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pending, triggerUndo]);

  useEffect(() => clearPending, [clearPending]);

  return { pendingUndo: pending, recordSettle, triggerUndo, clearPending };
}
