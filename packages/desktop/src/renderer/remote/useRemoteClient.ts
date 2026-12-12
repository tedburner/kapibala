import {
  type PresentationEvent,
  type PresentationState,
  reducePresentation,
  selectMessages,
} from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  RemoteApproval,
  RemoteMessage,
  RemoteRunReceipt,
  RemoteSnapshot,
} from '../../shared/remote-window.js';
import { remoteWindowBridge } from './bridge.js';
import {
  INITIAL_REMOTE_STATE,
  type RemoteClientState,
  type RemoteModelEntry,
  type RemoteSessionItem,
  describeError,
  operationId,
  toPresentation,
} from './remote-model.js';

export type { RemoteClientState, RemoteModelEntry, RemoteSessionItem } from './remote-model.js';

/**
 * 远程窗口的数据与动作。
 *
 * 前置约束：
 * - 身份、授权与解密都由主进程完成，本 hook 只消费已投影的 DTO；
 * - 同一时刻最多一个订阅，切换会话必须先释放旧订阅；
 * - 增量由宿主展示归约器应用，视图身份（分支与展示代际）取自第一条增量。
 *
 * 失败边界：任何调用失败都转成一行可读错误并保留当前快照，不伪造乐观状态；
 *   订阅失效或服务换代时清空订阅并重新附着，等待新快照安装后才允许发送。
 *
 * 设计取舍：快照与增量共用宿主归约器，而不是在远程窗口里另写一套合并逻辑——
 *   两套合并规则必然会在流式块、临时消息与历史替换上产生不同结果。
 */
