/**
 * @fileoverview 审查报告反假绿严格解析器、跨轮指纹匹配、问题处置流转与状态迁移纯函数。
 *
 * 核心不变量：严禁将解析失败或截断降级为空 finding 假通过；跨轮按 `(normalizedPath, category, evidenceFingerprint)`
 * 匹配；主 Agent 仅可标 `fixed_claimed | rejected | deferred`，唯有下一轮独立复核才可翻转为 `verified`。
 */

import { createHash } from 'node:crypto';
import { redactText } from '../redaction.js';
import type * as T from './review-types.js';
import {
  CollaborationError,
  REVIEW_DATA_HEADER,
  isTerminalCollaborationStatus,
} from './review-types.js';

const VERDICTS = new Set('approved,changes_requested,needs_discussion,blocked'.split(','));
const SEVERITIES = new Set('blocker,high,medium,low,info'.split(','));
const SIDES = new Set(['old', 'new', 'file']);
const CHECK_STATUSES = new Set(['passed', 'failed', 'skipped', 'not_run']);
const GAP_KINDS = new Set(
  'skipped_untracked,binary_file,lfs_pointer,submodule_gitlink,truncated_budget,excluded_or_sensitive,symlink_rejected,context_omitted'.split(
    ',',
  ),
);
const MAIN_ALLOWED = new Set<T.CollaborationFindingDisposition>([
  'fixed_claimed',
  'rejected',
  'deferred',
]);

/** 审查报告解析配置。 */
export interface ParseReviewReportOptions {
  readonly knownSecrets?: readonly string[];
  readonly defaultCoverageGaps?: readonly T.CollaborationCoverageGap[];
  readonly round?: number;
  readonly outputTruncated?: boolean;
  readonly maxRawExcerptChars?: number;
}

/** 反假绿解析结果：失败时绝不伪造通过报告，仅返回原因码与脱敏摘录。 */
export type ParseReviewReportResult =
  | { readonly ok: true; readonly report: T.CollaborationReviewReport }
  | {
      readonly ok: false;
      readonly reason: 'report_invalid' | 'truncated';
      readonly rawRedacted: string;
      readonly detail: string;
    };

/** 跨轮问题对账结果。 */
export interface ReconcileFindingsResult {
  readonly mergedFindings: readonly T.CollaborationFinding[];
  readonly newlyVerifiedIds: readonly string[];
  readonly reopenedIds: readonly string[];
  readonly disputedBlockingIds: readonly string[];
  readonly hasBlockingDisagreement: boolean;
}

/** 将文件路径规范化为 POSIX 相对路径。 */
export const normalizeFindingPath = (rawPath: string): string =>
  rawPath.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\.\//, '');

/** 计算问题证据文本的空白无关稳定摘要（16 位十六进制 `sha256`）。 */
export const computeEvidenceFingerprint = (evidence: string): string =>
  createHash('sha256')
    .update(evidence.trim().replace(/\s+/g, ' ').toLowerCase(), 'utf8')
    .digest('hex')
    .slice(0, 16);

/** 基于 `(normalizedPath, category, evidenceFingerprint)` 计算跨轮稳定指纹（排除行号防偏移）。 */
export function computeFindingFingerprint(input: {
  readonly path: string;
  readonly category?: string;
  readonly evidence: string;
}): string {
  const p = normalizeFindingPath(input.path);
  const cat = (input.category?.trim().toLowerCase() || 'general').replace(/\s+/g, '_');
  const ev = computeEvidenceFingerprint(input.evidence);
  return createHash('sha256').update(`${p}\0${cat}\0${ev}`, 'utf8').digest('hex').slice(0, 24);
}

/** 判定给定严重度是否属于阻塞项。 */
export const isBlockingSeverity = (severity: T.CollaborationFindingSeverity): boolean =>
  severity === 'blocker';

/** 统计仍未闭环的阻塞问题数（排除 `verified` 与 `dismissed_by_user`）。 */
export const countOpenBlockingFindings = (findings: readonly T.CollaborationFinding[]): number =>
  findings.filter(
    (f) =>
      f.severity === 'blocker' &&
      f.disposition !== 'verified' &&
      f.disposition !== 'dismissed_by_user',
  ).length;

