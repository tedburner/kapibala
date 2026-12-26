import { useState } from 'react';
import { useI18n } from '../../i18n.js';
import { Badge, type BadgeTone, Button, Icon, Segmented } from '../../ui/index.js';
import type {
  DiffReviewFindingDisposition,
  DiffReviewFindingItem,
  DiffReviewFindingSeverity,
} from '../workbench/DiffInlineCards.js';

/** 协作审查任务状态枚举（与 Host 状态机对齐，027 §4.1/§4.3）。 */
export type CollaborationCardStatus =
  | 'pending'
  | 'reviewing'
  | 'awaiting_confirmation'
  | 'fixing'
  | 'approved'
  | 'completed'
  | 'completed_with_findings'
  | 'report_invalid'
  | 'review_failed'
  | 'cancelled'
  | 'sandbox_violation';

/** 单轮审查裁决结果。 */
export type CollaborationCardVerdict =
  | 'approved'
  | 'changes_requested'
  | 'blocked'
  | 'inconclusive';

/** 审查卡片中单轮审查记录视图数据。 */
export interface CollaborationCardRound {
  readonly round: number;
  readonly status: string;
  readonly verdict?: CollaborationCardVerdict;
  readonly coverage?: 'complete' | 'partial';
  readonly coverageGaps?: readonly string[];
  readonly summary?: string;
  readonly checkpointOrdinal?: number;
  readonly findings: readonly DiffReviewFindingItem[];
  readonly rawOutputSnippet?: string;
}

/** 挂载在原会话时间线上的非侵入式内联协作审查任务视图数据。 */
export interface CollaborationCardRun {
  readonly runId: string;
  readonly version: number;
  readonly status: CollaborationCardStatus;
  readonly reviewerLabel: string;
  readonly executorLabel?: string;
  readonly currentRound: number;
  readonly maxRounds: number;
  readonly treeStale?: boolean;
  readonly errorMessage?: string;
  readonly anchorTurnId?: string;
  readonly rounds: readonly CollaborationCardRound[];
}

/** `CollaborationReviewCard` 入参契约（027 §4.2 / §4.3）。 */
export interface CollaborationReviewCardProps {
  readonly run: CollaborationCardRun;
  readonly busy?: boolean;
  readonly defaultExpanded?: boolean;
  readonly onJumpToDiffFinding?: (
    finding: DiffReviewFindingItem,
    checkpointOrdinal?: number,
  ) => void;
  readonly onDispositionFinding?: (
    runId: string,
    findingId: string,
    disposition: DiffReviewFindingDisposition,
  ) => void;
  readonly onSendFix?: (runId: string, mode: 'send_fix' | 'send_fix_on_latest_tree') => void;
  readonly onReReviewLatest?: (runId: string) => void;
  readonly onRetryInvalidRound?: (runId: string) => void;
  readonly onCancelRun?: (runId: string) => void;
}

const STATUS_META: Readonly<
  Record<
    CollaborationCardStatus,
    { readonly zh: string; readonly en: string; readonly tone: BadgeTone }
  >
> = {
  pending: { zh: '待启动', en: 'Queued', tone: 'neutral' },
  reviewing: { zh: '审查中', en: 'Reviewing', tone: 'pulse' },
  fixing: { zh: '修复中', en: 'Fixing', tone: 'pulse' },
  awaiting_confirmation: { zh: '待确认回传', en: 'Action Required', tone: 'warning' },
  approved: { zh: '审查通过', en: 'Approved', tone: 'success' },
  completed: { zh: '审查通过', en: 'Approved', tone: 'success' },
  completed_with_findings: { zh: '仍有未决问题', en: 'Open Findings', tone: 'warning' },
  report_invalid: { zh: '报告解析失败', en: 'Invalid Report', tone: 'danger' },
  sandbox_violation: { zh: '沙箱隔离熔断', en: 'Sandbox Blocked', tone: 'danger' },
  review_failed: { zh: '审查异常', en: 'Review Failed', tone: 'danger' },
  cancelled: { zh: '已终止', en: 'Cancelled', tone: 'neutral' },
};

const VERDICT_META: Readonly<
  Record<
    CollaborationCardVerdict,
    { readonly zh: string; readonly en: string; readonly tone: BadgeTone }
  >
> = {
  approved: { zh: '通过', en: 'Approved', tone: 'success' },
  changes_requested: { zh: '需修改', en: 'Changes Requested', tone: 'warning' },
  blocked: { zh: '阻塞', en: 'Blocked', tone: 'danger' },
  inconclusive: { zh: '未定论', en: 'Inconclusive', tone: 'neutral' },
};

function statusBadge(status: CollaborationCardStatus, isEn: boolean) {
  const m = STATUS_META[status];
  return { label: isEn ? m.en : m.zh, tone: m.tone };
}

