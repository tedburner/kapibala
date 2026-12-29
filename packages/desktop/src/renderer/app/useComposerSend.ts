import type { DesktopAPI, Workspace } from '../../shared/contracts.js';
import { buildNativeSessionKey } from '../adapters/index.js';
import { translateDesktop } from '../i18n.js';
import {
  type ReferenceChip,
  buildDraftScopeKey,
  useSessionStore,
  useSettingsStore,
} from '../stores/index.js';
import type {
  CommandFeedbackItem,
  ComposerSendPayload,
  SelectedExternalHarness,
} from '../surfaces/composer/index.js';
import { refreshSwarmDelivery } from './SwarmDelivery.js';
import {
  buildDelegateNowCommand,
  extractComposerSendReferences,
  toInlineCollaborationIntent,
} from './desktop-helpers.js';
import type { OpenedSession, useDesktopRuntime } from './useDesktopRuntime.js';
import { type StagedExternalNext, executeExternalOrHandoffSend } from './useExternalHandoffs.js';

type RuntimeBag = ReturnType<typeof useDesktopRuntime>;

const scopeOf = (opened: OpenedSession) => ({
  workspaceId: opened.workspaceId,
  sessionId: opened.sessionId,
});

/** 发送异常回滚时恢复原草稿与 `@引用` 胶囊快照，避免网络或握手报错吞掉用户已选上下文。 */
export function restoreDraftAndChips(
  scopeKey: string,
  rawInput: string,
  chips: readonly ReferenceChip[],
): void {
  const cur = useSessionStore.getState();
  if (!cur.draftsByKey[scopeKey]) cur.setDraft(scopeKey, rawInput);
  for (const chip of chips) cur.addReferenceChip(scopeKey, chip);
}

/**
 * 统一发送流水线：编排外部会话/跨代理接力、斜杠命令（含首页 `/skill` 直发）、已打开会话续聊与首页新建会话首轮发送。
 */