/** 判定自动化检查清单是否满足结案放行条件。 */
export const areCollaborationChecksPassing = (
  checks: readonly T.CollaborationCheckResult[],
  required: boolean,
): boolean => !required || checks.every((c) => c.status === 'passed' || c.status === 'skipped');

/** 将审查输出包裹为受控纯数据块，防指令注入或触发新委派。 */
export const wrapReviewerDataAsUntrusted = (
  text: string,
  secrets: readonly string[] = [],
): string => `${REVIEW_DATA_HEADER}\n${redactText(text, secrets)}`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const inSet = (v: unknown, s: ReadonlySet<string>): v is string =>
  typeof v === 'string' && s.has(v);

function extractBalancedJson(
  source: string,
): { kind: 'ok'; jsonText: string } | { kind: 'truncated' | 'invalid' } {
  const fence = /```(?:json)?[ \t]*\r?\n/i.exec(source);
  let target = source;
  if (fence) {
    const rest = source.slice(fence.index + fence[0].length);
    const closeIdx = rest.lastIndexOf('```');
    if (closeIdx < 0) return { kind: 'truncated' };
    target = rest.slice(0, closeIdx);
  }
  let depth = 0;
  let inStr = false;
  let esc = false;
  let start = -1;
  const objs: string[] = [];
  for (let i = 0; i < target.length; i++) {
    const ch = target[i]!;
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') {
      if (depth++ === 0) start = i;
    } else if (ch === '}') {
      if (depth === 0) return { kind: 'invalid' };
      if (--depth === 0 && start >= 0) {
        objs.push(target.slice(start, i + 1));
        start = -1;
      }
    }
  }
  if (depth > 0 || inStr) return { kind: 'truncated' };
  return objs.length === 1 ? { kind: 'ok', jsonText: objs[0]! } : { kind: 'invalid' };
}

function parseFindingItem(
  raw: unknown,
  idx: number,
  round: number,
  secrets: readonly string[],
): T.CollaborationFinding | null {
  if (!isObj(raw) || !inSet(raw.severity, SEVERITIES) || !inSet(raw.side, SIDES)) return null;
  if (typeof raw.path !== 'string') return null;
  const score = raw.confidenceScore;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) return null;
  if (!isStr(raw.title) || !isStr(raw.body) || !isStr(raw.evidence)) return null;
  if (raw.suggestion !== undefined && typeof raw.suggestion !== 'string') return null;
  if (raw.category !== undefined && typeof raw.category !== 'string') return null;

  let lineRange: T.CollaborationLineRange | undefined;
  if (raw.lineRange !== undefined && raw.lineRange !== null) {
    const lr = raw.lineRange;
    if (!isObj(lr) || !Number.isInteger(lr.start) || !Number.isInteger(lr.end)) return null;
    if ((lr.start as number) < 1 || (lr.end as number) < (lr.start as number)) return null;
    lineRange = { start: lr.start as number, end: lr.end as number };
  }
  const path = normalizeFindingPath(raw.path);
  const evidence = redactText(raw.evidence.trim(), secrets);
  const category = raw.category?.trim() || undefined;
  const fingerprint = computeFindingFingerprint({ path, category, evidence });
  const id = isStr(raw.id) ? raw.id.trim() : `r${round}-f${idx + 1}-${fingerprint.slice(0, 8)}`;
  return {
    id,
    severity: raw.severity as T.CollaborationFindingSeverity,
    confidenceScore: score,
    path,
    side: raw.side as T.CollaborationFinding['side'],
    title: redactText(raw.title.trim(), secrets),
    body: redactText(raw.body.trim(), secrets),
    evidence,
    fingerprint,
    disposition: 'open',
    firstSeenRound: round,
    lastSeenRound: round,
    ...(category ? { category } : {}),
    ...(lineRange ? { lineRange } : {}),
    ...(raw.suggestion !== undefined
      ? { suggestion: redactText(raw.suggestion.trim(), secrets) }
      : {}),
  };
}

