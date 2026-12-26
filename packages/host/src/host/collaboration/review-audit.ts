/**
 * @fileoverview 多 Agent 协作审查专用审计事件发射器（严格脱敏、零明文凭据与零裸绝对路径）。
 */

import type { EventLogger } from '@kiturone/kapibala';
import { redactCommonSecrets, sanitizeDisplayText } from '../redaction.js';
import type { CollaborationRun } from './review-types.js';

/** 记录审查启动审计事件。 */
export async function auditReviewStarted(
  logger: EventLogger | undefined,
  run: CollaborationRun,
  targetKind: string,
): Promise<void> {
  if (!logger) return;
  await logger
    .recordAudit({
      level: 'info',
      domain: 'host.collaboration',
      event: 'collaboration.review_started',
      sessionId: run.sessionId,
      runId: run.runId,
      fields: { mode: run.mode, status: run.status, collabKind: targetKind },
    })
    .catch(() => {});
}

/** 记录审查轮次结算审计事件。 */
export async function auditRoundCompleted(
  logger: EventLogger | undefined,
  run: CollaborationRun,
  fields: Record<string, unknown>,
): Promise<void> {
  if (!logger) return;
  await logger
    .recordAudit({
      level: 'info',
      domain: 'host.collaboration',
      event: 'collaboration.round_completed',
      sessionId: run.sessionId,
      runId: run.runId,
      fields,
    })
    .catch(() => {});
}

/** 记录回传修复派发审计事件。 */
export async function auditFixDispatched(
  logger: EventLogger | undefined,
  run: CollaborationRun,
  selectedCount: number,
): Promise<void> {
  if (!logger) return;
  await logger
    .recordAudit({
      level: 'info',
      domain: 'host.collaboration',
      event: 'collaboration.fix_dispatched',
      sessionId: run.sessionId,
      runId: run.runId,
      fields: { step: run.validRoundsCompleted, count: selectedCount, status: 'fixing' },
    })
    .catch(() => {});
}

/** 记录受限审查沙箱违规熔断审计事件。 */
export async function auditSandboxViolation(
  logger: EventLogger | undefined,
  run: CollaborationRun,
  round: number,
  attempt: number,
  reason: string,
  status: string,
): Promise<void> {
  if (!logger) return;
  const safeReason = sanitizeDisplayText(redactCommonSecrets(reason), 240) ?? 'sandbox_violation';
  await logger
    .recordAudit({
      level: 'warn',
      domain: 'host.collaboration',
      event: 'collaboration.sandbox_violation',
      sessionId: run.sessionId,
      runId: run.runId,
      fields: { step: round, attempt, reason: safeReason, status },
    })
    .catch(() => {});
}

/** 记录协作审查取消审计事件。 */
export async function auditReviewCancelled(
  logger: EventLogger | undefined,
  run: CollaborationRun,
): Promise<void> {
  if (!logger) return;
  await logger
    .recordAudit({
      level: 'info',
      domain: 'host.collaboration',
      event: 'collaboration.cancelled',
      sessionId: run.sessionId,
      runId: run.runId,
      fields: { status: 'cancelled', step: run.validRoundsCompleted },
    })
    .catch(() => {});
}