export function useRemoteClient() {
  const bridge = useMemo(remoteWindowBridge, []);
  const [state, setState] = useState<RemoteClientState>(INITIAL_REMOTE_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;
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
    async (conversationId: string): Promise<void> => {
      const workspaceId = stateRef.current.workspaceId;
      if (!bridge || !workspaceId) return;
      patch({ loading: true, error: undefined });
      try {
        await detach();
        const snapshot = (await bridge.call('session.attach', {
          workspaceId,
          conversationId,
        })) as RemoteSnapshot;
        install(snapshot);
      } catch (error) {
        fail(error);
      }
    },
    [bridge, detach, fail, install, patch],
  );

  /** 读取一个工作区的模型目录与会话首页。 */
  const loadWorkspace = useCallback(
    async (workspaceId: string, page = 1): Promise<void> => {
      if (!bridge) return;
      patch({ workspaceId, loading: true, error: undefined });
      try {
        const [catalog, sessions] = await Promise.all([
          bridge.call('model.list', { workspaceId }) as Promise<{
            models: RemoteModelEntry[];
            revision: string;
            defaultModelId?: string;
          }>,
          bridge.call('session.list', { workspaceId, page }) as Promise<{
            items: RemoteSessionItem[];
            page: number;
            pages: number;
            total: number;
          }>,
        ]);
        patch({
          models: catalog.models,
          modelRevision: catalog.revision,
          ...(catalog.defaultModelId ? { defaultModelId: catalog.defaultModelId } : {}),
          sessions: sessions.items,
          sessionPage: sessions.page,
          sessionPages: sessions.pages,
          sessionTotal: sessions.total,
          loading: false,
        });
      } catch (error) {
        fail(error);
      }
    },
    [bridge, fail, patch],
  );

  const refreshSessions = useCallback(async (): Promise<void> => {
    const { workspaceId, sessionPage } = stateRef.current;
    if (!bridge || !workspaceId) return;
    try {
      const sessions = (await bridge.call('session.list', {
        workspaceId,
        page: sessionPage,
      })) as { items: RemoteSessionItem[]; page: number; pages: number; total: number };
      patch({
        sessions: sessions.items,
        sessionPage: sessions.page,
        sessionPages: sessions.pages,
        sessionTotal: sessions.total,
      });
    } catch {
      // 列表刷新失败不覆盖当前会话视图；下一次阶段或摘要事件会再试。
    }
  }, [bridge, patch]);

  const bootstrap = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    try {
      const result = (await bridge.call('workspace.list', {})) as {
        workspaces: Array<{ id: string; name: string }>;
      };
      const current = stateRef.current.workspaceId;
      const workspaceId =
        current && result.workspaces.some((item) => item.id === current)
          ? current
          : result.workspaces[0]?.id;
      patch({ workspaces: result.workspaces, workspaceId });
      if (workspaceId) await loadWorkspace(workspaceId);
    } catch (error) {
      fail(error);
    }
  }, [bridge, fail, loadWorkspace, patch]);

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
          const approvalId = (message.params as { approvalId: string }).approvalId;
          setState((prev) => ({
            ...prev,
            approvals: prev.approvals.filter((item) => item.approvalId !== approvalId),
          }));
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
          subscription.current = undefined;
          presentation.current = undefined;
          patch({ phase: 'connecting', busy: false });
          bridge.reconnect();
          return;
        case 'workspace.summaryChanged':
          if (mine && !stateRef.current.conversationId) void refreshSessions();
          return;
        case 'model.changed':
          if (mine && stateRef.current.workspaceId)
            void loadWorkspace(stateRef.current.workspaceId, stateRef.current.sessionPage);
          return;
        default:
          return;
      }
    });
    const offPhase = bridge.onPhase((phase, reason) => {
      patch({ phase, ...(reason === undefined ? {} : { reason }) });
      if (phase !== 'connected') return;
      if (stateRef.current.workspaces.length === 0) void bootstrap();
      else if (stateRef.current.conversationId && !subscription.current)
        void openSession(stateRef.current.conversationId);
    });
    void bridge
      .binding()
      .then((binding) => {
        if (!active) return;
        patch({
          binding,
          phase: binding.phase,
          ...(binding.reason ? { reason: binding.reason } : {}),
        });
        if (binding.phase === 'connected') void bootstrap();
      })
      .catch(fail);
    return () => {
      active = false;
      offEvent();
      offPhase();
    };
  }, [applyEvent, bootstrap, bridge, fail, loadWorkspace, openSession, patch, refreshSessions]);

  const selectWorkspace = useCallback(
    (workspaceId: string): void => {
      void detach();
      patch({ conversationId: undefined, messages: [], approvals: [], title: undefined });
      void loadWorkspace(workspaceId);
    },
    [detach, loadWorkspace, patch],
  );

  const selectSession = useCallback(
    (conversationId: string): void => {
      void openSession(conversationId);
    },
    [openSession],
  );

  const send = useCallback(
    async (text: string, modelId?: string): Promise<boolean> => {
      const { workspaceId, conversationId, modelRevision } = stateRef.current;
      const id = subscription.current;
      if (!bridge || !workspaceId || !conversationId || !id) return false;
      patch({ busy: true, error: undefined });
      try {
        const receipt = (await bridge.call('message.send', {
          subscriptionId: id,
          operationId: operationId(),
          text,
          ...(modelId && modelRevision ? { modelId, modelRevision } : {}),
        })) as RemoteRunReceipt;
        patch({ busy: false, running: receipt.phase !== 'idle' });
        return true;
      } catch (error) {
        fail(error);
        return false;
      }
    },
    [bridge, fail, patch],
  );

  const reply = useCallback(
    async (approval: RemoteApproval, choice: 'allow_once' | 'deny_once'): Promise<void> => {
      const id = subscription.current;
      if (!bridge || !id) return;
      try {
        await bridge.call('approval.reply', {
          subscriptionId: id,
          approvalId: approval.approvalId,
          runId: approval.runId,
          choice,
        });
      } catch (error) {
        fail(error);
      }
    },
    [bridge, fail],
  );

  /** 历史分页：把更早的消息前插到当前视图，游标随主机返回更新。 */
  const loadEarlier = useCallback(async (): Promise<void> => {
    const cursor = stateRef.current.historyCursor;
    const id = subscription.current;
    const current = presentation.current;
    if (!bridge || !cursor || !id || !current) return;
    patch({ busy: true, error: undefined });
    try {
      const page = (await bridge.call('session.history', {
        subscriptionId: id,
        cursor,
      })) as { messages: RemoteMessage[]; nextCursor?: string };
      const known = new Set(current.order);
      const fresh = page.messages.filter((message) => !known.has(message.id));
      presentation.current = {
        ...current,
        messages: [...fresh, ...current.messages],
        order: [...fresh.map((message) => message.id), ...current.order],
      };
      patch({
        messages: selectMessages(presentation.current),
        ...(page.nextCursor ? { historyCursor: page.nextCursor } : { historyCursor: undefined }),
        truncated: Boolean(page.nextCursor),
        busy: false,
      });
    } catch (error) {
      fail(error);
    }
  }, [bridge, fail, patch]);

  const retry = useCallback((): void => {
    patch({ phase: 'connecting', error: undefined });
    bridge?.reconnect();
  }, [bridge, patch]);

  return {
    state,
    selectWorkspace,
    selectSession,
    send,
    reply,
    loadEarlier,
    retry,
    dismissError: () => patch({ error: undefined }),
  };
}
