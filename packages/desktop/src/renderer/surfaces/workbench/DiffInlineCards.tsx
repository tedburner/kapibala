import { useState } from 'react';
import type { DiffLineAnnotation } from '../../stores/index.js';
import { Badge, type BadgeTone, Button, IconButton } from '../../ui/index.js';
import type { DiffViewMode } from './DiffTab.js';

/** AI 审查问题严重度级别。 */
export type DiffReviewFindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

/** AI 审查问题处置状态（对齐 027 §4.1/§4.2 状态流转）。 */
export type DiffReviewFindingDisposition =
  | 'open'
  | 'accepted'
  | 'fixed_claimed'
  | 'verified'
  | 'rejected'
  | 'deferred'
  | 'dismissed_by_user';

/** Diff 视口行内展示的 AI 审查问题卡数据契约。 */
export interface DiffReviewFindingItem {
  readonly id: string;
  readonly round: number;
  readonly reviewerLabel: string;
  readonly severity: DiffReviewFindingSeverity;
  readonly title: string;
  readonly body: string;
  readonly evidence?: string;
  readonly suggestion?: string;
  readonly userNote?: string;
  readonly path: string;
  readonly side: 'old' | 'new';
  readonly startLine: number;
  readonly endLine: number;
  readonly disposition: DiffReviewFindingDisposition;
}

/** 行级人工批注草稿锚点（含多行 Shift 延伸起止行与源码片段）。 */
export interface DiffDraftAnchor {
  readonly filePath: string;
  readonly viewMode: DiffViewMode;
  readonly rowId: string;
  readonly side: 'old' | 'new';
  readonly lineNumber: number;
  readonly firstLine?: number;
  readonly codeSnippet: string;
}

function severityMeta(
  severity: DiffReviewFindingSeverity,
  isEn: boolean,
): { readonly label: string; readonly tone: BadgeTone } {
  switch (severity) {
    case 'critical':
      return { label: isEn ? 'Critical' : '阻塞', tone: 'danger' };
    case 'high':
      return { label: isEn ? 'High' : '高优', tone: 'danger' };
    case 'medium':
      return { label: isEn ? 'Medium' : '中优', tone: 'warning' };
    case 'low':
      return { label: isEn ? 'Low' : '低优', tone: 'info' };
    case 'info':
      return { label: isEn ? 'Info' : '建议', tone: 'neutral' };
  }
}

function dispositionLabel(disposition: DiffReviewFindingDisposition, isEn: boolean): string | null {
  switch (disposition) {
    case 'accepted':
      return isEn ? 'Accepted' : '已采纳';
    case 'dismissed_by_user':
      return isEn ? 'Dismissed' : '已驳回';
    case 'fixed_claimed':
      return isEn ? 'Claimed Fixed' : '待复核';
    case 'verified':
      return isEn ? 'Verified' : '已复核';
    case 'rejected':
      return isEn ? 'Rejected' : '已拒绝';
    case 'deferred':
      return isEn ? 'Deferred' : '已暂缓';
    default:
      return null;
  }
}

function formatFindingLineRange(finding: DiffReviewFindingItem, isEn: boolean): string {
  if (finding.startLine <= 0 && finding.endLine <= 0) {
    return isEn ? 'File-level' : '文件级';
  }
  const start = Math.max(1, finding.startLine);
  const end = Math.max(start, finding.endLine);
  return start === end ? `L${start}` : `L${start}–L${end}`;
}

/**
 * 行级人工批注输入卡（从 `DiffPatchViewport.tsx` 拆出，严守单文件 ≤450 行红线）。
 * `Ctrl/Cmd+Enter` 提交，`Escape` 无损取消。
 */
export function DiffAnnotationComposerCard(props: {
  readonly anchor: DiffDraftAnchor;
  readonly draftText: string;
  readonly isEn: boolean;
  readonly onChangeText: (next: string) => void;
  readonly onCancel: () => void;
  readonly onCommit: () => void;
}) {
  const { anchor, draftText, isEn, onChangeText, onCancel, onCommit } = props;
  return (
    <div className="kpbl-diff-inline-card">
      <div className="kpbl-diff-inline-meta">
        {anchor.firstLine !== undefined ? `L${anchor.firstLine} – ` : null}
        {isEn ? `Comment on L${anchor.lineNumber}` : `批注第 ${anchor.lineNumber} 行`}
      </div>
      <textarea
        rows={2}
        aria-label={isEn ? 'Line annotation' : '行级批注内容'}
        placeholder={isEn ? 'Write review feedback for the agent...' : '写下给 Agent 的修改意见…'}
        className="kpbl-diff-inline-textarea"
        value={draftText}
        onChange={(e) => onChangeText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            onCancel();
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            onCommit();
          }
        }}
      />
      <div className="kpbl-diff-inline-actions">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          {isEn ? 'Cancel' : '取消'}
        </Button>
        <Button size="xs" variant="solid" disabled={!draftText.trim()} onClick={onCommit}>
          {isEn ? 'Add Note' : '添加批注'}
        </Button>
      </div>
    </div>
  );
}

