import { randomUUID } from 'node:crypto';
import { digestLogPath } from '@kiturone/kapibala';
import type {
  ViewExternalApproval,
  ViewExternalConfigOption,
  ViewExternalSnapshot,
  ViewNotice,
  ViewOperation,
  ViewTurnMeta,
} from '../../view-model/index.js';
import { redactText, sanitizeDisplayText } from '../redaction.js';
import { mergeHarnessConfigCache, saveHarnessConfigCache } from './config-cache.js';
import { ExternalTranscriptProjector } from './drivers/acp/projector.js';
import {
  makeTurnSettledDelta,
  mapExternalEventToDelta,
  sanitizeExternalDelta,
} from './incremental.js';
import type { ExternalSessionRecord } from './registry.js';
import type { ExternalSessionService } from './service.js';
import type { ExternalActiveTurnBaseline } from './session-ops.js';
import {
  buildLiveSnapshot,
  buildSlotTurnMeta,
  recordExecutionRootOf,
  recordProjectRootOf,
  toViewSession,
} from './trust-projection.js';
export { buildLiveSnapshot, buildSlotTurnMeta };
import {
  type LiveApprovalEntry,
  type LiveSessionSlot,
  MAX_LIVE_NOTICES,
  type OpeningReservation,
  STREAM_COALESCE_MS,
} from './slot-types.js';
import {
  type ExternalConfigSelection,
  type ExternalDriverSessionHandle,
  type ExternalEvent,
  type ExternalHarnessDefinition,
  type ExternalHarnessDriver,
  ExternalHarnessError,
} from './types.js';
export type { LiveApprovalEntry, LiveSessionSlot, OpeningReservation };

