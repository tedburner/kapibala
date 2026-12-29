/**
 * @fileoverview Boards 四列看板主视图（草稿/待认领护栏、WIP 并发步进器、自动认领开关与胶囊快捷录入栏）。
 *
 * 设计取舍：纯受控展示与意图派发组件，所有流转、依赖与 WIP 闸门均由宿主 `BoardScheduler` 裁决。
 */

import { useState } from 'react';

/** 看板泳道枚举。 */
export type UiBoardColumn = 'todo' | 'doing' | 'review' | 'done';

/** 看板卡片展示模型。 */
export interface UiBoardCard {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly column: UiBoardColumn;
  readonly readiness: 'draft' | 'ready';
  readonly priority: 'low' | 'medium' | 'high';
  readonly runStatus: 'idle' | 'dispatched' | 'running' | 'waiting' | 'failed';
  readonly needsYou: boolean;
  readonly sessionId?: string;
  readonly swarmRunId?: string;
  readonly lastReply?: string;
  readonly error?: string;
  readonly blockedByCount: number;
}

/** `BoardsStage` 入参。 */
export interface BoardsStageProps {
  readonly boardName: string;
  readonly autoClaim: boolean;
  readonly parallel: number;
  readonly availableWipSlots: number;
  readonly cards: readonly UiBoardCard[];
  readonly onToggleAutoClaim: (enabled: boolean) => void;
  readonly onChangeParallel: (next: number) => void;
  readonly onCreateCard: (input: { title: string; body: string; dispatchNow: boolean }) => void;
  readonly onToggleReadiness: (cardId: string, next: 'draft' | 'ready') => void;
  readonly onClaimCard: (cardId: string) => void;
  readonly onSwarm?: (cardId: string, template: 'research' | 'review') => void;
  readonly onAcceptCard: (cardId: string) => void;
  readonly onRejectCard: (cardId: string, feedback: string) => unknown;
  readonly onOpenSession?: (sessionId: string) => void;
}

const COLUMNS: ReadonlyArray<{ id: UiBoardColumn; label: string }> = [
  { id: 'todo', label: '待办' },
  { id: 'doing', label: '进行中' },
  { id: 'review', label: '待验收' },
  { id: 'done', label: '完成' },
];

