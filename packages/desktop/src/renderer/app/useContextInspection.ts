import type { ViewContextInspection } from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useState } from 'react';
import type { DesktopAPI } from '../../shared/contracts.js';
import type { ContextTabProps } from '../surfaces/workbench/index.js';
import { failureMessage } from './desktop-helpers.js';
import type { useDesktopRuntime } from './useDesktopRuntime.js';

type RuntimeBag = ReturnType<typeof useDesktopRuntime>;

/**
 * 右侧工作台「上下文」标签按需探针控制器：
 * 仅在工作台处于展开状态且激活槽位为 `'context'` 时触发 `api.session.contextInspect`，
 * 并在会话运行阶段流转、消息数递增或手动点击「刷新」时自动重采样；切换会话时立即清空过期快照防串会话展示。
 */
export function useContextInspection(
  api: DesktopAPI,
  rt: RuntimeBag,
  active: boolean,
  workspaceId: string | undefined,
  onOpenDelegationConversation: (childSessionId: string, workspaceId: string) => void,
): ContextTabProps {
  const sessionKey = rt.activeThread?.sessionKey ?? null;
  const nativeSessionId = rt.opened?.sessionId;
  const externalSessionId = rt.activeExternal?.sessionId;

  const [ownerKey, setOwnerKey] = useState(sessionKey);
  const [inspection, setInspection] = useState<ViewContextInspection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);

  if (ownerKey !== sessionKey) {
    setOwnerKey(sessionKey);
    setInspection(null);
    setError('');
    setLoading(false);
  }

  const observationSignature = [
    rt.run?.phase ?? 'idle',
    rt.facts.state?.operation?.phase ?? 'idle',
    rt.messages.length,
    rt.activeExternal?.snapshot.messages.length ?? 0,
    rt.facts.inspection?.status?.contextUsage?.usedTokens ?? 0,
    rt.opened?.configuration.profileId ?? '',
    rt.facts.state?.identity.branchId ?? '',
    refreshTick,
  ].join(':');

  // biome-ignore lint/correctness/useExhaustiveDependencies: observationSignature 聚合运行态与消息轮次推进信号以按需重拉上下文解剖。
  useEffect(() => {
    if (!active || !workspaceId || (!nativeSessionId && !externalSessionId)) return;
    let cancelled = false;
    setLoading(true);
    setError('');

    void api.session
      .contextInspect({
        workspaceId,
        ...(nativeSessionId ? { sessionId: nativeSessionId } : {}),
        ...(externalSessionId ? { externalSessionId } : {}),
      })
      .then((res) => {
        if (!cancelled) setInspection(res);
      })
      .catch((err) => {
        if (!cancelled) setError(failureMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [active, api, workspaceId, nativeSessionId, externalSessionId, observationSignature]);

  const onRefresh = useCallback(() => {
    setRefreshTick((prev) => prev + 1);
  }, []);

  const onOpenSubagentSession = useCallback(
    (childSessionId: string) => {
      if (workspaceId) {
        onOpenDelegationConversation(childSessionId, workspaceId);
      }
    },
    [onOpenDelegationConversation, workspaceId],
  );

  return {
    inspection,
    loading,
    error: error || undefined,
    onRefresh,
    onOpenSubagentSession,
  };
}
