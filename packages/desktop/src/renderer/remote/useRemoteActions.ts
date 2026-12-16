import type { ViewImageAttachment, ViewMessage } from '@kiturone/kapibala-host/view-model';
import { type RefObject, useCallback, useRef } from 'react';
import type { RemoteExternalSnapshot } from '../../shared/remote-window.js';
import type { RemoteWindowBridge } from './bridge.js';
import {
  type RemoteClientState,
  type RemoteOpenResult,
  type RemoteSelectedHarness,
  type RemoteWorkspaceSessions,
  keepCreatedSessionAfterAttachFailure,
} from './remote-model.js';

/** 已在主机落盘、但尚未成功发出首句的会话；仅供失败重试时复用。 */
export interface PendingCreatedSession {
  readonly workspaceId: string;
  readonly conversationId: string;
}

/**
 * 判断待复用会话能否用于本次草稿发送。
 * 前置约束：必须与当前工作区一致。
 * 失败边界：会话已出现在列表且含消息（用户已在别处使用）时返回 undefined，改为新建。
 */
export function reusableCreatedSession(
  state: Pick<RemoteClientState, 'workspaceId' | 'sessionsByWorkspace'>,
  pending: PendingCreatedSession | undefined,
): PendingCreatedSession | undefined {
  if (!pending || pending.workspaceId !== state.workspaceId) return undefined;
  const listed: RemoteWorkspaceSessions | undefined =
    state.sessionsByWorkspace[pending.workspaceId];
  const item = listed?.items.find((entry) => entry.conversationId === pending.conversationId);
  if (item && item.messageCount > 0) return undefined;
  return pending;
}

function harnessFromSnapshot(snap: RemoteExternalSnapshot): RemoteSelectedHarness {
  const opts = snap.configOptions ?? [];
  const find = (cat: 'model' | 'mode' | 'thought_level') => opts.find((o) => o.category === cat);
  const mOpt = find('model');
  const tOpt = find('thought_level');
  const modeOpt = find('mode');
  const mName = mOpt?.options.find((o) => o.value === mOpt.currentValue)?.name;
  const tName = tOpt?.options.find((o) => o.value === tOpt.currentValue)?.name;
  const modeName = modeOpt?.options.find((o) => o.value === modeOpt.currentValue)?.name;
  return {
    id: snap.session.harnessId,
    name: snap.session.harnessName,
    ...(mOpt?.currentValue ? { modelId: mOpt.currentValue, modelName: mName } : {}),
    ...(tOpt?.currentValue ? { thoughtLevel: tOpt.currentValue, thoughtLevelName: tName } : {}),
    ...(modeOpt?.currentValue ? { modeId: modeOpt.currentValue, modeName } : {}),
  };
}

/**
 * 远程会话创建、取消、重命名/置顶/删除与 ACP 外部代理操作 Hook。
 * 设计取舍：将写操作与外部代理状态归约拆离 `useRemoteClient`，保持单文件简洁并共用同一代际序号防并发竞态。
 */