/**
 * 行级人工批注展示卡：支持原地编辑保存与单条删除。
 */
export function DiffAnnotationCard(props: {
  readonly annotation: DiffLineAnnotation;
  readonly sessionKey?: string;
  readonly isEn: boolean;
  readonly editing?: { readonly id: string; readonly text: string };
  readonly onStartEdit: (id: string, text: string) => void;
  readonly onChangeEditText: (id: string, text: string) => void;
  readonly onSaveEdit: (id: string, text: string) => void;
  readonly onCancelEdit: () => void;
  readonly onDelete: (id: string) => void;
}) {
  const {
    annotation,
    sessionKey,
    isEn,
    editing,
    onStartEdit,
    onChangeEditText,
    onSaveEdit,
    onCancelEdit,
    onDelete,
  } = props;
  const isEditing = editing?.id === annotation.id && Boolean(sessionKey);
  return (
    <div className="kpbl-diff-annotation-card">
      <div className="min-w-0 flex-1">
        <div className="kpbl-diff-inline-meta">
          {annotation.startLine === annotation.endLine
            ? `L${annotation.startLine}`
            : `L${annotation.startLine}–L${annotation.endLine}`}
        </div>
        <div className="kpbl-diff-annotation-body">
          {isEditing && editing ? (
            <div className="flex flex-col gap-1.5">
              <textarea
                aria-label={isEn ? 'Edit note' : '编辑批注'}
                className="kpbl-diff-inline-textarea"
                value={editing.text}
                onChange={(e) => onChangeEditText(annotation.id, e.target.value)}
              />
              <div className="kpbl-diff-inline-actions">
                <Button size="xs" variant="ghost" onClick={onCancelEdit}>
                  {isEn ? 'Cancel' : '取消'}
                </Button>
                <Button
                  size="xs"
                  variant="solid"
                  disabled={!editing.text.trim()}
                  onClick={() => onSaveEdit(annotation.id, editing.text)}
                >
                  {isEn ? 'Save' : '保存'}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <span>{annotation.comment}</span>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => onStartEdit(annotation.id, annotation.comment)}
              >
                {isEn ? 'Edit' : '编辑'}
              </Button>
            </>
          )}
        </div>
      </div>
      {sessionKey ? (
        <IconButton
          size="xs"
          icon="trash"
          aria-label={isEn ? 'Delete annotation' : '删除批注'}
          onClick={() => onDelete(annotation.id)}
        />
      ) : null}
    </div>
  );
}

/**
 * Diff 视口行内 AI 审查问题卡（`review_finding_card`）：
 * 展示严重度徽标、审查者与轮次、证据及修复建议，并提供「采纳回传」「转为批注」「驳回」快捷处置操作。
 */