function parseChecks(
  raw: unknown,
  secrets: readonly string[],
): T.CollaborationCheckResult[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: T.CollaborationCheckResult[] = [];
  for (const c of raw) {
    if (!isObj(c) || !isStr(c.name) || !inSet(c.status, CHECK_STATUSES)) return null;
    if (
      c.exitCode !== undefined &&
      (typeof c.exitCode !== 'number' || !Number.isInteger(c.exitCode))
    )
      return null;
    if (c.summary !== undefined && typeof c.summary !== 'string') return null;
    const item: T.CollaborationCheckResult = {
      name: c.name.trim(),
      status: c.status as T.CollaborationCheckResult['status'],
    };
    out.push({
      ...item,
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
      ...(c.summary !== undefined ? { summary: redactText(c.summary.trim(), secrets) } : {}),
    });
  }
  return out;
}

function parseGaps(raw: unknown, secrets: readonly string[]): T.CollaborationCoverageGap[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: T.CollaborationCoverageGap[] = [];
  for (const g of raw) {
    if (!isObj(g) || !inSet(g.kind, GAP_KINDS) || typeof g.path !== 'string' || !isStr(g.reason))
      return null;
    out.push({
      kind: g.kind as T.CollaborationCoverageGapKind,
      path: normalizeFindingPath(g.path),
      reason: redactText(g.reason.trim(), secrets),
    });
  }
  return out;
}

/** 严格解析审查方原始输出为脱敏结构化报告（严格 JSON → 平衡花括号提取 → 严格 Schema 校验）。 */
export function parseReviewReport(
  rawText: string,
  options: ParseReviewReportOptions = {},
): ParseReviewReportResult {
  const secrets = options.knownSecrets ?? [];
  const redacted = redactText(rawText, secrets);
  const maxLen = options.maxRawExcerptChars ?? 4_000;
  const rawRedacted =
    redacted.length <= maxLen ? redacted : `${redacted.slice(0, Math.max(0, maxLen - 1))}…`;
  const fail = (
    reason: 'report_invalid' | 'truncated',
    detail: string,
  ): ParseReviewReportResult => ({
    ok: false,
    reason,
    rawRedacted,
    detail,
  });
  if (options.outputTruncated || !rawText.trim())
    return fail('truncated', 'Empty or truncated output');

  let parsed: unknown;
  const trimmed = rawText.trim();
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const ext = extractBalancedJson(trimmed);
    if (ext.kind !== 'ok')
      return fail(
        ext.kind === 'truncated' ? 'truncated' : 'report_invalid',
        `Extract failed: ${ext.kind}`,
      );
    try {
      parsed = JSON.parse(ext.jsonText);
    } catch {
      return fail('report_invalid', 'Extracted JSON syntax error');
    }
  }
  if (!isObj(parsed) || !inSet(parsed.verdict, VERDICTS))
    return fail('report_invalid', 'Invalid verdict');
  if (parsed.coverage !== 'complete' && parsed.coverage !== 'partial')
    return fail('report_invalid', 'Invalid coverage');
  if (!isStr(parsed.summary) || !Array.isArray(parsed.findings))
    return fail('report_invalid', 'Invalid summary/findings');

  const round = options.round ?? 1;
  const findings: T.CollaborationFinding[] = [];
  for (let i = 0; i < parsed.findings.length; i++) {
    const item = parseFindingItem(parsed.findings[i], i, round, secrets);
    if (!item) return fail('report_invalid', `Invalid finding[${i}]`);
    findings.push(item);
  }
  const checks = parseChecks(parsed.checks, secrets);
  const reportGaps = parseGaps(parsed.coverageGaps, secrets);
  if (!checks || !reportGaps) return fail('report_invalid', 'Invalid checks/coverageGaps');

  const mergedGaps: T.CollaborationCoverageGap[] = [];
  const seen = new Set<string>();
  for (const g of [...(options.defaultCoverageGaps ?? []), ...reportGaps]) {
    const k = `${g.kind}|${g.path}|${g.reason}`;
    if (!seen.has(k)) {
      seen.add(k);
      mergedGaps.push(g);
    }
  }
  const coverage = parsed.coverage === 'partial' || mergedGaps.length > 0 ? 'partial' : 'complete';
  const verdict = parsed.verdict as T.CollaborationReviewVerdict;
  const summary = redactText(parsed.summary.trim(), secrets);
  return {
    ok: true,
    report: { verdict, coverage, coverageGaps: mergedGaps, summary, findings, checks },
  };
}

