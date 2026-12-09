import type { ViewMessage } from '@kiturone/kapibala-host/view-model';
import { useEffect, useRef } from 'react';
import { buildExternalSessionKey, buildNativeSessionKey } from '../adapters/index.js';
import { buildDraftScopeKey, useSessionStore } from '../stores/index.js';
import type { ActiveExternalState, OpenedSession } from './useDesktopRuntime.js';

function seedIfSignatureChanged(
  lastSigRef: { current: string },
  key: string,
  messages: readonly ViewMessage[],
): void {
  if (messages.length === 0) return;
  let lastUserMsgId = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserMsgId = messages[i]!.id;
      break;
    }
  }
  const seedSig = `${key}|${messages.length}|${lastUserMsgId}`;
  if (lastSigRef.current === seedSig) return;
  lastSigRef.current = seedSig;
  useSessionStore.getState().seedSessionPromptHistory(key, messages);
}

/**
 * 同步当前激活原生/外部会话的用户提示词历史到 `useSessionStore`，供输入框上下方向键回溯。
 * 通过 `(scopeKey, messageCount, lastUserMsgId)` 签名去重，避免流式 delta 期间重复写入触发多余渲染。
 */
export function usePromptHistorySeeding(
  opened: OpenedSession | undefined,
  loadedConvId: string | undefined,
  nativeMessages: readonly ViewMessage[],
  activeExternal: ActiveExternalState | undefined,
): void {
  const lastNativePromptSeedRef = useRef<string>('');
  useEffect(() => {
    if (!opened || loadedConvId !== opened.conversationId) return;
    const key = buildDraftScopeKey(
      buildNativeSessionKey(opened.workspaceId, opened.conversationId),
      opened.workspaceId,
    );
    seedIfSignatureChanged(lastNativePromptSeedRef, key, nativeMessages);
  }, [loadedConvId, nativeMessages, opened]);

  const lastExternalPromptSeedRef = useRef<string>('');
  useEffect(() => {
    if (!activeExternal) return;
    const key = buildDraftScopeKey(
      buildExternalSessionKey(activeExternal.sessionId),
      activeExternal.workspaceId,
    );
    seedIfSignatureChanged(lastExternalPromptSeedRef, key, activeExternal.snapshot.messages);
  }, [activeExternal]);
}