export function DiffReviewFindingCard(props: {
  readonly finding: DiffReviewFindingItem;
  readonly isEn: boolean;
  readonly busy?: boolean;
  readonly onDispositionFinding?: (
    findingId: string,
    disposition: DiffReviewFindingDisposition,
    userNote?: string,
  ) => void;
  readonly onPromoteFindingToAnnotation?: (finding: DiffReviewFindingItem) => void;
}) {
  const { finding, isEn, busy, onDispositionFinding, onPromoteFindingToAnnotation } = props;
  const sev = severityMeta(finding.severity, isEn);
  const dispText = dispositionLabel(finding.disposition, isEn);
  const isAccepted = finding.disposition === 'accepted';
  const isDismissed = finding.disposition === 'dismissed_by_user';
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState(finding.userNote ?? '');

  return (
    <article
      className="kpbl-review-finding-card"
      data-severity={finding.severity}
      data-disposition={finding.disposition}
      aria-label={finding.title}
    >
      <div className="kpbl-review-finding-head">
        <div className="kpbl-review-finding-badges">
          <Badge tone={sev.tone}>{sev.label}</Badge>
          <Badge tone="neutral">{`${finding.reviewerLabel} · R${finding.round}`}</Badge>
          <span className="kpbl-diff-inline-meta">{formatFindingLineRange(finding, isEn)}</span>
          {dispText ? (
            <Badge tone={isAccepted ? 'success' : isDismissed ? 'neutral' : 'info'}>
              {dispText}
            </Badge>
          ) : null}
        </div>
        <div className="kpbl-review-finding-actions">
          {onDispositionFinding ? (
            <Button
              size="xs"
              variant={isAccepted ? 'solid' : 'outline'}
              aria-pressed={isAccepted}
              disabled={busy}
              onClick={() => onDispositionFinding(finding.id, isAccepted ? 'open' : 'accepted')}
            >
              {isEn ? 'Accept' : '采纳回传'}
            </Button>
          ) : null}
          {onDispositionFinding ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setNoteDraft(finding.userNote ?? '');
                setEditingNote((v) => !v);
              }}
            >
              {isEn ? 'Note' : '补充说明'}
            </Button>
          ) : null}
          {onPromoteFindingToAnnotation ? (
            <Button size="xs" variant="ghost" onClick={() => onPromoteFindingToAnnotation(finding)}>
              {isEn ? 'To Note' : '转为批注'}
            </Button>
          ) : null}
          {onDispositionFinding ? (
            <Button
              size="xs"
              variant="ghost"
              aria-pressed={isDismissed}
              disabled={busy}
              onClick={() =>
                onDispositionFinding(finding.id, isDismissed ? 'open' : 'dismissed_by_user')
              }
            >
              {isEn ? 'Dismiss' : '驳回'}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="kpbl-review-finding-title">{finding.title}</div>
      <div className="kpbl-review-finding-body">{finding.body}</div>

      {finding.evidence ? (
        <pre className="kpbl-review-finding-evidence">{finding.evidence}</pre>
      ) : null}

      {finding.suggestion ? (
        <div className="kpbl-review-finding-suggestion">
          <span className="font-medium">{isEn ? 'Suggestion: ' : '修复建议：'}</span>
          <span>{finding.suggestion}</span>
        </div>
      ) : null}
      {finding.userNote && !editingNote ? (
        <div className="kpbl-review-finding-suggestion">
          <span className="font-medium">{isEn ? 'Note: ' : '补充说明：'}</span>
          <span>{finding.userNote}</span>
        </div>
      ) : null}
      {editingNote && onDispositionFinding ? (
        <div className="kpbl-diff-note-edit-row">
          <input
            type="text"
            className="kpbl-diff-note-input"
            value={noteDraft}
            maxLength={400}
            placeholder={isEn ? 'Add note for fix prompt...' : '补充给修复代理的说明...'}
            onChange={(e) => setNoteDraft(e.target.value)}
          />
          <Button
            size="xs"
            variant="solid"
            disabled={busy}
            onClick={() => {
              onDispositionFinding(finding.id, isDismissed ? 'open' : 'accepted', noteDraft.trim());
              setEditingNote(false);
            }}
          >
            {isEn ? 'Save' : '保存'}
          </Button>
        </div>
      ) : null}
    </article>
  );
}

/**
 * 将 AI 审查问题格式化为写入人工批注 Store 的标准意见正文，保留审查者轮次、标题与建议。
 */
export function buildPromotedFindingComment(finding: DiffReviewFindingItem, isEn: boolean): string {
  return [
    `[${finding.reviewerLabel} R${finding.round}] ${finding.title}`,
    finding.body,
    finding.suggestion ? `${isEn ? 'Suggestion: ' : '建议：'}${finding.suggestion}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * 未命中补丁可见 hunk 的文件级 AI 审查问题顶部紧凑摘要区。
 */
export function DiffUnmatchedFindingsSummary(props: {
  readonly findings: readonly DiffReviewFindingItem[];
  readonly isEn: boolean;
  readonly busy?: boolean;
  readonly onDispositionFinding?: (
    findingId: string,
    disposition: DiffReviewFindingDisposition,
    userNote?: string,
  ) => void;
  readonly onPromoteFindingToAnnotation?: (finding: DiffReviewFindingItem) => void;
}) {
  const { findings, isEn, busy, onDispositionFinding, onPromoteFindingToAnnotation } = props;
  if (findings.length === 0) return null;
  return (
    <section
      className="kpbl-review-unmatched-summary"
      aria-label={
        isEn
          ? `File-level review findings (${findings.length})`
          : `文件级与补丁外审查问题（${findings.length}）`
      }
    >
      <div className="kpbl-review-unmatched-head">
        <Badge tone="warning">
          {isEn
            ? `File-level findings: ${findings.length}`
            : `文件级 / 补丁外问题 · ${findings.length}`}
        </Badge>
      </div>
      <div className="kpbl-review-unmatched-list">
        {findings.map((finding) => (
          <DiffReviewFindingCard
            key={finding.id}
            finding={finding}
            isEn={isEn}
            busy={busy}
            onDispositionFinding={onDispositionFinding}
            onPromoteFindingToAnnotation={onPromoteFindingToAnnotation}
          />
        ))}
      </div>
    </section>
  );
}