/** 应用主 Agent 处置声明（仅允许 `fixed_claimed | rejected | deferred`），越权抛 `COLLABORATION_INVALID_STATE`。 */
export function applyMainAgentFindingUpdates(
  findings: readonly T.CollaborationFinding[],
  updates: readonly T.MainAgentFindingUpdate[],
): T.CollaborationFinding[] {
  for (const u of updates) {
    if (!MAIN_ALLOWED.has(u.disposition)) {
      throw new CollaborationError(
        'COLLABORATION_INVALID_STATE',
        `Forbidden disposition "${String(u.disposition)}"`,
      );
    }
  }
  if (updates.length === 0) return [...findings];
  return findings.map((f) => {
    if (f.disposition === 'dismissed_by_user' || f.disposition === 'verified') return f;
    const hit = updates.find(
      (u) =>
        (u.findingId && u.findingId === f.id) || (u.fingerprint && u.fingerprint === f.fingerprint),
    );
    return hit ? { ...f, disposition: hit.disposition } : f;
  });
}

/** 应用用户在 Diff 行内卡片或审查摘要面板上提交的采纳/驳回/重开操作。 */
export function applyUserFindingDispositions(
  findings: readonly T.CollaborationFinding[],
  updates: readonly T.UserFindingDispositionUpdate[],
  secrets: readonly string[] = [],
): T.CollaborationFinding[] {
  if (updates.length === 0) return [...findings];
  const byId = new Map(updates.map((u) => [u.findingId, u]));
  return findings.map((f) => {
    const u = byId.get(f.id);
    if (!u) return f;
    const userNote = u.userNote !== undefined ? redactText(u.userNote.trim(), secrets) : f.userNote;
    const disposition: T.CollaborationFindingDisposition =
      u.action === 'dismiss' ? 'dismissed_by_user' : u.action === 'adopt' ? 'accepted' : 'open';
    return { ...f, disposition, disputed: false, ...(userNote ? { userNote } : {}) };
  });
}

/** 按跨轮指纹 `(normalizedPath, category, evidenceFingerprint)` 对账上轮与本轮独立审查问题。 */
export function reconcileFindingsAcrossRounds(
  previousFindings: readonly T.CollaborationFinding[],
  incomingFindings: readonly T.CollaborationFinding[],
  round: number,
): ReconcileFindingsResult {
  const incByFp = new Map<string, T.CollaborationFinding>();
  for (const item of incomingFindings) {
    if (!incByFp.has(item.fingerprint)) incByFp.set(item.fingerprint, item);
  }
  const merged: T.CollaborationFinding[] = [];
  const handled = new Set<string>();
  const newlyVerifiedIds: string[] = [];
  const reopenedIds: string[] = [];
  const disputedBlockingIds: string[] = [];

  for (const prev of previousFindings) {
    handled.add(prev.fingerprint);
    const inc = incByFp.get(prev.fingerprint);
    if (!inc) {
      if (prev.disposition === 'fixed_claimed' || prev.disposition === 'open') {
        newlyVerifiedIds.push(prev.id);
        merged.push({ ...prev, disposition: 'verified', disputed: false, lastSeenRound: round });
      } else merged.push(prev);
      continue;
    }
    if (prev.disposition === 'dismissed_by_user') {
      const lineRange = inc.lineRange ?? prev.lineRange;
      merged.push({ ...prev, lineRange, lastSeenRound: round, disputed: false });
      continue;
    }
    const base: T.CollaborationFinding = {
      ...prev,
      severity: inc.severity,
      confidenceScore: inc.confidenceScore,
      lineRange: inc.lineRange ?? prev.lineRange,
      title: inc.title,
      body: inc.body,
      evidence: inc.evidence,
      ...(inc.suggestion !== undefined ? { suggestion: inc.suggestion } : {}),
      lastSeenRound: round,
    };
    if (prev.disposition === 'rejected' || prev.disposition === 'deferred') {
      const blocking = isBlockingSeverity(inc.severity) || isBlockingSeverity(prev.severity);
      if (blocking) disputedBlockingIds.push(prev.id);
      merged.push({ ...base, disputed: blocking });
    } else {
      if (prev.disposition === 'fixed_claimed' || prev.disposition === 'verified') {
        reopenedIds.push(prev.id);
      }
      merged.push({ ...base, disposition: 'open', disputed: false });
    }
  }
  for (const inc of incomingFindings) {
    if (handled.has(inc.fingerprint)) continue;
    handled.add(inc.fingerprint);
    merged.push({ ...inc, firstSeenRound: round, lastSeenRound: round });
  }
  const hasBlockingDisagreement = disputedBlockingIds.length > 0;
  return {
    mergedFindings: merged,
    newlyVerifiedIds,
    reopenedIds,
    disputedBlockingIds,
    hasBlockingDisagreement,
  };
}