function verdictBadge(verdict: CollaborationCardVerdict | undefined, isEn: boolean) {
  if (!verdict) return null;
  const m = VERDICT_META[verdict];
  return { label: isEn ? m.en : m.zh, tone: m.tone };
}

function severityTone(severity: DiffReviewFindingSeverity): BadgeTone {
  if (severity === 'critical' || severity === 'high') return 'danger';
  if (severity === 'medium') return 'warning';
  if (severity === 'low') return 'info';
  return 'neutral';
}

function formatLocationBadge(finding: DiffReviewFindingItem): string {
  if (finding.startLine <= 0) return finding.path;
  const end = finding.endLine > finding.startLine ? `-L${finding.endLine}` : '';
  return `${finding.path}:L${finding.startLine}${end}`;
}

/**
 * 原会话时间线非侵入式内联审查轮次卡片（`CollaborationReviewCard`）：
 * 展示轮次进度、verdict、coverageGaps、问题列表（点击 `path:L10-L25` 跳转右侧 Diff 对应行）、
 * 人工采纳/驳回、发送修复与快照过期双出口，以及 `report_invalid` 重试/终止。
 */
export function CollaborationReviewCard({
  run,
  busy = false,
  defaultExpanded = true,
  onJumpToDiffFinding,
  onDispositionFinding,
  onSendFix,
  onReReviewLatest,
  onRetryInvalidRound,
  onCancelRun,
}: CollaborationReviewCardProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [selectedRoundNum, setSelectedRoundNum] = useState<number | undefined>(undefined);
  const [showRawOutput, setShowRawOutput] = useState(false);

  const latestRound = run.rounds.at(-1);
  const activeRound =
    (selectedRoundNum !== undefined
      ? run.rounds.find((r) => r.round === selectedRoundNum)
      : undefined) ?? latestRound;

  const st = statusBadge(run.status, isEn);
  const vd = verdictBadge(activeRound?.verdict, isEn);
  const executorName = run.executorLabel || 'agy';
  const findings = activeRound?.findings ?? [];
  const activeFindingCount = findings.filter(
    (f) => f.disposition !== 'dismissed_by_user' && f.disposition !== 'verified',
  ).length;
  const isInvalidOrFailed =
    run.status === 'report_invalid' ||
    run.status === 'review_failed' ||
    run.status === 'sandbox_violation';
  const canSendFix =
    run.status === 'awaiting_confirmation' && !run.treeStale && activeFindingCount > 0;
  const isActive =
    run.status === 'pending' ||
    run.status === 'reviewing' ||
    run.status === 'fixing' ||
    run.status === 'awaiting_confirmation' ||
    run.status === 'report_invalid';

  return (
    <section
      className="kpbl-collab-review-card"
      data-status={run.status}
      aria-label={
        isEn ? `Code review by ${run.reviewerLabel}` : `${run.reviewerLabel} 代码审查卡片`
      }
    >
      <header className="kpbl-collab-review-head">
        <button
          type="button"
          className="kpbl-collab-review-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <Icon name={expanded ? 'caret-down' : 'caret-right'} size={13} />
          <Icon name="shield-check" size={14} />
          <span className="font-medium">
            {isEn
              ? `${run.reviewerLabel} Review · Round ${run.currentRound}/${run.maxRounds}`
              : `${run.reviewerLabel} 审查 · 第 ${run.currentRound}/${run.maxRounds} 轮`}
          </span>
        </button>

        <div className="kpbl-collab-review-badges">
          <Badge tone={st.tone}>{st.label}</Badge>
          {vd ? <Badge tone={vd.tone}>{vd.label}</Badge> : null}
          {activeRound?.coverage === 'partial' ? (
            <Badge tone="warning">{isEn ? 'Partial Coverage' : '部分覆盖'}</Badge>
          ) : null}
          {isActive && onCancelRun ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => onCancelRun(run.runId)}
            >
              {isEn ? 'Stop' : '终止'}
            </Button>
          ) : null}
        </div>
      </header>

      {expanded ? (
        <div className="kpbl-collab-review-body">
          {run.rounds.length > 1 ? (
            <div className="flex items-center justify-between gap-2">
              <Segmented
                aria-label={isEn ? 'Review rounds' : '审查轮次'}
                value={String(activeRound?.round ?? run.currentRound)}
                options={run.rounds.map((r) => ({
                  value: String(r.round),
                  label: isEn ? `Round ${r.round}` : `第 ${r.round} 轮`,
                }))}
                onValueChange={(v) => setSelectedRoundNum(Number(v))}
              />
            </div>
          ) : null}

          {activeRound?.summary ? (
            <p className="kpbl-collab-review-summary">{activeRound.summary}</p>
          ) : null}

          {run.errorMessage ? (
            <div role="alert" data-tone="danger" className="kpbl-wb-banner">
              <span>{run.errorMessage}</span>
            </div>
          ) : null}

          {activeRound?.coverageGaps && activeRound.coverageGaps.length > 0 ? (
            <div data-tone="warning" className="kpbl-wb-banner">
              <span>
                {isEn
                  ? `Coverage gaps (${activeRound.coverageGaps.length}): ${activeRound.coverageGaps.slice(0, 4).join(', ')}`
                  : `未覆盖项（${activeRound.coverageGaps.length}）：${activeRound.coverageGaps.slice(0, 4).join('、')}`}
              </span>
            </div>
          ) : null}

          {findings.length > 0 ? (
            <div className="kpbl-collab-findings-list">
              {findings.map((finding) => {
                const isAccepted = finding.disposition === 'accepted';
                const isDismissed = finding.disposition === 'dismissed_by_user';
                return (
                  <div
                    key={finding.id}
                    className="kpbl-collab-finding-row"
                    data-disposition={finding.disposition}
                  >
                    <div className="kpbl-collab-finding-top">
                      <Badge tone={severityTone(finding.severity)}>{finding.severity}</Badge>
                      <span className="min-w-0 flex-1 font-medium">{finding.title}</span>
                      <button
                        type="button"
                        className="kpbl-collab-location-btn"
                        onClick={() =>
                          onJumpToDiffFinding?.(finding, activeRound?.checkpointOrdinal)
                        }
                      >
                        {formatLocationBadge(finding)}
                      </button>
                    </div>
                    <p className="kpbl-collab-finding-desc">{finding.body}</p>
                    {onDispositionFinding ? (
                      <div className="kpbl-collab-finding-actions">
                        <Button
                          size="xs"
                          variant={isAccepted ? 'solid' : 'outline'}
                          disabled={busy}
                          onClick={() =>
                            onDispositionFinding(
                              run.runId,
                              finding.id,
                              isAccepted ? 'open' : 'accepted',
                            )
                          }
                        >
                          {isEn ? 'Accept' : '采纳'}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            onDispositionFinding(
                              run.runId,
                              finding.id,
                              isDismissed ? 'open' : 'dismissed_by_user',
                            )
                          }
                        >
                          {isEn ? 'Dismiss' : '驳回'}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {run.treeStale && run.status === 'awaiting_confirmation' ? (
            <div data-tone="warning" className="kpbl-collab-stale-box">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Icon name="warning" size={14} />
                <span>
                  {isEn
                    ? 'Workspace files changed after this review snapshot.'
                    : '工作区在审查后有新改动，请选择继续方式：'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {onSendFix ? (
                  <Button
                    size="xs"
                    variant="solid"
                    disabled={busy}
                    onClick={() => onSendFix(run.runId, 'send_fix_on_latest_tree')}
                  >
                    {isEn ? `Send to ${executorName} (latest files)` : '基于最新文件回传'}
                  </Button>
                ) : null}
                {onReReviewLatest ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onReReviewLatest(run.runId)}
                  >
                    {isEn ? 'Re-review latest changes' : '对最新改动重审'}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {isInvalidOrFailed ? (
            <div className="flex flex-col gap-2">
              {activeRound?.rawOutputSnippet ? (
                <div>
                  <Button size="xs" variant="ghost" onClick={() => setShowRawOutput((v) => !v)}>
                    {showRawOutput
                      ? isEn
                        ? 'Hide sanitized output'
                        : '收起脱敏原文'
                      : isEn
                        ? 'View sanitized output'
                        : '查看脱敏原文'}
                  </Button>
                  {showRawOutput ? (
                    <pre className="kpbl-review-finding-evidence mt-1">
                      {activeRound.rawOutputSnippet}
                    </pre>
                  ) : null}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                {run.status === 'report_invalid' && onRetryInvalidRound ? (
                  <Button
                    size="xs"
                    variant="solid"
                    disabled={busy}
                    onClick={() => onRetryInvalidRound(run.runId)}
                  >
                    {isEn ? 'Retry Round' : '重试本轮审查'}
                  </Button>
                ) : null}
                {onCancelRun ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onCancelRun(run.runId)}
                  >
                    {isEn ? 'Terminate Review' : '终止审查'}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {canSendFix && onSendFix ? (
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                size="xs"
                variant="solid"
                disabled={busy}
                onClick={() => onSendFix(run.runId, 'send_fix')}
              >
                {isEn
                  ? `Send to ${executorName} to Fix (${activeFindingCount})`
                  : `发送给 ${executorName} 修复（${activeFindingCount}）`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** 渲染当前会话全部活跃/历史协作审查轮次卡片的紧凑容器。 */
export function CollaborationReviewStack({
  runs,
  busyRunId,
  ...handlers
}: {
  readonly runs: readonly CollaborationCardRun[];
  readonly busyRunId?: string | null;
} & Omit<CollaborationReviewCardProps, 'run' | 'busy' | 'defaultExpanded'>) {
  if (runs.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {runs.map((run) => (
        <CollaborationReviewCard
          key={run.runId}
          run={run}
          busy={busyRunId === run.runId}
          {...handlers}
        />
      ))}
    </div>
  );
}
