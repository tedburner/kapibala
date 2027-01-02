import { randomUUID } from 'node:crypto';
import { type SessionWorktreeBinding, digestLogPath } from '@kiturone/kapibala';
import type {
  ViewDiffSummary,
  ViewExternalConfigCategory,
  ViewExternalConfigOption,
  ViewExternalSnapshot,
} from '../../view-model/index.js';
import { extractLastAssistantReplyText } from '../collaboration/checkpoint-locator.js';
import { redactText, sanitizeDisplayText } from '../redaction.js';
import type { ExecutionRunHandle } from '../worktree/index.js';
import {
  mergeHarnessConfigCache,
  readHarnessConfigCache,
  saveHarnessConfigCache,
} from './config-cache.js';
import { computeHarnessConfigDigest } from './config.js';
import { makeTurnSettledDelta } from './incremental.js';
import type { ExternalSessionService } from './service.js';
import {
  type ExternalPromptInput,
  describeHarnessRestrictedReview,
  resolveExternalPromptReferences,
} from './session-ops.js';
import type { LiveSessionSlot } from './slot-runtime.js';
import {
  armIdleTimer,
  buildLiveSnapshot,
  buildSlotTurnMeta,
  cancelAllSlotApprovals,
  clearIdleTimer,
  emitSnapshotImmediate,
  finishSlot,
  flushSlotImmediate,
  persistSlotArchive,
  pushSlotNotice,
  spawnAndBindSlot,
  updateSlotRecord,
  updateSlotRecordSafe,
} from './slot-runtime.js';
import {
  computeRecordDiffSummary,
  ensureWorkspaceNotRunning,
  recordExecutionRootOf,
  recordProjectRootOf,
  requireDriver,
  requireEnabledHarnessDefinition,
  requireTrustedRecord,
  toViewSession,
  verifyExpectedWorkspace,
} from './trust-projection.js';
import {
  type ExternalConfigSelection,
  type ExternalHarnessDefinition,
  ExternalHarnessError,
} from './types.js';