/** 构造单轮审查摘要记录（支持成功与失败两种形态）。 */
export function buildRoundRecord(
  round: number,
  attempt: number,
  snapshotTree: string | undefined,
  startedAt: number,
  finishedAt: number,
  detail:
    | { ok: true; reportFile: string; report: T.CollaborationReviewReport; durationMs?: number }
    | {
        ok: false;
        status: 'report_invalid' | 'review_failed';
        reason: T.CollaborationRoundFailureReason;
        openBlockingCount: number;
        rawRedactedExcerpt?: string;
      },
): T.CollaborationRoundRecord {
  const base = { round, attempt, startedAt, finishedAt, ...(snapshotTree ? { snapshotTree } : {}) };
  const elapsed = Math.max(0, finishedAt - startedAt);
  return detail.ok
    ? {
        ...base,
        status: 'completed',
        reportFile: detail.reportFile,
        verdict: detail.report.verdict,
        coverage: detail.report.coverage,
        findingCount: detail.report.findings.length,
        openBlockingCount: countOpenBlockingFindings(detail.report.findings),
        durationMs: detail.durationMs ?? elapsed,
      }
    : {
        ...base,
        status: detail.status,
        findingCount: 0,
        openBlockingCount: detail.openBlockingCount,
        failureReason: detail.reason,
        durationMs: elapsed,
        ...(detail.rawRedactedExcerpt ? { rawRedactedExcerpt: detail.rawRedactedExcerpt } : {}),
      };
}

