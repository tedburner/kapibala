import {
  type PresentationEvent,
  type PresentationState,
  reducePresentation,
  selectMessages,
} from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  RemoteApproval,
  RemoteRunReceipt,
  RemoteSnapshot,
} from '../../shared/remote-window.js';
import { type RemoteWindowBridge, remoteWindowBridge } from './bridge.js';
import { reconnectBackoff } from './reconnect.js';
import {
  INITIAL_REMOTE_STATE,
  type RemoteClientState,
  describeError,
  operationId,
  toPresentation,
} from './remote-model.js';
import { useRemoteHistory } from './useRemoteHistory.js';
import { useRemoteLists } from './useRemoteLists.js';

export type { RemoteClientState, RemoteModelEntry, RemoteSessionItem } from './remote-model.js';

/**
 * 每条连接只安装一个订阅。重连后须重新确认工作区并安装快照，旧链路的迟到响应不参与归约。
 * 身份校验与解密由主进程处理，视图复用宿主归约器，失败时保留待核对的操作标识。
 */
export function useRemoteClient(customBridge?: RemoteWindowBridge) {
  const bridge = useMemo(() => customBridge ?? remoteWindowBridge(), [customBridge]);
  const [state, setState] = useState<RemoteClientState>(INITIAL_REMOTE_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;
  const generation = useRef(0);
  const lists = useRef(0);
  const reconnect = useMemo(reconnectBackoff, []);
  const sending = useRef(false);
  const replying = useRef(new Set<string>());
  const pending = useRef(new Map<string, string>());
  const subscription = useRef<string | undefined>(undefined);
  const presentation = useRef<PresentationState | undefined>(undefined);

  const patch = useCallback((next: Partial<RemoteClientState>) => {
    setState((prev) => ({ ...prev, ...next }));
  }, []);

  const fail = useCallback(
    (error: unknown) => {
      patch({ error: describeError(error), busy: false, loading: false });
    },
    [patch],
  );

  /** 安装快照：身份先留空，等第一条增量补齐分支与展示代际。 */
  const install = useCallback(
    (snapshot: RemoteSnapshot) => {
      presentation.current = toPresentation(snapshot);
      subscription.current = snapshot.subscriptionId;
      patch({
        attached: true,
        conversationId: snapshot.conversationId,
        title: snapshot.title ?? snapshot.conversationId,
        messages: selectMessages(presentation.current),
        approvals: snapshot.approvals,
        running: snapshot.operation ? snapshot.operation.phase !== 'idle' : false,
        historyCursor: snapshot.historyCursor,
        truncated: snapshot.truncated,
        loading: false,
        error: undefined,
      });
    },
    [patch],
  );

  const detach = useCallback(async (): Promise<void> => {
    const id = subscription.current;
    subscription.current = undefined;
    presentation.current = undefined;
    if (!id || !bridge) return;
    await bridge.call('session.detach', { subscriptionId: id }).catch(() => {});
  }, [bridge]);

  /** 附着会话：先释放旧订阅，再取回原子快照。 */
  const openSession = useCallback(
    async (conversationId: string, workspaceId = stateRef.current.workspaceId): Promise<void> => {
      if (!bridge || !workspaceId) return;
      const ticket = ++generation.current;
      patch({
        conversationId,
        loading: true,
        attached: false,
        approvals: [],
        messages: [],
        title: undefined,
        busy: false,
        error: undefined,
      });
      try {
        await detach();
        if (ticket !== generation.current) return;
        const snapshot = (await bridge.call('session.attach', {
          workspaceId,
          conversationId,
        })) as RemoteSnapshot;
        if (ticket !== generation.current) {
          await bridge
            .call('session.detach', { subscriptionId: snapshot.subscriptionId })
            .catch(() => {});
          return;
        }
        install(snapshot);
        const key = JSON.stringify([workspaceId, conversationId]);
        const op = pending.current.get(key);
        if (op) {
          patch({ busy: true });
          const result = (await bridge.call('operation.get', {
            subscriptionId: snapshot.subscriptionId,
            operationId: op,
          })) as { status: string };
          if (ticket !== generation.current) return;
          if (pending.current.get(key) !== op) {
            patch({ busy: false });
            return;
          }
          pending.current.delete(key);
          if (result.status === 'accepted') {
            patch({ confirmed: stateRef.current.confirmed + 1, busy: false });
          } else patch({ error: 'OPERATION_UNKNOWN', busy: false });
        }
      } catch (error) {
        if (ticket !== generation.current) return;
        if (describeError(error) === 'FORBIDDEN')
          pending.current.delete(JSON.stringify([workspaceId, conversationId]));
        fail(error);
      }
    },
    [bridge, detach, fail, install, patch],
  );

  const { loadWorkspace, refreshSessions } = useRemoteLists(bridge, lists, stateRef, patch, fail);

  const bootstrap = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    const ticket = ++generation.current;
    try {
      const result = (await bridge.call('workspace.list', {})) as {
        workspaces: Array<{ id: string; name: string }>;
      };
      if (ticket !== generation.current) return;
      const { workspaceId: current, conversationId, sessionPage } = stateRef.current;
      const workspaceId =
        current && result.workspaces.some((item) => item.id === current)
          ? current
          : result.workspaces[0]?.id;
      const resume = workspaceId && workspaceId === current ? conversationId : undefined;
      patch({ workspaces: result.workspaces, workspaceId, conversationId: resume });
      if (workspaceId) {
        await loadWorkspace(workspaceId, resume ? sessionPage : 1);
        if (resume && ticket === generation.current) await openSession(resume, workspaceId);
      }
    } catch (error) {
      if (ticket === generation.current) fail(error);
    }
  }, [bridge, fail, loadWorkspace, openSession, patch]);

  /** 链路变化先撤下写入口并使在途响应作废，只留下重连时需要重新验证的选择。 */
  const reset = useCallback(() => {
    generation.current++;
    lists.current++;
    subscription.current = undefined;
    presentation.current = undefined;
    patch({
      attached: false,
      loading: false,
      busy: false,
      approvals: [],
      messages: [],
      sessions: [],
      workspaces: [],
      models: [],
      running: false,
      historyCursor: undefined,
      title: undefined,
      error: undefined,
    });
  }, [patch]);

  /**
   * 应用一条会话增量。
   * 前置约束：只处理当前订阅的增量；视图身份在第一条增量到达时补齐，之后只接受同一分支与代际。
   */
  const applyEvent = useCallback(
    (params: unknown) => {
      const payload = params as { event?: PresentationEvent };
      const event = payload.event;
      if (!event || typeof event !== 'object') return;
      const current = presentation.current;
      if (!current) return;
      let base = current;
      if (!base.identity.branchId) {
        base = {
          ...current,
          identity: {
            conversationId: event.conversationId,
            branchId: event.branchId,
            viewEpoch: event.viewEpoch,
          },
        };
        presentation.current = base;
      } else if (base.identity.branchId !== event.branchId) {
        return;
      }
      const next = reducePresentation(base, event);
      if (next === base) return;
      presentation.current = next;
      patch({
        messages: selectMessages(next),
        ...(next.operation ? { running: next.operation.phase !== 'idle' } : {}),
      });
    },
    [patch],
  );

  /** 订阅主机事件与阶段变化；卸载时全部退订。 */
  useEffect(() => {
    if (!bridge) {
      patch({ phase: 'failed', reason: 'BRIDGE_UNAVAILABLE' });
      return;
    }
    let active = true;
    const offEvent = bridge.onEvent((message) => {
      if (message.kind !== 'event') return;
      const mine = message.subscriptionId === undefined || message.subscriptionId === null;
      const current = subscription.current;
      switch (message.method) {
        case 'session.event':
          if (message.subscriptionId === current) applyEvent(message.params);
          return;
        case 'approval.requested': {
          if (message.subscriptionId !== current) return;
          const approval = (message.params as { approval: RemoteApproval }).approval;
          setState((prev) => ({ ...prev, approvals: [...prev.approvals, approval] }));
          return;
        }
        case 'approval.closed': {
          if (message.subscriptionId !== current) return;
          const id = (message.params as { approvalId: string }).approvalId;
          setState((p) => ({ ...p, approvals: p.approvals.filter((a) => a.approvalId !== id) }));
          return;
        }
        case 'run.changed': {
          if (message.subscriptionId !== current) return;
          const receipt = (message.params as { receipt: RemoteRunReceipt }).receipt;
          patch({ running: receipt.phase !== 'idle' });
          return;
        }
        case 'session.invalidated':
          if (message.subscriptionId !== current) return;
          subscription.current = undefined;
          presentation.current = undefined;
          if (stateRef.current.conversationId) void openSession(stateRef.current.conversationId);
          return;
        case 'service.invalidated':
          reset();
          patch({ phase: 'connecting', busy: false });
          reconnect.schedule(() => bridge.reconnect());
          return;
        case 'workspace.summaryChanged': {
          if (!mine) return;
          const id = (message.params as { workspaceId?: string } | null)?.workspaceId;
          void (!id || stateRef.current.workspaces.length === 0 ? bootstrap() : refreshSessions());
          return;
        }
        case 'model.changed':
          if (mine && stateRef.current.workspaceId)
            void loadWorkspace(stateRef.current.workspaceId, stateRef.current.sessionPage);
          return;
        default:
          return;
      }
    });
    let phaseReceived = false;
    const offPhase = bridge.onPhase((phase, reason) => {
      phaseReceived = true;
      if (phase === 'connected') reconnect.connected();
      reset();
      patch({ phase, reason });
      if (phase === 'connected') void bootstrap();
    });
    void bridge
      .binding()
      .then((binding) => {
        if (!active) return;
        if (phaseReceived) {
          patch({ binding });
          return;
        }
        patch({
          binding,
          phase: binding.phase,
          ...(binding.reason ? { reason: binding.reason } : {}),
        });
        if (binding.phase === 'connected') {
          reconnect.connected();
          void bootstrap();
        }
      })
      .catch(fail);
    return () => {
      active = false;
      reconnect.cancel();
      generation.current++;
      lists.current++;
      offEvent();
      offPhase();
    };
  }, [
    applyEvent,
    bootstrap,
    bridge,
    fail,
    loadWorkspace,
    openSession,
    patch,
    refreshSessions,
    reconnect,
    reset,
  ]);

  const selectWorkspace = useCallback(
    (workspaceId: string): void => {
      generation.current++;
      void detach();
      patch({
        attached: false,
        busy: false,
        sessions: [],
        models: [],
        sessionPage: 1,
        sessionPages: 1,
        conversationId: undefined,
        messages: [],
        approvals: [],
        title: undefined,
      });
      void loadWorkspace(workspaceId);
    },
    [detach, loadWorkspace, patch],
  );

  const send = useCallback(
    async (text: string, modelId?: string): Promise<boolean> => {
      const { workspaceId, conversationId, modelRevision } = stateRef.current;
      const id = subscription.current;
      if (!bridge || !workspaceId || !conversationId || !id) return false;
      const key = JSON.stringify([workspaceId, conversationId]);
      if (sending.current || stateRef.current.busy) return false;
      if (pending.current.has(key)) {
        await openSession(conversationId, workspaceId);
        return false;
      }
      const op = operationId();
      sending.current = true;
      pending.current.set(key, op);
      patch({ busy: true, error: undefined });
      try {
        const receipt = (await bridge.call('message.send', {
          subscriptionId: id,
          operationId: op,
          text,
          ...(modelId && modelRevision ? { modelId, modelRevision } : {}),
        })) as RemoteRunReceipt;
        if (pending.current.get(key) === op) pending.current.delete(key);
        if (subscription.current !== id) return false;
        patch({ busy: false, running: receipt.phase !== 'idle' });
        return true;
      } catch (error) {
        if (
          !['SERVICE_INVALIDATED', 'HOST_UNAVAILABLE', 'TRANSPORT_CLOSED'].includes(
            describeError(error),
          )
        )
          pending.current.delete(key);
        if (subscription.current === id) fail(error);
        return false;
      } finally {
        sending.current = false;
      }
    },
    [bridge, fail, patch, openSession],
  );

  const reply = useCallback(
    async (approval: RemoteApproval, choice: 'allow_once' | 'deny_once'): Promise<void> => {
      const id = subscription.current;
      if (!bridge || !id || replying.current.has(approval.approvalId)) return;
      replying.current.add(approval.approvalId);
      try {
        await bridge.call('approval.reply', {
          subscriptionId: id,
          approvalId: approval.approvalId,
          runId: approval.runId,
          choice,
        });
      } catch (error) {
        if (subscription.current === id) fail(error);
      } finally {
        replying.current.delete(approval.approvalId);
      }
    },
    [bridge, fail],
  );

  const loadEarlier = useRemoteHistory(
    bridge,
    stateRef,
    subscription,
    presentation,
    patch,
    fail,
    openSession,
  );

  const retry = useCallback((): void => {
    reconnect.cancel();
    reset();
    patch({ phase: 'connecting', error: undefined });
    bridge?.reconnect();
  }, [bridge, patch, reconnect, reset]);

  return {
    changePage: (page: number) => {
      if (state.workspaceId) void loadWorkspace(state.workspaceId, page);
    },
    state,
    selectWorkspace,
    selectSession: openSession,
    send,
    reply,
    loadEarlier,
    retry,
    dismissError: () => patch({ error: undefined }),
  };
}
