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
  type RemoteOpenResult,
  describeError,
  pendingOperations,
  reduceRemoteEvent,
  toPresentation,
} from './remote-model.js';
import { useRemoteActions } from './useRemoteActions.js';
import { useRemoteHistory } from './useRemoteHistory.js';
import { useRemoteLists } from './useRemoteLists.js';
import { useRemoteNativeTurn } from './useRemoteNativeTurn.js';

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
  const receiptHost = hostId ?? state.binding?.hostId;
  const pending = useMemo(
    () => (receiptHost ? pendingOperations(receiptHost) : new Map<string, string>()),
    [receiptHost],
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
        todos: snapshot.todos,
        retryStatus: snapshot.retryStatus,
        worktreeBranch: snapshot.worktree?.branch,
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

  /**
   * 附着会话：先释放旧订阅，再取回原子快照；跨工作区点选时同步切换活跃工作区并保持展开。
   * 失败边界：不向外抛错，失败原因经 `fail` 展示后以 `attached: false` 回报，调用方据此决定后续动作。
   */
  const openSession = useCallback(
    async (
      conversationId: string,
      workspaceId = stateRef.current.workspaceId,
    ): Promise<RemoteOpenResult> => {
      if (!bridge || !workspaceId) return { attached: false };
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
          ? { models: [], providers: [], modelRevision: undefined, defaultModelId: undefined }
          : {}),
        draftMode: false,
        activeSessionKind: 'native',
        conversationId,
        externalSessionId: undefined,
        externalSession: undefined,
        externalApprovals: [],
        externalConfigOptions: undefined,
        selectedHarness: undefined,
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
        if (ticket !== generation.current) return { attached: false };
        const snapshot = (await bridge.call('session.attach', {
          workspaceId,
          conversationId,
        })) as RemoteSnapshot;
        if (ticket !== generation.current) {
          await bridge
            .call('session.detach', { subscriptionId: snapshot.subscriptionId })
            .catch(() => {});
          return { attached: false };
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
          if (ticket !== generation.current) return { attached: false };
          if (pending.get(key) !== op) {
            patch({ busy: false });
            return { attached: true };
          }
          pending.delete(key);
          if (result.status === 'accepted') {
            patch({ confirmed: stateRef.current.confirmed + 1, busy: false });
          } else patch({ error: 'OPERATION_UNKNOWN', busy: false });
        }
        return { attached: true };
      } catch (error) {
        if (ticket !== generation.current) return { attached: false };
        const code = describeError(error);
        if (code === 'FORBIDDEN') pending.delete(JSON.stringify([workspaceId, conversationId]));
        fail(error);
        return { attached: false, code };
      }
    },
    [bridge, detach, fail, install, patch, pending],
  );

  const {
    loadWorkspaceSessions,
    refreshModels,
    refreshAllSessions,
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

  const externalDeltaHandlerRef = useRef<(params: unknown, delta: boolean) => void>(() => {});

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
      externalApprovals: [],
      messages: [],
      sessionsByWorkspace: {},
      externalSessionsByWorkspace: {},
      workspaces: [],
      models: [],
      providers: [],
      harnesses: [],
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
        todos: result.state.todos,
        retryStatus: result.state.retryStatus,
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
        case 'external.delta':
        case 'external.snapshotChanged':
          if (current && message.subscriptionId === current)
            externalDeltaHandlerRef.current(message.params, message.method === 'external.delta');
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

  const nativeTurn = useRemoteNativeTurn({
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
  });

  const actions = useRemoteActions({
    pending,
    bridge,
    stateRef,
    generation,
    subscription,
    setState,
    patch,
    fail,
    detach,
    openSession,
    refreshModels,
    refreshAllSessions,
    sendNative: nativeTurn.send,
  });
  externalDeltaHandlerRef.current = actions.applyExternalFrame;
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
    bridge,
    swarmSubscription: state.attached ? subscription.current : undefined,
    changeWorkspacePage: (workspaceId: string, page: number) => {
      void loadWorkspaceSessions(workspaceId, page, true);
    },
    state,
    toggleWorkspace,
    selectSession,
    selectExternalSession: actions.selectExternalSession,
    startNewSession: actions.startNewSession,
    selectModel: actions.selectModel,
    selectHarness: actions.selectHarness,
    send: actions.sendMessage,
    cancelRun: actions.cancelRun,
    reply: nativeTurn.reply,
    replyExternalApproval: actions.replyExternalApproval,
    renameSession: nativeTurn.renameSession,
    pinSession: nativeTurn.pinSession,
    archiveSession: nativeTurn.archiveSession,
    deleteSession: nativeTurn.deleteSession,
    setPermissionMode: nativeTurn.setPermissionMode,
    loadEarlier,
    retry,
    dismissError: () => patch({ error: undefined }),
  };
}
