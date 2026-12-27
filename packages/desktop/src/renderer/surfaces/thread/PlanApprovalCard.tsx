/**
 * @fileoverview Plan Mode 结构化计划审批卡（支持批准执行、附批注退回改稿与取消）。
 *
 * 设计取舍：独立封装审批表单与 Markdown 正文预览，控制时间线组件单文件 ≤ 450 行。
 */

import { useState } from 'react';

/** 计划审批卡入参。 */
export interface PlanApprovalCardProps {
  readonly title: string;
  readonly summary: string;
  readonly planMarkdown: string;
  readonly busy?: boolean;
  readonly onApprove: (revisedPlan?: string) => void;
  readonly onRevise: (feedback: string) => void;
  readonly onCancel: () => void;
}

/** 展示 `exit_plan_mode` 提交的实施计划，并允许用户批准、附意见退回或直接改稿。 */
export function PlanApprovalCard({
  title,
  summary,
  planMarkdown,
  busy = false,
  onApprove,
  onRevise,
  onCancel,
}: PlanApprovalCardProps) {
  const [editing, setEditing] = useState(false);
  const [draftPlan, setDraftPlan] = useState(planMarkdown);
  const [feedback, setFeedback] = useState('');

  return (
    <section
      className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4 text-sm shadow-sm"
      data-testid="plan-approval-card"
    >
      <header className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
        <div className="min-w-0">
          <div className="text-xs font-medium uppercase tracking-wide text-[var(--accent-primary)]">
            Plan Mode · 待批准实施计划
          </div>
          <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">{title}</h3>
        </div>
        <button
          type="button"
          className="rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          disabled={busy}
          onClick={() => setEditing((v) => !v)}
        >
          {editing ? '预览计划' : '编辑正文'}
        </button>
      </header>

      {summary ? (
        <p className="mt-2.5 text-xs leading-relaxed text-[var(--text-secondary)]">{summary}</p>
      ) : null}

      <div className="mt-3">
        {editing ? (
          <textarea
            aria-label="编辑计划正文"
            className="h-48 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-canvas)] p-2.5 font-mono text-xs text-[var(--text-primary)]"
            value={draftPlan}
            onChange={(e) => setDraftPlan(e.target.value)}
          />
        ) : (
          <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-canvas)] p-3 font-mono text-xs text-[var(--text-primary)]">
            {draftPlan}
          </pre>
        )}
      </div>

      <div className="mt-3">
        <input
          type="text"
          aria-label="退回修改意见"
          placeholder="如需退回修改，输入批注或补充约束…"
          className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
          value={feedback}
          disabled={busy}
          onChange={(e) => setFeedback(e.target.value)}
        />
      </div>

      <footer className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="rounded-lg border border-[var(--border-default)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
          disabled={busy}
          onClick={() => onRevise(feedback.trim())}
        >
          退回改稿
        </button>
        <button
          type="button"
          className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
          disabled={busy}
          data-testid="plan-approve-btn"
          onClick={() => onApprove(draftPlan !== planMarkdown ? draftPlan : undefined)}
        >
          批准并立即执行
        </button>
      </footer>
    </section>
  );
}
