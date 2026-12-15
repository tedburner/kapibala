import { type PresentationState, selectMessages } from '@kiturone/kapibala-host/view-model';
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
  pendingOperations,
  reduceRemoteEvent,
  toPresentation,
} from './remote-model.js';
import { useRemoteHistory } from './useRemoteHistory.js';
import { useRemoteLists } from './useRemoteLists.js';

export type { RemoteClientState, RemoteModelEntry, RemoteSessionItem } from './remote-model.js';

/**
 * 每条连接只安装一个订阅。重连后须重新确认工作区并安装快照，旧链路的迟到响应不参与归约。
 * 身份校验与解密由主进程处理，视图复用宿主归约器，失败时保留待核对的操作标识。
 */
export function useRemoteClient(customBridge?: RemoteWindowBridge, hostId?: string) {
  const bridge = useMemo(() => customBridge ?? remoteWindowBridge(), [customBridge]);
  const [state, setState] = useState<RemoteClientState>(INITIAL_REMOTE_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;
  const generation = useRef(0);
  const lists = useRef(0);
  const reconnect = useMemo(reconnectBackoff, []);
  const sending = useRef(false);
  const replying = useRef(new Set<string>());
  const pending = useMemo(
    () => (hostId ? pendingOperations(hostId) : new Map<string, string>()),
    [hostId],
  );
  const directory = useRef(0);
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

  /** 附着会话：先释放旧订阅，再取回原子快照；跨工作区点选时同步切换活跃工作区并保持展开。 */
  const openSession = useCallback(
    async (conversationId: string, workspaceId = stateRef.current.workspaceId): Promise<void> => {
      if (!bridge || !workspaceId) return;
      const ticket = ++generation.current;
      const switchedWorkspace = workspaceId !== stateRef.current.workspaceId;
      // 同步更新 ref，避免并发触发的 `refreshModels(workspaceId)` 在 React 提交前误判为过时工作区。
      if (switchedWorkspace) {
        stateRef.current = { ...stateRef.current, workspaceId };
      }
      setState((prev) => ({
        ...prev,
        workspaceId,
        expandedWorkspaces: prev.expandedWorkspaces[workspaceId]
          ? prev.expandedWorkspaces
          : { ...prev.expandedWorkspaces, [workspaceId]: true },
        ...(switchedWorkspace
          ? { models: [], modelRevision: undefined, defaultModelId: undefined }
          : {}),
        conversationId,
        loading: true,
        attached: false,
        approvals: [],
        messages: [],
        title: undefined,
        busy: false,
        error: undefined,
      }));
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
        const op = pending.get(key);
        if (op) {
          patch({ busy: true });
          const result = (await bridge.call('operation.get', {
            subscriptionId: snapshot.subscriptionId,
            operationId: op,
          })) as { status: string };
          if (ticket !== generation.current) return;
          if (pending.get(key) !== op) {
            patch({ busy: false });
            return;
          }
          pending.delete(key);
          if (result.status === 'accepted') {
            patch({ confirmed: stateRef.current.confirmed + 1, busy: false });
          } else patch({ error: 'OPERATION_UNKNOWN', busy: false });
        }
      } catch (error) {
        if (ticket !== generation.current) return;
        if (describeError(error) === 'FORBIDDEN')
          pending.delete(JSON.stringify([workspaceId, conversationId]));
        fail(error);
      }
    },
    [bridge, detach, fail, install, patch, pending],
  );

  const {
    loadWorkspaceSessions,
    refreshModels,
    toggleWorkspace,
    bootstrap,
    scheduleRefresh,
    cancelScheduledRefresh,
  } = useRemoteLists(bridge, lists, stateRef, setState, patch, fail, {
    directory,
    generation,
    detach,
    openSession,
  });

  /** 链路变化先撤下写入口并使在途响应作废，只留下重连时需要重新验证的选择。 */
  const reset = useCallback(() => {
    cancelScheduledRefresh();
    directory.current++;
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
      sessionsByWorkspace: {},
      workspaces: [],
      models: [],
      running: false,
      historyCursor: undefined,
      title: undefined,
      error: undefined,
    });
  }, [cancelScheduledRefresh, patch]);

  /** 应用一条会话增量；发现远程序列跳号时立即作废订阅并重新拉取权威快照。 */
  const applyEvent = useCallback(
    (params: unknown) => {
      const current = presentation.current;
      if (!current) return;
      const result = reduceRemoteEvent(current, params);
      if (result.status === 'gap') {
        subscription.current = undefined;
        presentation.current = undefined;
        if (stateRef.current.conversationId) void openSession(stateRef.current.conversationId);
        return;
      }
      if (result.status !== 'updated') return;
      presentation.current = result.state;
      patch({
        messages: selectMessages(result.state),
        ...(result.state.operation ? { running: result.state.operation.phase !== 'idle' } : {}),
      });
    },
    [openSession, patch],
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
        case 'workspace.listChanged':
          if (mine) scheduleRefresh('workspaces');
          return;
        case 'workspace.summaryChanged': {
          if (!mine) return;
          const id = (message.params as { workspaceId?: string } | null)?.workspaceId;
          if (!id || stateRef.current.workspaces.some((ws) => ws.id === id)) {
            scheduleRefresh('summary');
          }
          return;
        }
        case 'model.changed':
          if (mine && stateRef.current.workspaceId) scheduleRefresh('models');
          return;
        default:
          return;
      }
    });
    let phaseReceived = false;
    const offPhase = bridge.onPhase((phase, reason, transport) => {
      phaseReceived = true;
      if (phase === 'connected') reconnect.connected();
      reset();
      patch({ phase, reason, transport });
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
          transport: binding.transport,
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
      cancelScheduledRefresh();
      directory.current++;
      generation.current++;
      lists.current++;
      offEvent();
      offPhase();
    };
  }, [
    applyEvent,
    bootstrap,
    bridge,
    cancelScheduledRefresh,
    fail,
    openSession,
    patch,
    reconnect,
    reset,
    scheduleRefresh,
  ]);

  /** 点选远程会话：跨工作区时同步拉取目标工作区模型目录，不清空其它工作区缓存。 */
  const selectSession = useCallback(
    async (conversationId: string, workspaceId = stateRef.current.workspaceId): Promise<void> => {
      if (!workspaceId) return;
      const switched = workspaceId !== stateRef.current.workspaceId;
      await Promise.all([
        openSession(conversationId, workspaceId),
        switched ? refreshModels(workspaceId) : Promise.resolve(),
      ]);
    },
    [openSession, refreshModels],
  );

  const send = useCallback(
    async (text: string, modelId?: string): Promise<boolean> => {
      const { workspaceId, conversationId, modelRevision } = stateRef.current;
      const id = subscription.current;
      if (!bridge || !workspaceId || !conversationId || !id) return false;
      const key = JSON.stringify([workspaceId, conversationId]);
      if (sending.current || stateRef.current.busy) return false;
      if (pending.has(key)) {
        await openSession(conversationId, workspaceId);
        return false;
      }
      const op = operationId();
      sending.current = true;
      pending.set(key, op);
      patch({ busy: true, error: undefined });
      try {
        const receipt = (await bridge.call('message.send', {
          subscriptionId: id,
          operationId: op,
          text,
          ...(modelId && modelRevision ? { modelId, modelRevision } : {}),
        })) as RemoteRunReceipt;
        if (pending.get(key) === op) pending.delete(key);
        if (subscription.current !== id) return false;
        patch({ busy: false, running: receipt.phase !== 'idle' });
        return true;
      } catch (error) {
        const code = describeError(error);
        if (
          pending.get(key) === op &&
          !['SERVICE_INVALIDATED', 'HOST_UNAVAILABLE', 'TRANSPORT_CLOSED'].includes(code)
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
    [bridge, fail, patch, openSession, pending, refreshModels],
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
    changeWorkspacePage: (workspaceId: string, page: number) => {
      void loadWorkspaceSessions(workspaceId, page, true);
    },
    state,
    toggleWorkspace,
    selectSession,
    send,
    reply,
    loadEarlier,
    retry,
    dismissError: () => patch({ error: undefined }),
  };
}