export async function spawnAndBindSlot(
  svc: ExternalSessionService,
  params: {
    readonly record: ExternalSessionRecord;
    readonly def: ExternalHarnessDefinition;
    readonly driver: ExternalHarnessDriver;
    readonly secrets?: readonly string[];
    readonly resume?: boolean;
    readonly initialConfig?: readonly ExternalConfigSelection[];
    readonly signal?: AbortSignal;
  },
): Promise<LiveSessionSlot> {
  if (svc.liveSlots.has(params.record.id) || svc.openingSessions.has(params.record.id)) {
    throw new ExternalHarnessError('EXTERNAL_SESSION_BUSY', '当前外部会话已在启动或已存在活跃进程');
  }

  const secrets =
    params.secrets ?? svc.collectSecrets(recordProjectRootOf(svc, params.record), params.def);
  const projector = new ExternalTranscriptProjector(params.record.id, secrets);
  const claimed = svc.registry.upsertRecord(
    { ...params.record, status: 'starting', updatedAt: Date.now() },
    params.resume,
  );
  const existingArchive = params.resume ? svc.registry.readArchive(claimed.id) : undefined;
  if (existingArchive?.messages.length) {
    projector.replaceMessages(existingArchive.messages, existingArchive.truncated);
  }
  if (existingArchive?.plan?.items.length) {
    projector.applyEvent({ type: 'plan_updated', items: existingArchive.plan.items });
  }

  const slot: LiveSessionSlot = {
    record: claimed,
    handle: undefined as unknown as ExternalDriverSessionHandle,
    projector,
    approvals: new Map(),
    notices: existingArchive?.notices ? [...existingArchive.notices] : [],
    sequence: 0,
    truncatedArchive: Boolean(existingArchive?.truncated),
    secrets,
  };

  const openingAbort = new AbortController();
  const onParentAbort = (): void => {
    openingAbort.abort();
  };
  if (params.signal?.aborted) {
    openingAbort.abort();
  } else {
    params.signal?.addEventListener('abort', onParentAbort, { once: true });
  }

  let settleOpening!: () => void;
  const settled = new Promise<void>((resolve) => {
    settleOpening = resolve;
  });
  svc.openingSessions.set(params.record.id, {
    projectRoot: recordProjectRootOf(svc, params.record),
    executionRoot: recordExecutionRootOf(svc, params.record),
    title: params.record.title,
    abort: openingAbort,
    settled,
    slot,
  });
  notifyListChanged(svc, recordProjectRootOf(svc, claimed));

  try {
    const opened = await params.driver.open({
      def: params.def,
      workspaceRoot: recordExecutionRootOf(svc, params.record),
      ...(params.resume && claimed.nativeSessionId
        ? { nativeSessionId: claimed.nativeSessionId }
        : {}),
      ...(!params.resume && params.initialConfig?.length
        ? { initialConfig: params.initialConfig }
        : {}),
      signal: openingAbort.signal,
      onEvent: (event) => handleDriverEvent(svc, slot, event),
    });
    slot.handle = opened.handle;

    if (svc.disposed || openingAbort.signal.aborted) {
      throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话启动已取消');
    }

    if (
      !existingArchive?.messages.length &&
      opened.replayedMessages &&
      opened.replayedMessages.length > 0
    ) {
      slot.projector.replaceMessages(opened.replayedMessages);
    }
    if (opened.configOptions && opened.configOptions.length > 0) {
      slot.configOptions = opened.configOptions;
      mergeHarnessConfigCache(
        svc.homeDir,
        params.def.id,
        params.record.configDigest,
        opened.configOptions,
      );
    }

    const updatedRecord: ExternalSessionRecord = {
      ...slot.record,
      status: 'idle',
      ...(opened.nativeSessionId
        ? { nativeSessionId: opened.nativeSessionId }
        : slot.record.nativeSessionId
          ? { nativeSessionId: slot.record.nativeSessionId }
          : {}),
      resumable: Boolean(opened.resumable || slot.record.resumable),
      ...(opened.modelLabel
        ? { modelLabel: opened.modelLabel }
        : slot.record.modelLabel
          ? { modelLabel: slot.record.modelLabel }
          : {}),
      ...(opened.modeLabel
        ? { modeLabel: opened.modeLabel }
        : slot.record.modeLabel
          ? { modeLabel: slot.record.modeLabel }
          : {}),
      ...(opened.thoughtLevelLabel
        ? { thoughtLevelLabel: opened.thoughtLevelLabel }
        : slot.record.thoughtLevelLabel
          ? { thoughtLevelLabel: slot.record.thoughtLevelLabel }
          : {}),
      updatedAt: Date.now(),
    };
    slot.record = svc.registry.upsertRecord(updatedRecord);
    svc.liveSlots.set(updatedRecord.id, slot);
    return slot;
  } catch (err) {
    await slot.handle?.close().catch(() => {});
    clearSlotTimers(svc, slot);
    cancelAllSlotApprovals(svc, slot);
    const aborted = openingAbort.signal.aborted;
    const rawErr = err instanceof Error ? err.message : String(err);
    if (
      !params.resume &&
      slot.projector.getMessages().length === 0 &&
      !svc.registry.hasArchive(claimed.id)
    ) {
      try {
        svc.registry.deleteRecord(claimed.id);
      } catch {
        /* ignore cleanup failure */
      }
    } else {
      updateSlotRecordSafe(svc, slot, {
        status: aborted ? 'ended' : 'failed',
        lastError: aborted ? undefined : sanitizeDisplayText(redactText(rawErr, secrets), 300),
      });
    }
    notifyListChanged(svc, recordProjectRootOf(svc, claimed));
    throw svc.redactErrorInstance(err, secrets);
  } finally {
    params.signal?.removeEventListener('abort', onParentAbort);
    svc.openingSessions.delete(params.record.id);
    settleOpening();
  }
}