export async function prepareAndLaunchPrompt(
  svc: ExternalSessionService,
  input: ExternalPromptInput,
  signal?: AbortSignal,
): Promise<{
  readonly initialSnapshot: ViewExternalSnapshot;
  readonly completion: Promise<ViewExternalSnapshot>;
}> {
  if (svc.disposed) {
    throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话服务已关闭');
  }
  const resolvedId = svc.resolveSessionId(input.sessionId, input.expectedWorkspaceRoot);
  const promptText = input.text.trim();
  if (!promptText) {
    throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', '发送给外部代理的任务内容不能为空');
  }

  let slot = svc.liveSlots.get(resolvedId);
  if (slot) {
    requireTrustedRecord(svc, slot.record);
    verifyExpectedWorkspace(
      svc,
      recordProjectRootOf(svc, slot.record),
      input.expectedWorkspaceRoot,
    );
    if (slot.closing || slot.configuring || slot.launching || slot.record.status !== 'idle') {
      throw new ExternalHarnessError(
        'EXTERNAL_SESSION_BUSY',
        '当前外部会话正在执行或等待审批，不能并发发送新轮次',
      );
    }
    const currentDef = requireEnabledHarnessDefinition(svc, slot.record.harnessId);
    if (computeHarnessConfigDigest(currentDef) !== slot.record.configDigest) {
      await svc.closeSession(resolvedId).catch(() => {});
      slot = undefined;
    }
  }
  if (!slot) {
    const { record, def, nativeResumeExec } = svc.prepareResume(
      resolvedId,
      input.expectedWorkspaceRoot,
      '当前为外部代理只读历史归档（代理不支持恢复或启动配置已变更），如需继续请新建外部会话',
    );
    svc.coordinator?.assertNotFenced(nativeResumeExec);
    ensureWorkspaceNotRunning(svc, nativeResumeExec, resolvedId);

    const resumeConfig: ExternalConfigSelection[] = [];
    if (input.configOverrides?.modelId?.trim()) {
      resumeConfig.push({ category: 'model', value: input.configOverrides.modelId.trim() });
    }
    if (input.configOverrides?.thoughtLevel?.trim()) {
      resumeConfig.push({
        category: 'thought_level',
        value: input.configOverrides.thoughtLevel.trim(),
      });
    }
    if (input.configOverrides?.modeId?.trim()) {
      resumeConfig.push({ category: 'mode', value: input.configOverrides.modeId.trim() });
    }
    const driver = requireDriver(svc, def.transport);
    slot = await spawnAndBindSlot(svc, {
      record,
      def,
      driver,
      resume: true,
      ...(resumeConfig.length > 0 ? { initialConfig: resumeConfig } : {}),
      signal,
    });
  } else if (input.configOverrides) {
    await applyPromptConfigOverrides(svc, slot, input.configOverrides, signal);
  }

  if (svc.disposed) {
    throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话服务已关闭');
  }
  const { projectRoot: activeProjectRoot, executionRoot: activeExecutionRoot } =
    requireTrustedRecord(svc, slot.record);
  verifyExpectedWorkspace(svc, activeProjectRoot, input.expectedWorkspaceRoot);
  if (slot.closing || slot.configuring || slot.launching || slot.record.status !== 'idle') {
    throw new ExternalHarnessError(
      'EXTERNAL_SESSION_BUSY',
      '当前外部会话正在执行或等待审批，不能并发发送新轮次',
    );
  }
  svc.coordinator?.assertNotFenced(activeExecutionRoot);
  ensureWorkspaceNotRunning(svc, activeExecutionRoot, resolvedId);

  const activeSlot = slot;
  if (activeSlot.closing || svc.liveSlots.get(resolvedId) !== activeSlot) {
    throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话已关闭');
  }
  // 同步占坑，防止等待执行锁或检查点列举期间第二个并发 prompt / setSessionConfig / restore 闯入。
  activeSlot.launching = true;
  clearIdleTimer(svc, activeSlot);

  let coordHandle: ExecutionRunHandle | undefined;
  try {
    coordHandle = svc.coordinator
      ? await svc.coordinator.acquireMutatingLease({
          executionRoot: activeExecutionRoot,
          ownerId: activeSlot.record.id,
          kind: 'external',
          signal,
        })
      : undefined;
    if (svc.disposed || activeSlot.closing || svc.liveSlots.get(resolvedId) !== activeSlot) {
      throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话已关闭');
    }
    if (activeSlot.configuring || activeSlot.record.status !== 'idle') {
      throw new ExternalHarnessError(
        'EXTERNAL_SESSION_BUSY',
        '当前外部会话正在执行或等待审批，不能并发发送新轮次',
      );
    }
    const overlappingNonQueuedRun = svc.coordinator
      ?.listActiveRuns(activeExecutionRoot)
      .find((item) => item.runId !== coordHandle?.runId);
    if (overlappingNonQueuedRun) {
      throw new ExternalHarnessError(
        'EXTERNAL_WORKSPACE_BUSY',
        '同一工作目录仍有运行中的本地任务，请等待其完成后再发送',
      );
    }

    let turnOrdinal = activeSlot.record.turnCount ?? 0;
    if (svc.checkpoints) {
      try {
        const existingCheckpoints = await svc.checkpoints.listCheckpoints({
          projectRoot: activeProjectRoot,
          executionRoot: activeExecutionRoot,
          sessionId: activeSlot.record.id,
        });
        if (existingCheckpoints.length > 0) {
          const maxExisting = Math.max(...existingCheckpoints.map((item) => item.ordinal));
          turnOrdinal = Math.max(turnOrdinal, maxExisting + 1);
        }
      } catch {
        /* 检查点列举异常不阻塞外部对话主路径 */
      }
    }

    // 仅在未设置自定义标题且首轮尚无历史消息时，以脱敏后的首轮用户输入更新标题
    const updatedTitle =
      !activeSlot.record.customTitle && activeSlot.projector.getMessages().length === 0
        ? (sanitizeDisplayText(redactText(promptText, activeSlot.secrets), 80) ??
          activeSlot.record.title)
        : activeSlot.record.title;

    const resolvedRefs = await resolveExternalPromptReferences(svc.sessionOpsCtx(), {
      sessionId: activeSlot.record.id,
      currentProjectRoot: activeProjectRoot,
      userPrompt: promptText,
      handoffContext: input.handoff?.context,
      references: input.references,
      secrets: activeSlot.secrets,
    });
    const displayText = resolvedRefs.displayPrompt;
    const wirePromptText = resolvedRefs.wirePromptText;
    const referenceLabels = resolvedRefs.displayReferences.map((item) =>
      item.kind === 'file'
        ? `@${item.label}${item.projectDisplayName ? ` (${item.projectDisplayName})` : ''}`
        : `@${item.label}${item.projectDisplayName ? ` (${item.projectDisplayName})` : ''}`,
    );
    activeSlot.projector.beginUserTurn(displayText, input.handoff?.fromTitle, {
      expectedEchoText: wirePromptText,
      ...(referenceLabels.length > 0 ? { referenceLabels } : {}),
    });
    const frozenTurnMeta = buildSlotTurnMeta(svc, activeSlot);
    const opId = `extop_${randomUUID().slice(0, 8)}`;
    activeSlot.operation = { id: opId, phase: 'running' };
    svc.options.onDelta?.({
      sessionId: activeSlot.record.id,
      turnId: opId,
      kind: 'user_message',
      messageId: `${opId}:user`,
      text: redactText(promptText, activeSlot.secrets),
    });
    activeSlot.launching = false;
    updateSlotRecord(svc, activeSlot, {
      title: updatedTitle,
      status: 'running',
      turnCount: turnOrdinal + 1,
      lastError: undefined,
    });
    flushSlotImmediate(svc, activeSlot);
    const initialSnapshot = buildLiveSnapshot(svc, activeSlot);

    let postTurnEndTree: string | undefined;
    const finalizePostTurnCheckpoint = async (
      startTree?: string,
      startCommitOid?: string,
    ): Promise<ViewDiffSummary | undefined> => {
      if (!svc.checkpoints || !startTree) return activeSlot.record.diffSummary;
      try {
        const rec = await svc.checkpoints.capturePostTurn({
          projectRoot: activeProjectRoot,
          executionRoot: activeExecutionRoot,
          sessionId: activeSlot.record.id,
          ordinal: turnOrdinal,
          startTree,
          ...(startCommitOid ? { startCommitOid } : {}),
          label: updatedTitle,
        });
        postTurnEndTree = rec?.endTree;
        return await computeRecordDiffSummary(svc, activeSlot.record);
      } catch {
        return activeSlot.record.diffSummary;
      }
    };

    const completion = (async (): Promise<ViewExternalSnapshot> => {
      let preTurnStartTree: string | undefined;
      let preTurnStartCommitOid: string | undefined;
      try {
        if (svc.checkpoints) {
          const preRes = await svc.checkpoints
            .capturePreTurn({
              projectRoot: activeProjectRoot,
              executionRoot: activeExecutionRoot,
              sessionId: activeSlot.record.id,
              ordinal: turnOrdinal,
              signal,
            })
            .catch(() => undefined);
          if (preRes?.captured) {
            preTurnStartTree = preRes.startTree;
            preTurnStartCommitOid = preRes.commitOid;
            activeSlot.activeTurnBaseline = {
              turnId: opId,
              ordinal: turnOrdinal,
              startTree: preRes.startTree,
              skippedUntrackedFiles: preRes.skippedUntrackedFiles ?? [],
            };
          }
        }
        const turnRes = await activeSlot.handle.prompt(wirePromptText, signal);
        const nextDiffSummary = await finalizePostTurnCheckpoint(
          preTurnStartTree,
          preTurnStartCommitOid,
        );
        if (activeSlot.closing) {
          await activeSlot.closing;
          if (nextDiffSummary !== undefined) {
            updateSlotRecordSafe(svc, activeSlot, { diffSummary: nextDiffSummary });
          }
          return buildLiveSnapshot(svc, activeSlot);
        }
        if (svc.liveSlots.get(resolvedId) !== activeSlot) return buildLiveSnapshot(svc, activeSlot);
        cancelAllSlotApprovals(svc, activeSlot);
        const settledTurnMeta = buildSlotTurnMeta(svc, activeSlot) ?? frozenTurnMeta;
        const status = turnRes.stopReason === 'cancelled' ? 'aborted' : 'completed';
        if (status === 'aborted') activeSlot.projector.interruptTurn(settledTurnMeta);
        else activeSlot.projector.completeTurn(turnRes.usage, settledTurnMeta);
        activeSlot.operation = { id: opId, phase: 'idle', result: status };
        svc.options.onDelta?.(makeTurnSettledDelta(activeSlot.record.id, opId, status));
        const assistantReply = extractLastAssistantReplyText(activeSlot.projector.getMessages());
        void Promise.resolve(
          input.onTurnSettled?.({
            status,
            turnId: opId,
            baselineTree: preTurnStartTree,
            snapshotTree: postTurnEndTree,
            skippedUntrackedFiles: activeSlot.activeTurnBaseline?.skippedUntrackedFiles,
            ...(assistantReply ? { assistantReply } : {}),
          }),
        ).catch(() => {});

        if (turnRes.processTerminated) {
          if (nextDiffSummary !== undefined) {
            activeSlot.record = { ...activeSlot.record, diffSummary: nextDiffSummary };
          }
          finishSlot(svc, activeSlot, { status: 'ended' });
        } else {
          updateSlotRecord(svc, activeSlot, {
            status: 'idle',
            ...(nextDiffSummary !== undefined ? { diffSummary: nextDiffSummary } : {}),
          });
          persistSlotArchive(svc, activeSlot);
          armIdleTimer(svc, activeSlot);
          flushSlotImmediate(svc, activeSlot);
          if (turnRes.stopReason === 'completed') {
            svc.options.onAttentionEvent?.({
              kind: 'turn_completed',
              session: toViewSession(svc, activeSlot.record),
            });
          }
        }
        return svc.getSnapshot(activeSlot.record.id);
      } catch (err) {
        const nextDiffSummary = await finalizePostTurnCheckpoint(
          preTurnStartTree,
          preTurnStartCommitOid,
        );
        if (activeSlot.closing) {
          await activeSlot.closing;
          if (nextDiffSummary !== undefined) {
            updateSlotRecordSafe(svc, activeSlot, { diffSummary: nextDiffSummary });
          }
          return buildLiveSnapshot(svc, activeSlot);
        }
        const sanitizedErr = svc.redactErrorInstance(err, activeSlot.secrets);
        if (svc.liveSlots.get(resolvedId) !== activeSlot) throw sanitizedErr;
        cancelAllSlotApprovals(svc, activeSlot);
        activeSlot.projector.interruptTurn(buildSlotTurnMeta(svc, activeSlot) ?? frozenTurnMeta);
        const safeErr =
          sanitizeDisplayText(
            redactText(err instanceof Error ? err.message : String(err), activeSlot.secrets),
            300,
          ) ?? '执行失败';
        activeSlot.operation = { id: opId, phase: 'idle', result: 'failed' };
        svc.options.onDelta?.(makeTurnSettledDelta(activeSlot.record.id, opId, 'failed'));
        void Promise.resolve(
          input.onTurnSettled?.({
            status: 'failed',
            turnId: opId,
            baselineTree: preTurnStartTree,
            snapshotTree: postTurnEndTree,
          }),
        ).catch(() => {});
        pushSlotNotice(svc, activeSlot, {
          id: `notice-${randomUUID().slice(0, 8)}`,
          level: 'error',
          text: safeErr,
        });
        if (err instanceof ExternalHarnessError && err.processTerminated) {
          if (nextDiffSummary !== undefined) {
            activeSlot.record = { ...activeSlot.record, diffSummary: nextDiffSummary };
          }
          finishSlot(svc, activeSlot, { status: 'failed', lastError: safeErr });
        } else {
          updateSlotRecord(svc, activeSlot, {
            status: 'idle',
            lastError: safeErr,
            ...(nextDiffSummary !== undefined ? { diffSummary: nextDiffSummary } : {}),
          });
          persistSlotArchive(svc, activeSlot);
          armIdleTimer(svc, activeSlot);
          flushSlotImmediate(svc, activeSlot);
        }
        svc.options.onAttentionEvent?.({
          kind: 'turn_failed',
          session: toViewSession(svc, activeSlot.record),
        });
        throw sanitizedErr;
      } finally {
        activeSlot.activeTurnBaseline = undefined;
        coordHandle?.release();
      }
    })();

    return { initialSnapshot, completion };
  } catch (launchErr) {
    activeSlot.launching = false;
    coordHandle?.release();
    if (
      !activeSlot.closing &&
      activeSlot.record.status === 'idle' &&
      svc.liveSlots.get(resolvedId) === activeSlot
    ) {
      armIdleTimer(svc, activeSlot);
    }
    throw launchErr;
  }
}

