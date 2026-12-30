/**
 * @fileoverview Boards 四列看板主视图（草稿/待认领护栏、WIP 并发步进器、自动认领开关与胶囊快捷录入栏）。
 *
 * 设计取舍：纯受控展示与意图派发组件，所有流转、依赖与 WIP 闸门均由宿主 `BoardScheduler` 裁决。
 */

import { useState } from 'react';
import { Badge, Button, Switch, TextArea, TextField } from '../../ui/index.js';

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
  readonly onCreateCard: (input: {
    title: string;
    body: string;
    dispatchNow: boolean;
  }) => Promise<boolean>;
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

  const [saving, setSaving] = useState(false);
  /** 中文输入法确认候选词不提交。按钮和快捷键共用并发检查，失败时保留草稿。 */
  const submitComposer = async (dispatchNow: boolean) => {
    const trimmed = composerText.trim();
    if (!trimmed || saving || (dispatchNow && availableWipSlots <= 0)) return;
    const [firstLine, ...rest] = trimmed.split('\n');
    setSaving(true);
    try {
      const ok = await onCreateCard({
        title: (firstLine ?? '').trim(),
        body: rest.join('\n').trim(),
        dispatchNow,
      });
      if (ok !== false) setComposerText((current) => (current === composerText ? '' : current));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="kpbl-board" data-testid="boards-stage">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--kpbl-line-subtle)] bg-[var(--kpbl-bg-surface)] px-4 py-3">
        <div>
          <h2 className="text-[var(--kpbl-text-base)] font-semibold text-[var(--kpbl-ink-strong)]">
            {boardName}
          </h2>
          <p className="text-[var(--kpbl-text-sm)] text-[var(--kpbl-ink-subtle)]">
            剩余并发名额：{availableWipSlots} / {parallel}
          </p>
        </div>
        <div className="flex items-center gap-3 text-[var(--kpbl-text-sm)]">
          <Switch
            size="sm"
            label="自动认领"
            checked={autoClaim}
            onCheckedChange={onToggleAutoClaim}
          />
          <div className="flex items-center gap-1 rounded-[var(--kpbl-r-sm)] border border-[var(--kpbl-line-default)] bg-[var(--kpbl-bg-canvas)] px-2 py-0.5">
            <span className="text-[var(--kpbl-ink-subtle)]">WIP</span>
            <Button
              size="xs"
              variant="ghost"
              aria-label="减少并发名额"
              disabled={parallel <= 1}
              onClick={() => onChangeParallel(Math.max(1, parallel - 1))}
            >
              -
            </Button>
            <span className="min-w-4 text-center font-mono text-[var(--kpbl-ink-strong)]">
              {parallel}
            </span>
            <Button
              size="xs"
              variant="ghost"
              aria-label="增加并发名额"
              disabled={parallel >= 10}
              onClick={() => onChangeParallel(Math.min(10, parallel + 1))}
            >
              +
            </Button>
          </div>
        </div>
      </header>

      <div className="kpbl-board-lanes">
        {COLUMNS.map((col) => {
          const colCards = cards.filter((c) => c.column === col.id);
          return (
            <section
              key={col.id}
              className="kpbl-board-lane"
              aria-label={col.label}
              data-testid={`board-col-${col.id}`}
            >
              <div className="mb-2.5 flex items-center justify-between px-1 text-[var(--kpbl-text-sm)] font-medium text-[var(--kpbl-ink-subtle)]">
                <span>{col.label}</span>
                <Badge tone="neutral">{colCards.length}</Badge>
              </div>
              <div className="kpbl-board-cards">
                {colCards.length === 0 && <p className="kpbl-board-empty">暂无{col.label}任务</p>}
                {colCards.map((card) => (
                  <article key={card.id} className="kpbl-board-card">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-medium text-[var(--kpbl-ink-strong)]">{card.title}</h3>
                      {card.needsYou ? <Badge tone="warning">需介入</Badge> : null}
                    </div>
                    {card.body && (
                      <details className="kpbl-board-description">
                        <summary>任务说明</summary>
                        {card.body}
                      </details>
                    )}
                    {card.error ? (
                      <p className="mt-1 text-[var(--kpbl-text-sm)] text-[var(--kpbl-status-danger)]">
                        {card.error}
                      </p>
                    ) : null}
                    {card.lastReply ? (
                      <p className="mt-1 line-clamp-2 text-[var(--kpbl-text-sm)] text-[var(--kpbl-ink-subtle)]">
                        {card.lastReply}
                      </p>
                    ) : null}
                    {card.blockedByCount > 0 ? (
                      <p className="mt-1 text-[var(--kpbl-text-sm)] text-[var(--kpbl-status-warning)]">
                        等待 {card.blockedByCount} 项前置依赖
                      </p>
                    ) : null}
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      {col.id === 'todo' ? (
                        <>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              onToggleReadiness(
                                card.id,
                                card.readiness === 'draft' ? 'ready' : 'draft',
                              )
                            }
                          >
                            {card.readiness === 'draft' ? '草稿 → 标待认领' : '待认领'}
                          </Button>
                          <Button
                            size="xs"
                            variant="solid"
                            disabled={availableWipSlots <= 0 || card.blockedByCount > 0}
                            onClick={() => onClaimCard(card.id)}
                          >
                            开始
                          </Button>
                          {onSwarm &&
                            card.readiness === 'ready' &&
                            (['research', 'review'] as const).map((template) => (
                              <Button
                                key={template}
                                size="xs"
                                variant="outline"
                                disabled={availableWipSlots <= 0 || card.blockedByCount > 0}
                                onClick={() => onSwarm(card.id, template)}
                              >
                                {template === 'research' ? '蜂群调研' : '蜂群审查'}
                              </Button>
                            ))}
                        </>
                      ) : null}
                      {card.sessionId && onOpenSession ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => onOpenSession(card.sessionId!)}
                        >
                          查看会话
                        </Button>
                      ) : null}
                      {col.id === 'review' ? (
                        <div className="mt-1 flex w-full flex-col gap-1.5">
                          <TextField
                            aria-label="打回修改意见"
                            placeholder="打回修改意见…"
                            value={rejectDraftByCard[card.id] ?? ''}
                            onChange={(e) =>
                              setRejectDraftByCard((prev) => ({
                                ...prev,
                                [card.id]: e.target.value,
                              }))
                            }
                          />
                          <div className="flex flex-wrap gap-1.5">
                            <Button size="xs" variant="solid" onClick={() => onAcceptCard(card.id)}>
                              验收通过
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => {
                                const draft = rejectDraftByCard[card.id] ?? '';
                                void Promise.resolve(onRejectCard(card.id, draft)).then((ok) => {
                                  if (ok !== false)
                                    setRejectDraftByCard((prev) => ({ ...prev, [card.id]: '' }));
                                });
                              }}
                            >
                              {card.swarmRunId ? '打回生成返工计划' : '打回原会话'}
                            </Button>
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

      <footer className="kpbl-board-footer">
        <div className="kpbl-board-compose">
          <TextArea
            aria-label="新增看板任务"
            containerClassName="kpbl-board-draft"
            rows={2}
            placeholder="输入需求首行标题，后续行填写说明"
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                void submitComposer(e.metaKey || e.ctrlKey);
              }
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={saving || !composerText.trim()}
            onClick={() => void submitComposer(false)}
          >
            存草稿
          </Button>
          <Button
            size="sm"
            variant="solid"
            disabled={saving || !composerText.trim() || availableWipSlots <= 0}
            onClick={() => void submitComposer(true)}
          >
            立即派发
          </Button>
        </div>
        <p className="kpbl-field-hint">
          Enter 存草稿 · Shift+Enter 换行 ·{' '}
          {availableWipSlots > 0 ? 'Ctrl / ⌘ + Enter 立即派发' : '并发已满，可先存草稿'}
        </p>
      </footer>
    </div>
  );
}