export function handleDriverEvent(
  svc: ExternalSessionService,
  slot: LiveSessionSlot,
  event: ExternalEvent,
): void {
  if (
    slot.closing ||
    (svc.liveSlots.get(slot.record.id) !== slot &&
      svc.openingSessions.get(slot.record.id)?.slot !== slot)
  ) {
    if (event.type === 'approval_requested') event.respond({ outcome: 'cancelled' });
    return;
  }
  if (svc.options.onDelta && slot.operation) {
    const turnId = slot.operation.id;
    const delta = mapExternalEventToDelta(
      { sessionId: slot.record.id, turnId, messageId: `${turnId}:assistant` },
      event,
    );
    if (delta) {
      svc.options.onDelta(sanitizeExternalDelta(delta, (t) => redactText(t, slot.secrets)));
    }
  }
  switch (event.type) {
    case 'text_delta':
    case 'thought_delta':
    case 'user_delta': {
      slot.projector.applyEvent(event);
      if (slot.projector.wasTruncated()) {
        slot.truncatedArchive = true;
      }
      scheduleCoalescedFlush(svc, slot);
      return;
    }
    case 'tool_upsert': {
      slot.projector.applyEvent(event);
      if (slot.projector.wasTruncated()) {
        slot.truncatedArchive = true;
      }
      // 运行中工具的增量输出合并走 50ms 节流窗口，避免高频 outputDelta 淹没 IPC；开始与终态仍即时推送。
      if (event.tool.status === 'running' && event.tool.result !== undefined) {
        scheduleCoalescedFlush(svc, slot);
      } else {
        emitSnapshotImmediate(svc, slot);
      }
      return;
    }
    case 'plan_updated': {
      slot.projector.applyEvent(event);
      if (slot.projector.wasTruncated()) {
        slot.truncatedArchive = true;
      }
      emitSnapshotImmediate(svc, slot);
      return;
    }
    case 'config_updated': {
      if (event.configOptions && event.configOptions.length > 0) {
        slot.configOptions = event.configOptions;
        mergeHarnessConfigCache(
          svc.homeDir,
          slot.record.harnessId,
          slot.record.configDigest,
          event.configOptions,
        );
      }
      updateSlotRecordSafe(svc, slot, {
        ...(event.nativeSessionId ? { nativeSessionId: event.nativeSessionId } : {}),
        ...(event.resumable !== undefined ? { resumable: event.resumable } : {}),
        ...(event.modelLabel ? { modelLabel: event.modelLabel } : {}),
        ...(event.modeLabel ? { modeLabel: event.modeLabel } : {}),
        ...(event.thoughtLevelLabel ? { thoughtLevelLabel: event.thoughtLevelLabel } : {}),
      });
      flushSlotImmediate(svc, slot);
      return;
    }
    case 'approval_cancelled': {
      let removed = false;
      for (const [aprId, entry] of slot.approvals) {
        if (entry.requestId === event.requestId) {
          clearTimeout(entry.timer);
          slot.approvals.delete(aprId);
          removed = true;
        }
      }
      if (removed) {
        if (slot.approvals.size === 0 && slot.record.status === 'waiting_approval') {
          const nextStatus = slot.operation?.phase === 'running' ? 'running' : 'idle';
          updateSlotRecordSafe(svc, slot, { status: nextStatus });
          if (nextStatus === 'idle') {
            armIdleTimer(svc, slot);
          }
        }
        flushSlotImmediate(svc, slot);
      }
      return;
    }
    case 'approval_requested': {
      if (
        slot.closing ||
        slot.record.status === 'cancelling' ||
        slot.operation?.phase !== 'running'
      ) {
        event.respond({ outcome: 'cancelled' });
        return;
      }
      const approvalId = `extapr_${randomUUID().slice(0, 12)}`;
      const expiresAt = Date.now() + svc.approvalTimeoutMs;
      const view: ViewExternalApproval = {
        approvalId,
        sessionId: slot.record.id,
        toolCallId: event.toolCallId.slice(0, 256) || 'tool',
        toolTitle: redactText(event.toolTitle, slot.secrets),
        ...(event.target ? { target: redactText(event.target, slot.secrets) } : {}),
        ...(event.warning ? { warning: redactText(event.warning, slot.secrets) } : {}),
        options: event.options.map((o) => ({
          optionId: o.optionId,
          label: redactText(o.label, slot.secrets),
          kind: o.kind,
        })),
        expiresAt,
      };

      const timer = setTimeout(() => {
        if (!slot.approvals.has(approvalId)) return;
        slot.approvals.delete(approvalId);
        void svc
          .auditExternal('external.approval_decided', slot.record.id, {
            harnessId: slot.record.harnessId,
            driverKind: slot.record.transport,
            decision: 'deny',
            decisionSource: 'timeout',
            approvalChoice: 'cancel',
          })
          .catch(() => {});
        event.respond({ outcome: 'cancelled' });
        pushSlotNotice(svc, slot, {
          id: `notice-${randomUUID().slice(0, 8)}`,
          level: 'warning',
          text: `外部审批「${view.toolTitle}」已超时（${Math.round(svc.approvalTimeoutMs / 1000)}s），已自动按取消拒绝`,
        });
        if (slot.approvals.size === 0 && slot.record.status === 'waiting_approval') {
          const nextStatus = slot.operation?.phase === 'running' ? 'running' : 'idle';
          updateSlotRecordSafe(svc, slot, { status: nextStatus });
          if (nextStatus === 'idle') {
            armIdleTimer(svc, slot);
          }
        }
        flushSlotImmediate(svc, slot);
      }, svc.approvalTimeoutMs);
      timer.unref?.();

      slot.approvals.set(approvalId, {
        requestId: event.requestId,
        view,
        timer,
        respond: event.respond,
      });
      updateSlotRecordSafe(svc, slot, { status: 'waiting_approval' });
      flushSlotImmediate(svc, slot);
      svc.options.onAttentionEvent?.({
        kind: 'approval_requested',
        session: toViewSession(svc, slot.record),
      });
      return;
    }
    case 'diagnostic': {
      if (event.level === 'warning' || event.level === 'error') {
        pushSlotNotice(svc, slot, {
          id: `notice-${randomUUID().slice(0, 8)}`,
          level: event.level,
          text: redactText(event.text, slot.secrets),
        });
        emitSnapshotImmediate(svc, slot);
      }
      return;
    }
    case 'closed': {
      if (svc.liveSlots.get(slot.record.id) !== slot) return;
      const running = slot.operation?.phase === 'running';
      slot.projector.interruptTurn();
      slot.operation = undefined;
      const crashed = running || event.signal !== null || (event.code !== 0 && event.code !== null);
      const errTail = event.stderrTail
        ? sanitizeDisplayText(redactText(event.stderrTail, slot.secrets), 240)
        : undefined;
      const fallbackCrashMsg = event.signal
        ? `外部代理进程因信号 ${event.signal} 终止`
        : '外部代理进程已异常退出';
      finishSlot(svc, slot, {
        status: crashed ? 'failed' : 'ended',
        lastError: crashed ? (errTail ?? fallbackCrashMsg) : undefined,
      });
      void svc.logExternal(
        crashed ? 'error' : 'info',
        crashed ? 'external.session_failed' : 'external.session_closed',
        slot.record.id,
        {
          harnessId: slot.record.harnessId,
          driverKind: slot.record.transport,
          exitCode: event.code,
          signal: event.signal ?? null,
          status: crashed ? 'failed' : 'ended',
        },
      );
      if (running)
        svc.options.onAttentionEvent?.({
          kind: 'turn_failed',
          session: toViewSession(svc, slot.record),
        });
      return;
    }
  }
}