export async function executeComposerSend(params: {
  readonly api: DesktopAPI;
  readonly rt: RuntimeBag;
  readonly payload: ComposerSendPayload;
  readonly composerModel?: { readonly id: string; readonly name: string };
  readonly composerHarness?: SelectedExternalHarness;
  readonly activeExtStaged?: StagedExternalNext;
  readonly activeStagedToExt?: SelectedExternalHarness;
  readonly currentWorktreeOption: () =>
    | { readonly enabled: true; readonly branch?: string }
    | undefined;
  readonly resetWorktreeDraft: () => void;
  readonly createNativeSession: (
    space: Workspace,
    explicitProfileId?: string,
  ) => Promise<OpenedSession>;
  readonly openExternalSession: (space: Workspace, sessionId: string) => Promise<void>;
  readonly flushStagedOpenedConfig: (target: OpenedSession) => Promise<void>;
  readonly pushCommandFeedback: (lines: readonly string[]) => void;
  readonly clearStagedExternal: () => void;
  readonly clearStagedLocalToExt: () => void;
}): Promise<boolean> {
  const {
    api,
    rt,
    payload,
    composerModel,
    composerHarness,
    activeExtStaged,
    activeStagedToExt,
    currentWorktreeOption,
    resetWorktreeDraft,
    createNativeSession,
    openExternalSession,
    flushStagedOpenedConfig,
    pushCommandFeedback,
    clearStagedExternal,
    clearStagedLocalToExt,
  } = params;

  const rawInput = payload.text.trim();
  const attachments = payload.attachments ?? [];
  if ((!rawInput && attachments.length === 0) || rt.busy) return false;
  const sessStore = useSessionStore.getState();

  const { input: finalInput, references } = extractComposerSendReferences(
    rawInput,
    payload.references,
  );
  const collaboration = toInlineCollaborationIntent(payload.collaboration);
  const delegateCommand = buildDelegateNowCommand(payload.collaboration, finalInput || rawInput);

  if (delegateCommand && !rawInput.startsWith('/')) {
    const dispatchDelegate = async (target: OpenedSession, scopeKey: string): Promise<boolean> => {
      let ok = false;
      await rt.act(async () => {
        const result = await api.run.command({ ...scopeOf(target), input: delegateCommand });
        if (!result.handled) {
          rt.setError('委派命令未能执行，请检查目标代理配置。');
          return;
        }
        ok = true;
        if (result.feedback.length > 0) pushCommandFeedback(result.feedback);
        sessStore.recordSubmittedPrompt(scopeKey, rawInput, payload.queued);
        if (!payload.queued) {
          sessStore.clearReferenceChips(scopeKey);
          sessStore.clearImageAttachments(scopeKey);
        }
      });
      return ok;
    };
    if (rt.opened) {
      const openScope = buildDraftScopeKey(
        buildNativeSessionKey(rt.opened.workspaceId, rt.opened.conversationId),
        rt.opened.workspaceId,
      );
      return dispatchDelegate(rt.opened, openScope);
    }
    if (rt.workspace?.trusted && composerModel) {
      const launchScope = buildDraftScopeKey(null, rt.workspace.id);
      const created = await createNativeSession(rt.workspace);
      return dispatchDelegate(created, launchScope);
    }
    rt.setError('立即委派需要在已信任的项目或已打开的会话中使用。');
    return false;
  }

  const extOutcome = await executeExternalOrHandoffSend({
    api,
    rt,
    rawInput,
    finalInput,
    attachments,
    snapshotChips: payload.references,
    queued: payload.queued,
    references,
    ...(collaboration ? { collaboration } : {}),
    activeExtStaged,
    activeStagedToExt,
    composerHarness,
    currentWorktreeOption,
    resetWorktreeDraft,
    createNativeSession,
    openExternalSession,
    clearStagedExternal,
    clearStagedLocalToExt,
  });
  if (extOutcome.handled) return extOutcome.sent;

  if (rawInput.startsWith('/')) {
    if (!rt.opened) {
      if (/^\/skill(?:\s|$)/i.test(rawInput) && rt.workspace?.trusted) {
        if (!composerModel) {
          rt.setError('还没有可用模型，请先在设置中为模型填写密钥。');
          return false;
        }
        const launchScope = buildDraftScopeKey(null, rt.workspace.id);
        let handledOk = false;
        await rt.act(async () => {
          const created = await createNativeSession(rt.workspace!);
          const result = await api.run.command({ ...scopeOf(created), input: rawInput });
          if (!result.handled) {
            rt.setError(
              translateDesktop(
                useSettingsStore.getState().resolvedLocale,
                'composer.unknownCommand',
                {
                  command: rawInput.split(/\s+/)[0] ?? '',
                },
              ),
            );
            return;
          }
          handledOk = true;
          if (result.feedback.length > 0) pushCommandFeedback(result.feedback);
          sessStore.recordSubmittedPrompt(launchScope, rawInput);
        });
        return handledOk;
      }
      rt.setError('斜杠命令需要在已打开的会话中使用。');
      return false;
    }
    const openScope = buildDraftScopeKey(
      buildNativeSessionKey(rt.opened.workspaceId, rt.opened.conversationId),
      rt.opened.workspaceId,
    );
    let handledOk = false;
    await rt.act(async () => {
      const result = await api.run.command({ ...scopeOf(rt.opened!), input: rawInput });
      if (/^\s*\/swarm(?:\s|$)/.test(rawInput)) refreshSwarmDelivery();
      if (!result.handled) {
        rt.setError(
          translateDesktop(useSettingsStore.getState().resolvedLocale, 'composer.unknownCommand', {
            command: rawInput.split(/\s+/)[0] ?? '',
          }),
        );
        return;
      }
      handledOk = true;
      if (result.feedback.length > 0) pushCommandFeedback(result.feedback);
      sessStore.recordSubmittedPrompt(openScope, rawInput, payload.queued);
    });
    return handledOk;
  }

  if (rt.opened) {
    const target = rt.opened;
    const runtimeItem = rt.facts.runtime?.items.find((i) => i.sessionId === target.sessionId);
    const ready = rt.facts.runtimeValid && runtimeItem?.cleanup === 'none';
    if (!rt.facts.valid || !ready || (rt.run && rt.run.phase !== 'idle')) return false;
    const scopeKey = buildDraftScopeKey(
      buildNativeSessionKey(target.workspaceId, target.conversationId),
      target.workspaceId,
    );
    if (rawInput) sessStore.recordSubmittedPrompt(scopeKey, rawInput, payload.queued);
    if (!payload.queued) {
      if (!rawInput) sessStore.setDraft(scopeKey, '');
      sessStore.clearReferenceChips(scopeKey);
      sessStore.clearImageAttachments(scopeKey);
    }
    let dispatched = false;
    await rt.act(async () => {
      try {
        await flushStagedOpenedConfig(target);
        await rt.client.start(scopeOf(target), finalInput, {
          ...(references.length > 0 ? { references } : {}),
          ...(collaboration ? { collaboration } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        dispatched = true;
      } catch (err) {
        if (payload.queued) throw err;
        restoreDraftAndChips(scopeKey, rawInput, payload.references);
        for (const att of attachments) {
          useSessionStore.getState().addImageAttachment(scopeKey, { attachment: att });
        }
        throw err;
      }
    });
    return dispatched;
  }

  if (!rt.workspace?.trusted || !rt.facts.runtimeValid) return false;
  if (!composerModel) {
    rt.setError('还没有可用模型，请先在设置中为模型填写密钥。');
    return false;
  }
  const targetSpace = rt.workspace;
  const launchScope = buildDraftScopeKey(null, targetSpace.id);
  if (rawInput) sessStore.recordSubmittedPrompt(launchScope, rawInput);
  else sessStore.setDraft(launchScope, '');
  sessStore.clearReferenceChips(launchScope);
  sessStore.clearImageAttachments(launchScope);
  rt.setPendingLaunchPrompt(finalInput || '[图片]');
  let dispatched = false;
  await rt.act(async () => {
    let newScope: string | undefined;
    try {
      const created = await createNativeSession(targetSpace);
      newScope = buildDraftScopeKey(
        buildNativeSessionKey(created.workspaceId, created.conversationId),
        created.workspaceId,
      );
      if (finalInput) sessStore.recordSubmittedPrompt(newScope, finalInput);
      await rt.client.start(scopeOf(created), finalInput, {
        ...(references.length > 0 ? { references } : {}),
        ...(collaboration ? { collaboration } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      dispatched = true;
      await rt.refreshHistory(targetSpace);
    } catch (err) {
      const restoreScope = newScope ?? launchScope;
      restoreDraftAndChips(restoreScope, rawInput, payload.references);
      for (const att of attachments) {
        useSessionStore.getState().addImageAttachment(restoreScope, { attachment: att });
      }
      throw err;
    } finally {
      rt.setPendingLaunchPrompt(undefined);
    }
  });
  return dispatched;
}

/** 构造命令反馈卡片项（保留最近 5 张）。 */
export function prependCommandFeedback(
  current: readonly CommandFeedbackItem[],
  lines: readonly string[],
): readonly CommandFeedbackItem[] {
  return [{ id: crypto.randomUUID(), lines }, ...current].slice(0, 5);
}