export function useRemoteActions({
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
  sendNative,
}: {
  readonly bridge: RemoteWindowBridge | undefined;
  readonly stateRef: RefObject<RemoteClientState>;
  readonly generation: RefObject<number>;
  readonly subscription: RefObject<string | undefined>;
  readonly setState: (updater: (prev: RemoteClientState) => RemoteClientState) => void;
  readonly patch: (next: Partial<RemoteClientState>) => void;
  readonly fail: (error: unknown) => void;
  readonly detach: () => Promise<void>;
  readonly openSession: (conversationId: string, workspaceId?: string) => Promise<RemoteOpenResult>;
  readonly refreshModels: (workspaceId?: string) => Promise<void>;
  readonly refreshAllSessions: () => Promise<void>;
  readonly sendNative: (
    text: string,
    modelId?: string,
    attachments?: readonly ViewImageAttachment[],
  ) => Promise<boolean>;
}) {
  /** 已创建但尚未成功发送的会话；见 `reusableCreatedSession`。 */
  const createdSession = useRef<PendingCreatedSession | undefined>(undefined);
  /** 将主机返回的外部代理快照落入渲染态（同时服务首次附着与增量推送）。 */
  const applyExternalSnapshot = useCallback(
    (snap: RemoteExternalSnapshot, workspaceId?: string) => {
      if (snap.subscriptionId) subscription.current = snap.subscriptionId;
      const wsId = workspaceId ?? stateRef.current.workspaceId;
      const running =
        snap.session.status === 'running' ||
        snap.session.status === 'starting' ||
        snap.session.status === 'cancelling';
      setState((prev) => ({
        ...prev,
        ...(wsId ? { workspaceId: wsId } : {}),
        ...(wsId && !prev.expandedWorkspaces[wsId]
          ? { expandedWorkspaces: { ...prev.expandedWorkspaces, [wsId]: true } }
          : {}),
        draftMode: false,
        activeSessionKind: 'external',
        attached: true,
        loading: false,
        busy: false,
        conversationId: undefined,
        externalSessionId: snap.session.id,
        externalSession: snap.session,
        externalApprovals: snap.approvals,
        externalConfigOptions: snap.configOptions,
        selectedHarness: harnessFromSnapshot(snap),
        selectedModelId: undefined,
        title: snap.session.title,
        messages: snap.messages as readonly ViewMessage[],
        approvals: [],
        running,
        truncated: false,
        historyCursor: undefined,
        error: snap.session.lastError,
      }));
    },
    [setState, stateRef, subscription],
  );

  /** 进入指定工作区的新建对话草稿态，允许用户先选模型或 ACP 代理再发首句。 */
  const startNewSession = useCallback(
    (workspaceId = stateRef.current.workspaceId ?? stateRef.current.workspaces[0]?.id): void => {
      if (!workspaceId) return;
      generation.current++;
      void detach();
      const switched = workspaceId !== stateRef.current.workspaceId;
      if (switched) stateRef.current = { ...stateRef.current, workspaceId };
      setState((prev) => ({
        ...prev,
        workspaceId,
        expandedWorkspaces: prev.expandedWorkspaces[workspaceId]
          ? prev.expandedWorkspaces
          : { ...prev.expandedWorkspaces, [workspaceId]: true },
        draftMode: true,
        activeSessionKind: prev.selectedHarness ? 'external' : 'native',
        attached: false,
        loading: false,
        busy: false,
        conversationId: undefined,
        externalSessionId: undefined,
        externalSession: undefined,
        externalApprovals: [],
        externalConfigOptions: undefined,
        messages: [],
        approvals: [],
        title: undefined,
        running: false,
        truncated: false,
        historyCursor: undefined,
        error: undefined,
      }));
      if (switched) void refreshModels(workspaceId);
    },
    [detach, generation, refreshModels, setState, stateRef],
  );

  /** 附着已有的远程外部代理（ACP / CLI）会话并订阅后续快照。 */
  const selectExternalSession = useCallback(
    async (sessionId: string, workspaceId = stateRef.current.workspaceId): Promise<void> => {
      if (!bridge || !workspaceId) return;
      const ticket = ++generation.current;
      const switched = workspaceId !== stateRef.current.workspaceId;
      if (switched) stateRef.current = { ...stateRef.current, workspaceId };
      patch({
        workspaceId,
        draftMode: false,
        activeSessionKind: 'external',
        conversationId: undefined,
        externalSessionId: sessionId,
        loading: true,
        attached: false,
        approvals: [],
        externalApprovals: [],
        messages: [],
        title: undefined,
        busy: false,
        error: undefined,
      });
      try {
        await detach();
        if (ticket !== generation.current) return;
        const [snap] = await Promise.all([
          bridge.call('external.attach', {
            workspaceId,
            sessionId,
          }) as Promise<RemoteExternalSnapshot>,
          switched ? refreshModels(workspaceId) : Promise.resolve(),
        ]);
        if (ticket !== generation.current) {
          if (snap.subscriptionId) {
            void bridge
              .call('session.detach', { subscriptionId: snap.subscriptionId })
              .catch(() => {});
          }
          return;
        }
        applyExternalSnapshot(snap, workspaceId);
      } catch (error) {
        if (ticket === generation.current) fail(error);
      }
    },
    [applyExternalSnapshot, bridge, detach, fail, generation, patch, refreshModels, stateRef],
  );

  /** 选中原生模型（在外部会话中切换原生模型时自动切入草稿态准备新开原生会话）。 */
  const selectModel = useCallback(
    (profileId: string): void => {
      const cur = stateRef.current;
      const isNew = cur.draftMode || (!cur.conversationId && !cur.externalSessionId);
      if (!isNew && cur.activeSessionKind === 'external') {
        startNewSession(cur.workspaceId);
      }
      patch({
        selectedModelId: profileId,
        selectedHarness: undefined,
        activeSessionKind: 'native',
      });
    },
    [patch, startNewSession, stateRef],
  );

  /** 选中 ACP / CLI 外部代理；在同代理已打开会话内切换子模型/模式/档位时实时同步到主机。 */
  const selectHarness = useCallback(
    (choice: RemoteSelectedHarness): void => {
      const cur = stateRef.current;
      const isNew = cur.draftMode || (!cur.conversationId && !cur.externalSessionId);
      const prev = cur.selectedHarness;
      patch({ selectedHarness: choice, selectedModelId: undefined });
      if (
        !isNew &&
        cur.activeSessionKind === 'external' &&
        cur.externalSession?.harnessId === choice.id &&
        subscription.current &&
        bridge
      ) {
        const opts = cur.externalConfigOptions ?? [];
        const updates: Array<{ category: 'model' | 'mode' | 'thought_level'; value: string }> = [];
        if (choice.modelId && choice.modelId !== prev?.modelId) {
          updates.push({ category: 'model', value: choice.modelId });
        }
        if (choice.modeId && choice.modeId !== prev?.modeId) {
          updates.push({ category: 'mode', value: choice.modeId });
        }
        if (choice.thoughtLevel && choice.thoughtLevel !== prev?.thoughtLevel) {
          updates.push({ category: 'thought_level', value: choice.thoughtLevel });
        }
        for (const item of updates) {
          const cfg = opts.find((o) => o.category === item.category);
          if (!cfg) continue;
          void (
            bridge.call('external.setConfig', {
              subscriptionId: subscription.current,
              configId: cfg.id,
              category: item.category,
              value: item.value,
            }) as Promise<RemoteExternalSnapshot>
          )
            .then((snap) => applyExternalSnapshot(snap))
            .catch(fail);
        }
        return;
      }
      if (!isNew) {
        startNewSession(cur.workspaceId);
        patch({
          selectedHarness: choice,
          selectedModelId: undefined,
          activeSessionKind: 'external',
        });
      }
    },
    [applyExternalSnapshot, bridge, fail, patch, startNewSession, stateRef, subscription],
  );

  /** 统一发送入口：草稿态按所选模型/ACP 自动建会话并发送；已打开会话按类型分发。 */
  const sendMessage = useCallback(
    async (text: string, attachments?: readonly ViewImageAttachment[]): Promise<boolean> => {
      const cur = stateRef.current;
      if (!bridge || !cur.workspaceId) return false;
      const trimmed = text.trim();
      if (!trimmed && (!attachments || attachments.length === 0)) return false;

      const isNew = cur.draftMode || (!cur.conversationId && !cur.externalSessionId);
      if (isNew) {
        if (cur.selectedHarness) {
          patch({ busy: true, error: undefined });
          try {
            const snap = (await bridge.call('external.open', {
              workspaceId: cur.workspaceId,
              harnessId: cur.selectedHarness.id,
              prompt: trimmed || ' ',
              ...(cur.selectedHarness.modelId ? { modelId: cur.selectedHarness.modelId } : {}),
              ...(cur.selectedHarness.modeId ? { modeId: cur.selectedHarness.modeId } : {}),
              ...(cur.selectedHarness.thoughtLevel
                ? { thoughtLevel: cur.selectedHarness.thoughtLevel }
                : {}),
            })) as RemoteExternalSnapshot;
            applyExternalSnapshot(snap, cur.workspaceId);
            void refreshAllSessions();
            return true;
          } catch (error) {
            fail(error);
            return false;
          }
        }
        patch({ busy: true, error: undefined });
        try {
          const modelId = cur.selectedModelId;
          // 复用上次「已创建但附着/发送失败」的空会话，避免用户重试一次就在主机上多留一个空会话。
          const reusable = reusableCreatedSession(cur, createdSession.current);
          let target = reusable;
          if (reusable) {
            // `openSession` 不抛错，只回报附着结果；失败原因已由它展示，这里只决定记录的去留。
            const opened = await openSession(reusable.conversationId, reusable.workspaceId);
            if (!opened.attached) {
              // 断线、授权类失败或被更新的操作取代：保留记录并结束本次发送，避免再多建一个空会话。
              if (keepCreatedSessionAfterAttachFailure(opened.code)) return false;
              // 会话在主机上已不存在（例如被删除）：丢弃记录并在本次尝试里改为新建。
              createdSession.current = undefined;
              target = undefined;
            }
          }
          if (!target) {
            const created = (await bridge.call('session.create', {
              workspaceId: cur.workspaceId,
              ...(modelId && cur.modelRevision
                ? { modelId, modelRevision: cur.modelRevision }
                : {}),
            })) as { workspaceId: string; conversationId: string };
            target = { workspaceId: created.workspaceId, conversationId: created.conversationId };
            createdSession.current = target;
            // 新建后附着失败时保留记录：下一次重试直接复用该会话，不再新建。
            const opened = await openSession(target.conversationId, target.workspaceId);
            if (!opened.attached) return false;
          }
          void refreshAllSessions();
          const ok = await sendNative(trimmed || ' ', modelId, attachments);
          // 发送失败时会话仍为空，保留记录供下次重试复用。
          if (ok) createdSession.current = undefined;
          return ok;
        } catch (error) {
          fail(error);
          return false;
        }
      }

      if (cur.activeSessionKind === 'external') {
        const subId = subscription.current;
        if (!subId) return false;
        patch({ busy: true, error: undefined });
        try {
          const snap = (await bridge.call('external.prompt', {
            subscriptionId: subId,
            text: trimmed,
          })) as RemoteExternalSnapshot;
          applyExternalSnapshot(snap);
          return true;
        } catch (error) {
          fail(error);
          return false;
        }
      }

      return await sendNative(trimmed || ' ', cur.selectedModelId, attachments);
    },
    [
      applyExternalSnapshot,
      bridge,
      fail,
      openSession,
      patch,
      refreshAllSessions,
      sendNative,
      stateRef,
      subscription,
    ],
  );

  /** 中断当前运行（原生与外部代理共用入口）。 */
  const cancelRun = useCallback(async (): Promise<void> => {
    const subId = subscription.current;
    if (!bridge || !subId) return;
    try {
      const method =
        stateRef.current.activeSessionKind === 'external' ? 'external.cancel' : 'run.cancel';
      await bridge.call(method, { subscriptionId: subId });
    } catch (error) {
      fail(error);
    }
  }, [bridge, fail, stateRef, subscription]);

  /** 结算外部代理审批。 */
  const replyExternalApproval = useCallback(
    async (approvalId: string, optionId?: string, cancel?: boolean): Promise<void> => {
      const subId = subscription.current;
      if (!bridge || !subId) return;
      try {
        await bridge.call('external.approve', {
          subscriptionId: subId,
          approvalId,
          ...(optionId ? { optionId } : {}),
          ...(cancel !== undefined ? { cancel } : {}),
        });
      } catch (error) {
        fail(error);
      }
    },
    [bridge, fail, subscription],
  );

  return {
    applyExternalSnapshot,
    startNewSession,
    selectExternalSession,
    selectModel,
    selectHarness,
    sendMessage,
    cancelRun,
    replyExternalApproval,
  };
}