export function pushSlotNotice(
  svc: ExternalSessionService,
  slot: LiveSessionSlot,
  notice: ViewNotice,
): void {
  slot.notices.push(notice);
  if (slot.notices.length > MAX_LIVE_NOTICES) {
    slot.notices.splice(0, slot.notices.length - MAX_LIVE_NOTICES);
  }
}

export function scheduleCoalescedFlush(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  if (slot.coalesceTimer !== undefined) return;
  slot.coalesceTimer = setTimeout(() => {
    slot.coalesceTimer = undefined;
    emitSnapshot(svc, slot);
  }, STREAM_COALESCE_MS);
  slot.coalesceTimer.unref?.();
}

export function emitSnapshotImmediate(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  clearTimeout(slot.coalesceTimer);
  slot.coalesceTimer = undefined;
  emitSnapshot(svc, slot);
}

export function flushSlotImmediate(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  emitSnapshotImmediate(svc, slot);
  notifyListChanged(svc, recordProjectRootOf(svc, slot.record));
}

export function emitSnapshot(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  slot.sequence += 1;
  const listeners = svc.sessionSubscribers.get(slot.record.id);
  if (!listeners || listeners.size === 0) return;
  const snap = buildLiveSnapshot(svc, slot);
  for (const listener of listeners) {
    try {
      listener(snap);
    } catch {
      /* 隔离订阅者异常 */
    }
  }
}

