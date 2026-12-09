import { useCallback, useRef } from 'react';
import type { UnifiedTurn } from '../adapters/index.js';
import type { TranslationKey } from '../i18n.js';
import { useSessionStore } from '../stores/index.js';
import type { useDesktopRuntime } from './useDesktopRuntime.js';
import type { useSessionActions } from './useSessionActions.js';

type RuntimeBag = ReturnType<typeof useDesktopRuntime>;
type ActionsBag = ReturnType<typeof useSessionActions>;
type TranslateFn = (
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

/**
 * 通过稳定 ref + 空依赖 `useCallback` 冻结传给 `SessionStage` / `TurnItem` 的交互回调引用，
 * 避免流式 token 刷新期间因闭包重建击穿 `React.memo`；前置约束：回调仅在事件触发时读取最新快照。
 */
export function useSessionCallbacks(rt: RuntimeBag, actions: ActionsBag, t: TranslateFn) {
  const stageActionsRef = useRef({ rt, actions, t });
  stageActionsRef.current = { rt, actions, t };

  const handleContinue = useCallback(() => {
    const { actions: curActions, t: curT } = stageActionsRef.current;
    void curActions.handleSend({ text: curT('composer.continuePrompt'), references: [] });
  }, []);

  const handleJumpToChildSession = useCallback((childId: string, wsId: string) => {
    const { rt: curRt, actions: curActions } = stageActionsRef.current;
    const sp = curRt.spaces.find((s) => s.id === wsId) ?? curRt.workspace;
    if (sp) void curRt.act(() => curActions.openConversation(childId, sp));
  }, []);

  const handleRegenerate = useCallback((turn: UnifiedTurn) => {
    void stageActionsRef.current.actions.regenerateLastTurn(false, turn);
  }, []);

  const handleRestoreAndRetry = useCallback((turn: UnifiedTurn) => {
    void stageActionsRef.current.actions.regenerateLastTurn(true, turn);
  }, []);

  const handleRestoreCheckpoint = useCallback((turn: UnifiedTurn) => {
    if (turn.checkpointOrdinal !== undefined) {
      stageActionsRef.current.actions.openTurnCheckpointDiff(turn.checkpointOrdinal);
    }
  }, []);

  const handleEditUserMessage = useCallback((text: string) => {
    const activeThread = stageActionsRef.current.rt.activeThread;
    if (!activeThread) return;
    useSessionStore.getState().setDraft(activeThread.sessionKey, text);
    window.dispatchEvent(new Event('kapibala:focus-composer'));
  }, []);

  return {
    handleContinue,
    handleJumpToChildSession,
    handleRegenerate,
    handleRestoreAndRetry,
    handleRestoreCheckpoint,
    handleEditUserMessage,
  };
}