/** 四列看板主舞台，支持回车落草稿、Cmd/Ctrl+Enter 标待认领并立即派发。 */
export function BoardsStage({
  boardName,
  autoClaim,
  parallel,
  availableWipSlots,
  cards,
  onToggleAutoClaim,
  onChangeParallel,
  onCreateCard,
  onToggleReadiness,
  onClaimCard,
  onSwarm,
  onAcceptCard,
  onRejectCard,
  onOpenSession,
}: BoardsStageProps) {
  const [composerText, setComposerText] = useState('');
  const [rejectDraftByCard, setRejectDraftByCard] = useState<Record<string, string>>({});

  const submitComposer = (dispatchNow: boolean) => {
    const trimmed = composerText.trim();
    if (!trimmed) return;
    const [firstLine, ...rest] = trimmed.split('\n');
    onCreateCard({
      title: (firstLine ?? '').trim(),
      body: rest.join('\n').trim(),
      dispatchNow,
    });
    setComposerText('');
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-[var(--surface-canvas)]"
      data-testid="boards-stage"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">{boardName}</h2>
          <p className="text-xs text-[var(--text-tertiary)]">
            剩余并发名额：{availableWipSlots} / {parallel}
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <label className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={autoClaim}
              onChange={(e) => onToggleAutoClaim(e.target.checked)}
            />
            自动认领
          </label>
          <div className="flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-1.5 py-0.5">
            <span className="text-[var(--text-tertiary)]">WIP</span>
            <button
              type="button"
              className="px-1 text-[var(--text-primary)]"
              onClick={() => onChangeParallel(Math.max(1, parallel - 1))}
            >
              -
            </button>
            <span className="min-w-4 text-center font-mono text-[var(--text-primary)]">
              {parallel}
            </span>
            <button
              type="button"
              className="px-1 text-[var(--text-primary)]"
              onClick={() => onChangeParallel(Math.min(10, parallel + 1))}
            >
              +
            </button>
          </div>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-4 gap-3 overflow-x-auto p-4">
        {COLUMNS.map((col) => {
          const colCards = cards.filter((c) => c.column === col.id);
          return (
            <section
              key={col.id}
              className="flex min-h-0 flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-2.5"
              data-testid={`board-col-${col.id}`}
            >
              <div className="mb-2 flex items-center justify-between px-1 text-xs font-medium text-[var(--text-secondary)]">
                <span>{col.label}</span>
                <span className="rounded bg-[var(--surface-canvas)] px-1.5 py-0.5 font-mono text-[11px]">
                  {colCards.length}
                </span>
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
                {colCards.map((card) => (
                  <article
                    key={card.id}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] p-2.5 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-medium text-[var(--text-primary)]">{card.title}</h3>
                      {card.needsYou ? (
                        <span className="shrink-0 rounded bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10px] text-[var(--status-warning)]">
                          需介入
                        </span>
                      ) : null}
                    </div>
                    {card.error ? (
                      <p className="mt-1 text-[11px] text-[var(--status-danger)]">{card.error}</p>
                    ) : null}
                    {card.lastReply ? (
                      <p className="mt-1 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                        {card.lastReply}
                      </p>
                    ) : null}
                    {card.blockedByCount > 0 ? (
                      <p className="mt-1 text-[11px] text-[var(--status-warning)]">
                        等待 {card.blockedByCount} 项前置依赖
                      </p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {col.id === 'todo' ? (
                        <>
                          <button
                            type="button"
                            className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px]"
                            onClick={() =>
                              onToggleReadiness(
                                card.id,
                                card.readiness === 'draft' ? 'ready' : 'draft',
                              )
                            }
                          >
                            {card.readiness === 'draft' ? '草稿 → 标待认领' : '待认领'}
                          </button>
                          <button
                            type="button"
                            className="rounded bg-[var(--accent-primary)] px-2 py-0.5 text-[11px] text-white disabled:opacity-40"
                            disabled={availableWipSlots <= 0 || card.blockedByCount > 0}
                            onClick={() => onClaimCard(card.id)}
                          >
                            开始
                          </button>
                          {onSwarm &&
                            card.readiness === 'ready' &&
                            (['research', 'review'] as const).map((template) => (
                              <button
                                type="button"
                                key={template}
                                disabled={availableWipSlots <= 0 || card.blockedByCount > 0}
                                className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                                onClick={() => onSwarm(card.id, template)}
                              >
                                {template === 'research' ? '蜂群调研' : '蜂群审查'}
                              </button>
                            ))}
                        </>
                      ) : null}
                      {card.sessionId && onOpenSession ? (
                        <button
                          type="button"
                          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px]"
                          onClick={() => onOpenSession(card.sessionId!)}
                        >
                          查看会话
                        </button>
                      ) : null}
                      {col.id === 'review' ? (
                        <div className="mt-1 flex w-full flex-col gap-1">
                          <input
                            type="text"
                            placeholder="打回修改意见…"
                            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2 py-1 text-[11px]"
                            value={rejectDraftByCard[card.id] ?? ''}
                            onChange={(e) =>
                              setRejectDraftByCard((prev) => ({
                                ...prev,
                                [card.id]: e.target.value,
                              }))
                            }
                          />
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              className="rounded bg-[var(--status-success)] px-2 py-0.5 text-[11px] text-white"
                              onClick={() => onAcceptCard(card.id)}
                            >
                              验收通过
                            </button>
                            <button
                              type="button"
                              className="rounded border border-[var(--border-default)] px-2 py-0.5 text-[11px]"
                              onClick={() => {
                                const draft = rejectDraftByCard[card.id] ?? '';
                                void Promise.resolve(onRejectCard(card.id, draft)).then((ok) => {
                                  if (ok !== false)
                                    setRejectDraftByCard((prev) => ({ ...prev, [card.id]: '' }));
                                });
                              }}
                            >
                              {card.swarmRunId ? '打回生成返工计划' : '打回原会话'}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          );
        })}
      </div>

      <footer className="border-t border-[var(--border-subtle)] p-3">
        <div className="flex items-end gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2">
          <textarea
            rows={2}
            placeholder="输入需求首行标题（Enter 记入草稿，⌘/Ctrl+Enter 标待认领并派发，Shift+Enter 换行）"
            className="min-h-10 flex-1 resize-none bg-transparent px-2 py-1 text-xs text-[var(--text-primary)] outline-none"
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submitComposer(e.metaKey || e.ctrlKey);
              }
            }}
          />
          <button
            type="button"
            className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
            onClick={() => submitComposer(false)}
          >
            存草稿
          </button>
          <button
            type="button"
            disabled={availableWipSlots <= 0}
            className="rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
            onClick={() => submitComposer(true)}
          >
            立即派发
          </button>
        </div>
      </footer>
    </div>
  );
}