export function notifyListChanged(svc: ExternalSessionService, workspaceRoot?: string): void {
  for (const listener of svc.listSubscribers) {
    try {
      listener(workspaceRoot);
    } catch {
      /* ignore */
    }
  }
}

export function armIdleTimer(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  clearIdleTimer(svc, slot);
  if (svc.idleTimeoutMs <= 0) return;
  slot.idleTimer = setTimeout(() => {
    slot.idleTimer = undefined;
    if (slot.record.status === 'idle' && slot.approvals.size === 0) {
      void svc.closeSession(slot.record.id).catch(() => {});
    }
  }, svc.idleTimeoutMs);
  slot.idleTimer.unref?.();
}

export function clearIdleTimer(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  clearTimeout(slot.idleTimer);
  slot.idleTimer = undefined;
}

export function clearSlotTimers(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  clearIdleTimer(svc, slot);
  clearTimeout(slot.coalesceTimer);
  slot.coalesceTimer = undefined;
}

export function cancelAllSlotApprovals(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  for (const [id, entry] of slot.approvals) {
    slot.approvals.delete(id);
    clearTimeout(entry.timer);
    entry.respond({ outcome: 'cancelled' });
  }
}

export function persistSlotArchive(svc: ExternalSessionService, slot: LiveSessionSlot): void {
  try {
    const alreadyTruncated = slot.truncatedArchive || slot.projector.wasTruncated();
    const { truncated } = svc.registry.saveArchive(
      slot.record.id,
      {
        messages: slot.projector.getMessages(),
        plan: slot.projector.getPlan(),
        notices: slot.notices,
        alreadyTruncated,
      },
      slot.secrets,
    );
    if (truncated) {
      slot.truncatedArchive = true;
    }
  } catch {
    /* 快照写盘失败不阻断会话收口 */
  }
}

export function updateSlotRecord(
  svc: ExternalSessionService,
  slot: LiveSessionSlot,
  patch: Partial<Omit<ExternalSessionRecord, 'id' | 'createdAt'>>,
): void {
  const next: ExternalSessionRecord = {
    ...slot.record,
    ...patch,
    updatedAt: Date.now(),
  };
  slot.record = svc.registry.upsertRecord(next);
}

export function updateSlotRecordSafe(
  svc: ExternalSessionService,
  slot: LiveSessionSlot,
  patch: Partial<Omit<ExternalSessionRecord, 'id' | 'createdAt'>>,
): void {
  try {
    updateSlotRecord(svc, slot, patch);
  } catch {
    slot.record = {
      ...slot.record,
      ...patch,
      updatedAt: Date.now(),
    };
  }
}

/** 子进程已收口后先归档，再释放持久归属；`finally` 保证即便磁盘短暂忙也不将死槽滞留在 `liveSlots`。 */
export function finishSlot(
  svc: ExternalSessionService,
  slot: LiveSessionSlot,
  patch: { readonly status: 'ended' | 'failed'; readonly lastError?: string },
): void {
  clearSlotTimers(svc, slot);
  cancelAllSlotApprovals(svc, slot);
  persistSlotArchive(svc, slot);
  try {
    updateSlotRecordSafe(svc, slot, patch);
  } finally {
    svc.liveSlots.delete(slot.record.id);
    svc.options.onSessionClosed?.(slot.record.id);
    flushSlotImmediate(svc, slot);
  }
}
