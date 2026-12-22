import type { EventLogger } from '@kiturone/kapibala';
import type { ExternalSessionRecord, ExternalSessionRegistry } from './registry.js';
import { ExternalHarnessError } from './types.js';

interface MinimalLiveSlot {
  readonly record: ExternalSessionRecord;
  readonly approvals: ReadonlyMap<string, unknown>;
  readonly launching?: boolean;
  readonly configuring?: boolean;
}

/** 外部代理会话归档/取消归档执行上下文。 */
export interface ExternalArchiveOpContext {
  readonly registry: ExternalSessionRegistry;
  readonly liveSlots: ReadonlyMap<string, MinimalLiveSlot>;
  readonly openingSessions: ReadonlyMap<string, unknown>;
  readonly closeSession: (id: string, expectedWorkspaceRoot?: string) => Promise<void>;
  readonly resolveSessionId: (id: string, expectedWorkspaceRoot?: string) => string;
  readonly verifyWorkspace: (rec: ExternalSessionRecord, expectedWorkspaceRoot?: string) => void;
  readonly logger?: EventLogger;
  readonly notifyChanged: (rec: ExternalSessionRecord | undefined) => void;
  readonly clearSubscribers?: (id: string) => void;
}

const BUSY_STATUSES = new Set(['starting', 'running', 'waiting_approval', 'cancelling']);

/**
 * 逻辑归档或取消归档外部代理会话：运行中/待审批会话禁止归档，空闲子进程先平滑关闭再写归档标记。
 */
export async function executeExternalSessionArchive(
  ctx: ExternalArchiveOpContext,
  sessionId: string,
  archived: boolean,
  expectedWorkspaceRoot?: string,
): Promise<boolean> {
  const resolvedId = ctx.resolveSessionId(sessionId, expectedWorkspaceRoot);
  const rec = ctx.registry.getRecord(resolvedId);
  if (!rec) return false;
  ctx.verifyWorkspace(rec, expectedWorkspaceRoot);
  if (archived) {
    const slot = ctx.liveSlots.get(resolvedId);
    if (
      slot &&
      (slot.approvals.size > 0 ||
        slot.launching ||
        slot.configuring ||
        BUSY_STATUSES.has(slot.record.status))
    ) {
      throw new ExternalHarnessError(
        'EXTERNAL_SESSION_BUSY',
        '当前外部代理会话正在运行或等待审批，请先停止后再归档',
      );
    }
    if (slot || ctx.openingSessions.has(resolvedId)) {
      await ctx.closeSession(resolvedId, expectedWorkspaceRoot);
    }
  }
  const updated = ctx.registry.setArchived(resolvedId, archived);
  if (!updated) return false;
  if (archived) {
    ctx.logger?.recordAudit({
      level: 'info',
      sessionId: resolvedId,
      domain: 'host.external',
      event: 'external.session_archived',
      fields: { harnessId: updated.harnessId, driverKind: updated.transport },
    });
  } else {
    ctx.logger?.recordAudit({
      level: 'info',
      sessionId: resolvedId,
      domain: 'host.external',
      event: 'external.session_unarchived',
      fields: { harnessId: updated.harnessId, driverKind: updated.transport },
    });
  }
  ctx.notifyChanged(updated);
  return true;
}

/** 删除外部会话记录及其只读快照文件（若仍在运行先自动关闭子进程再删除）。 */
export async function executeExternalSessionDelete(
  ctx: ExternalArchiveOpContext,
  sessionId: string,
  expectedWorkspaceRoot?: string,
): Promise<boolean> {
  const resolvedId = ctx.resolveSessionId(sessionId, expectedWorkspaceRoot);
  const rec = ctx.registry.getRecord(resolvedId);
  if (rec) ctx.verifyWorkspace(rec, expectedWorkspaceRoot);
  if (ctx.liveSlots.has(resolvedId) || ctx.openingSessions.has(resolvedId)) {
    await ctx.closeSession(resolvedId, expectedWorkspaceRoot);
  }
  ctx.clearSubscribers?.(resolvedId);
  const deleted = ctx.registry.deleteRecord(resolvedId);
  ctx.notifyChanged(rec);
  return deleted;
}