/** 根据有效结构化报告计算单轮结算后的状态机补丁（含早退通过、分歧裁决与终审封顶）。 */
export function computeCompletedRoundPatch(
  run: T.CollaborationRun,
  report: T.CollaborationReviewReport,
  record: T.CollaborationRoundRecord,
  authoritativeChecks?: readonly T.CollaborationCheckResult[],
) {
  const recon =
    run.validRoundsCompleted === 0
      ? { mergedFindings: report.findings, hasBlockingDisagreement: false }
      : reconcileFindingsAcrossRounds(run.findings, report.findings, record.round);
  const blockers = countOpenBlockingFindings(recon.mergedFindings);
  const validRounds = run.validRoundsCompleted + 1;
  const effectiveChecks = authoritativeChecks?.length ? authoritativeChecks : report.checks;
  const ok =
    report.verdict === 'approved' &&
    blockers === 0 &&
    report.coverage === 'complete' &&
    areCollaborationChecksPassing(effectiveChecks, run.requireChecksPassed) &&
    !recon.hasBlockingDisagreement;
  const status: T.CollaborationRunStatus = ok
    ? 'approved'
    : recon.hasBlockingDisagreement
      ? 'awaiting_user_decision'
      : validRounds >= run.maxRounds
        ? 'completed_with_findings'
        : 'awaiting_fix_confirmation';
  const terminal = isTerminalCollaborationStatus(status);
  const roundRecord: T.CollaborationRoundRecord = { ...record, openBlockingCount: blockers };
  const pendingAction: T.CollaborationPendingAction | undefined =
    status === 'awaiting_user_decision'
      ? 'resolve_disputed_findings'
      : status === 'awaiting_fix_confirmation'
        ? 'confirm_fix'
        : undefined;
  const patch: Partial<T.CollaborationRun> = {
    status,
    phase: terminal ? 'cleanup' : 'review',
    validRoundsCompleted: validRounds,
    findings: recon.mergedFindings,
    rounds: [...run.rounds, roundRecord],
    pendingAction,
    pendingReason: recon.hasBlockingDisagreement ? 'blocking_finding_disputed' : undefined,
    ...(terminal ? { completedAt: record.finishedAt } : {}),
  };
  return { terminal, roundRecord, patch };
}

/** 汇总固定同一快照的 N 份独立审查报告，按指纹区分共识问题（≥2 份认同）与分歧问题。 */
export function aggregateMultiReviewReports(
  snapshotTree: string | undefined,
  reviewerCount: number,
  reports: ReadonlyArray<{ readonly index: number; readonly report: T.CollaborationReviewReport }>,
  failedCount: number,
) {
  const byFp = new Map<string, { finding: T.CollaborationFinding; agreedBy: number[] }>();
  for (const { index, report } of reports) {
    for (const f of report.findings) {
      const hit = byFp.get(f.fingerprint);
      if (hit) {
        if (!hit.agreedBy.includes(index)) hit.agreedBy.push(index);
      } else byFp.set(f.fingerprint, { finding: f, agreedBy: [index] });
    }
  }
  const minAgree = Math.min(2, Math.max(1, reports.length));
  const consensusFindings: T.CollaborationFinding[] = [];
  const divergentFindings: Array<{ finding: T.CollaborationFinding; agreedBy: number[] }> = [];
  const allFindings: T.CollaborationFinding[] = [];
  for (const entry of byFp.values()) {
    allFindings.push(entry.finding);
    if (entry.agreedBy.length >= minAgree) consensusFindings.push(entry.finding);
    else divergentFindings.push(entry);
  }
  const summary: T.CollaborationMultiReviewSummary = {
    ...(snapshotTree ? { snapshotTree } : {}),
    reviewerCount,
    completedCount: reports.length,
    failedCount,
    verdicts: reports.map((r) => r.report.verdict),
    consensusFindings,
    divergentFindings,
  };
  return { summary, allFindings };
}

/** 计算固定快照独立多次检查结案时的运行记录补丁。 */
export function computeMultiReviewSettlementPatch(
  run: T.CollaborationRun,
  count: number,
  reports: ReadonlyArray<{ readonly index: number; readonly report: T.CollaborationReviewReport }>,
  records: readonly T.CollaborationRoundRecord[],
  failedCount: number,
  now: number,
): Partial<T.CollaborationRun> {
  const { summary, allFindings } = aggregateMultiReviewReports(
    run.latestSnapshotTree,
    count,
    reports,
    failedCount,
  );
  const allOk =
    failedCount === 0 &&
    reports.length === count &&
    countOpenBlockingFindings(allFindings) === 0 &&
    reports.every(
      ({ report: r }) =>
        r.verdict === 'approved' &&
        r.coverage === 'complete' &&
        areCollaborationChecksPassing(r.checks, run.requireChecksPassed),
    );
  return {
    status: reports.length === 0 ? 'review_failed' : allOk ? 'approved' : 'completed_with_findings',
    phase: 'cleanup',
    validRoundsCompleted: reports.length,
    currentRound: count,
    findings: allFindings,
    rounds: records,
    multiReviewSummary: summary,
    completedAt: now,
  };
}
