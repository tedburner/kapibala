import type { ViewQuestionResolution } from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect } from 'react';
import type { DesktopAPI } from '../../shared/contracts.js';
import { buildExternalSessionKey } from '../adapters/index.js';
import { useSessionStore } from '../stores/index.js';
import { failureMessage } from './desktop-helpers.js';
import type { useDesktopRuntime } from './useDesktopRuntime.js';

type RuntimeBag = ReturnType<typeof useDesktopRuntime>;

/**
 * 将本地/外部会话审批（`ApprovalDeck`）与结构化澄清提问（`QuestionDeck`）桥接到 `SessionStore`。
 *
 * 边界：当请求已过期、会话已关闭或宿主重连导致 RPC 报错时，自动就地移除残留卡片以防锁死底部输入坞。
 */
export function useInteractionBridge(api: DesktopAPI, rt: RuntimeBag): void {
  const replyApproval = useCallback(
    async (params: {
      readonly sessionKey: string;
      readonly approvalId: string;
      readonly actionId: string;
      readonly source: 'native' | 'delegation' | 'external';
    }) => {
      if (params.source === 'external') {
        const cur = rt.activeExternalRef.current;
        if (!cur || buildExternalSessionKey(cur.sessionId) !== params.sessionKey) return;
        const isCancel = params.actionId === '__cancel__';
        try {
          await api.external.approve({
            workspaceId: cur.workspaceId,
            sessionId: cur.sessionId,
            approvalId: params.approvalId,
            ...(isCancel ? { cancel: true } : { optionId: params.actionId }),
          });
        } catch (reason) {
          rt.setError(failureMessage(reason));
        }
        return;
      }
      const approval = rt.client
        .snapshot()
        .approvals.find((a) => a.approvalId === params.approvalId);
      if (!approval) return;
      try {
        await api.approval.reply({
          workspaceId: approval.workspaceId,
          sessionId: approval.sessionId,
          runId: approval.runId,
          approvalId: approval.approvalId,
          choice: params.actionId as
            | 'allow_once'
            | 'allow_session'
            | 'allow_project'
            | 'allow_global'
            | 'deny_once'
            | 'deny_session'
            | 'cancel',
        });
        rt.client.dismissApproval(approval.approvalId);
      } catch (reason) {
        const code = (reason as { code?: string } | undefined)?.code;
        const msg = failureMessage(reason);
        if (
          code === 'APPROVAL_EXPIRED' ||
          code === 'SESSION_NOT_FOUND' ||
          code === 'SESSION_CLOSED' ||
          code === 'HOST_UNAVAILABLE' ||
          msg.includes('CONTROL_CLOSED') ||
          msg.includes('PEER_CLOSED')
        ) {
          rt.client.dismissApproval(approval.approvalId);
        }
        rt.setError(msg);
      }
    },
    [api, rt],
  );

  const answerQuestion = useCallback(
    async (params: {
      readonly sessionKey: string;
      readonly requestId: string;
      readonly resolution: ViewQuestionResolution;
    }) => {
      const pending = rt.client.snapshot().questions.find((q) => q.requestId === params.requestId);
      if (!pending) return;
      try {
        await api.session.answerQuestion({
          workspaceId: pending.workspaceId,
          sessionId: pending.sessionId,
          requestId: pending.requestId,
          resolution: params.resolution,
        });
        rt.client.dismissQuestion(pending.requestId);
      } catch (reason) {
        const code = (reason as { code?: string } | undefined)?.code;
        const msg = failureMessage(reason);
        if (
          code === 'OPERATION_UNKNOWN' ||
          code === 'SESSION_NOT_FOUND' ||
          code === 'SESSION_CLOSED' ||
          code === 'HOST_UNAVAILABLE' ||
          msg.includes('CONTROL_CLOSED') ||
          msg.includes('PEER_CLOSED')
        ) {
          rt.client.dismissQuestion(pending.requestId);
        }
        rt.setError(msg);
      }
    },
    [api, rt],
  );

  useEffect(() => {
    useSessionStore.getState().setBridge({ replyApproval, answerQuestion });
  }, [answerQuestion, replyApproval]);
}