/** 回复指定外部会话中的挂起人工审批请求；未知选项抛错且不销毁原挂起审批单。 */

export async function applyPromptConfigOverrides(
  svc: ExternalSessionService,
  slot: LiveSessionSlot,
  overrides: {
    readonly modelId?: string;
    readonly modeId?: string;
    readonly thoughtLevel?: string;
  },
  signal?: AbortSignal,
): Promise<void> {
  const setConfigFn = slot.handle.setConfigOption;
  if (!setConfigFn) return;

  const desired: { category: ViewExternalConfigCategory; value: string }[] = [];
  if (overrides.modelId?.trim()) {
    const currentVal = slot.configOptions?.find((o) => o.category === 'model')?.currentValue;
    if (currentVal !== overrides.modelId.trim()) {
      desired.push({ category: 'model', value: overrides.modelId.trim() });
    }
  }
  if (overrides.thoughtLevel?.trim()) {
    const currentVal = slot.configOptions?.find(
      (o) => o.category === 'thought_level',
    )?.currentValue;
    if (currentVal !== overrides.thoughtLevel.trim()) {
      desired.push({ category: 'thought_level', value: overrides.thoughtLevel.trim() });
    }
  }
  if (overrides.modeId?.trim()) {
    const currentVal = slot.configOptions?.find((o) => o.category === 'mode')?.currentValue;
    if (currentVal !== overrides.modeId.trim()) {
      desired.push({ category: 'mode', value: overrides.modeId.trim() });
    }
  }
  if (desired.length === 0) return;

  slot.configuring = true;
  clearIdleTimer(svc, slot);
  try {
    for (const step of desired) {
      // 若先切换了模型，再次核对新模型下是否确实暴露该类别配置项（例如切到无 effort 变体的模型时跳过残留档位）
      const activeOpt = slot.configOptions?.find((o) => o.category === step.category);
      if (step.category === 'thought_level' && slot.configOptions && !activeOpt) {
        continue;
      }
      const configId = activeOpt?.id ?? step.category;
      const updated = await setConfigFn.call(
        slot.handle,
        { configId, category: step.category, value: step.value },
        signal,
      );
      if (updated.configOptions && updated.configOptions.length > 0) {
        slot.configOptions = updated.configOptions;
        mergeHarnessConfigCache(
          svc.homeDir,
          slot.record.harnessId,
          slot.record.configDigest,
          updated.configOptions,
        );
      }
      const refreshedThoughtOpt = updated.configOptions?.find(
        (opt) => opt.category === 'thought_level',
      );
      const clearStaleThought =
        step.category === 'model' &&
        updated.thoughtLevelLabel === undefined &&
        (!refreshedThoughtOpt || refreshedThoughtOpt.options.length === 0);
      updateSlotRecordSafe(svc, slot, {
        ...(updated.modelLabel !== undefined ? { modelLabel: updated.modelLabel } : {}),
        ...(updated.modeLabel !== undefined ? { modeLabel: updated.modeLabel } : {}),
        ...(updated.thoughtLevelLabel !== undefined
          ? { thoughtLevelLabel: updated.thoughtLevelLabel }
          : clearStaleThought
            ? { thoughtLevelLabel: undefined }
            : {}),
      });
    }
  } finally {
    slot.configuring = false;
    if (
      !slot.closing &&
      !slot.launching &&
      slot.record.status === 'idle' &&
      svc.liveSlots.get(slot.record.id) === slot
    ) {
      armIdleTimer(svc, slot);
    }
  }
}
