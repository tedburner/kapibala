import { type PendingReceiptStore, replyWithReceipt } from '@kiturone/kapibala-client';
import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import { type RefObject, useCallback, useRef } from 'react';
import type { RemoteApproval, RemoteRunReceipt } from '../../shared/remote-window.js';
import type { RemoteWindowBridge } from './bridge.js';
import {
  type RemoteClientState,
  type RemoteOpenResult,
  describeError,
  operationId,
} from './remote-model.js';

/**
 * 原生远程会话的幂等发送与单次审批结算 Hook。
 * 设计取舍：独立封装待核对操作号与防重入锁，保持 `useRemoteClient` 聚焦连接与订阅生命周期。
 */
export function useRemoteNativeTurn({
  bridge,
  stateRef,
  subscription,
  pending,
  patch,
  fail,
  detach,
  openSession,
  refreshModels,
  refreshAllSessions,
}: {
  readonly bridge: RemoteWindowBridge | undefined;
  readonly stateRef: RefObject<RemoteClientState>;
  readonly subscription: RefObject<string | undefined>;
  readonly pending: PendingReceiptStore;
  readonly patch: (next: Partial<RemoteClientState>) => void;
  readonly fail: (error: unknown) => void;
  readonly detach: () => Promise<void>;
  readonly openSession: (conversationId: string, workspaceId?: string) => Promise<RemoteOpenResult>;
  readonly refreshModels: (workspaceId?: string) => Promise<void>;
  readonly refreshAllSessions: () => Promise<void>;
}) {
  const sending = useRef(false);
  const replying = useRef(new Set<string>());

  const send = useCallback(
    async (
      text: string,
      modelId?: string,
      attachments?: readonly ViewImageAttachment[],
    ): Promise<boolean> => {
      const { workspaceId, conversationId, modelRevision } = stateRef.current;
      const id = subscription.current;
      if (!bridge || !workspaceId || !conversationId || !id) return false;
      const key = JSON.stringify([workspaceId, conversationId]);
      if (sending.current || stateRef.current.busy) return false;
      const op = operationId();
      try {
        if (pending.has(key)) {
          await openSession(conversationId, workspaceId);
          return false;
        }
        pending.set(key, op);
      } catch (err) {
        fail(err);
        return false;
      }
      sending.current = true;
      patch({ busy: true, error: undefined });
      try {
        const receipt = (await bridge.call('message.send', {
          subscriptionId: id,
          operationId: op,
          text,
          ...(modelId && modelRevision ? { modelId, modelRevision } : {}),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        })) as RemoteRunReceipt;
        if (pending.get(key) === op) pending.delete(key);
        if (subscription.current !== id) return false;
        patch({ busy: false, running: receipt.phase !== 'idle' });
        return true;
      } catch (error) {
        const code = describeError(error);
        if (
          [
            'FORBIDDEN',
            'INVALID_REQUEST',
            'CATALOG_STALE',
            'MODEL_UNAVAILABLE',
            'OPERATION_FAILED',
          ].includes(code) &&
          pending.get(key) === op
        )
          pending.delete(key);
        if (code === 'CATALOG_STALE' || code === 'MODEL_UNAVAILABLE') {
          void refreshModels(workspaceId);
        }
        if (subscription.current === id) fail(error);
        return false;
      } finally {
        sending.current = false;
      }
    },
    [bridge, fail, openSession, patch, pending, refreshModels, stateRef, subscription],
  );

  const reply = useCallback(
    async (approval: RemoteApproval, choice: 'allow_once' | 'deny_once'): Promise<void> => {
      const id = subscription.current;
      if (!bridge || !id || replying.current.has(approval.approvalId)) return;
      replying.current.add(approval.approvalId);
      try {
        const { workspaceId, conversationId } = stateRef.current;
        const key = JSON.stringify([
          'approval',
          workspaceId,
          conversationId,
          approval.runId,
          approval.approvalId,
        ]);
        await replyWithReceipt(
          pending,
          key,
          {
            subscriptionId: id,
            approvalId: approval.approvalId,
            runId: approval.runId,
            choice,
          },
          operationId,
          (method, params) => bridge.call(method, params),
        );
      } catch (error) {
        if (subscription.current === id) fail(error);
      } finally {
        replying.current.delete(approval.approvalId);
      }
    },
    [bridge, fail, pending, stateRef, subscription],
  );

  const renameSession = useCallback(
    async (workspaceId: string, conversationId: string, title: string): Promise<void> => {
      if (!bridge) return;
      try {
        await bridge.call('session.rename', { workspaceId, conversationId, title });
        if (stateRef.current.conversationId === conversationId) patch({ title });
        await refreshAllSessions();
      } catch (error) {
        fail(error);
      }
    },
    [bridge, fail, patch, refreshAllSessions, stateRef],
  );

  const pinSession = useCallback(
    async (workspaceId: string, conversationId: string, pinned: boolean): Promise<void> => {
      if (!bridge) return;
      try {
        await bridge.call('session.pin', { workspaceId, conversationId, pinned });
        await refreshAllSessions();
      } catch (error) {
        fail(error);
      }
    },
    [bridge, fail, refreshAllSessions],
  );

  const archiveSession = useCallback(
    async (workspaceId: string, conversationId: string): Promise<void> => {
      if (!bridge) return;
      try {
        await bridge.call('session.archive', { workspaceId, conversationId });
        if (stateRef.current.conversationId === conversationId) {
          void detach();
          patch({ attached: false, conversationId: undefined, messages: [], title: undefined });
        }
        await refreshAllSessions();
      } catch (error) {
        fail(error);
      }
    },
    [bridge, detach, fail, patch, refreshAllSessions, stateRef],
  );

  const deleteSession = useCallback(
    async (workspaceId: string, sessionId: string, kind: 'native' | 'external'): Promise<void> => {
      if (!bridge) return;
      try {
        if (kind === 'external') {
          await bridge.call('external.delete', { workspaceId, sessionId });
          if (stateRef.current.externalSessionId === sessionId) {
            void detach();
            patch({
              attached: false,
              externalSessionId: undefined,
              externalSession: undefined,
              externalApprovals: [],
              messages: [],
              title: undefined,
            });
          }
        } else {
          await bridge.call('session.delete', { workspaceId, conversationId: sessionId });
          if (stateRef.current.conversationId === sessionId) {
            void detach();
            patch({
              attached: false,
              conversationId: undefined,
              messages: [],
              approvals: [],
              title: undefined,
            });
          }
        }
        await refreshAllSessions();
      } catch (error) {
        fail(error);
      }
    },
    [bridge, detach, fail, patch, refreshAllSessions, stateRef],
  );

  const setPermissionMode = useCallback(
    async (mode: 'Approval' | 'Plan'): Promise<void> => {
      const subId = subscription.current;
      if (!bridge || !subId) return;
      try {
        await bridge.call('session.setPermissionMode', { subscriptionId: subId, mode });
        patch({ permissionMode: mode });
      } catch (error) {
        fail(error);
      }
    },
    [bridge, fail, patch, subscription],
  );

  return {
    send,
    reply,
    renameSession,
    pinSession,
    archiveSession,
    deleteSession,
    setPermissionMode,
  };
}
