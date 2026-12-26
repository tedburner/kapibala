/**
 * @fileoverview 侧栏 GTD 6 桶多代理分诊视图（`needs-you` 置顶优先、悬停一键结清与 5 秒撤销）。
 */

import {
  GTD_BUCKET_ORDER,
  type GtdBucketId,
  type GtdLedgerEntry,
  type GtdSessionSignal,
  projectGtdBuckets,
} from '@kiturone/kapibala-client';
import { useMemo, useState } from 'react';
import { Button, Icon, IconButton } from '../../ui/index.js';
import { useGtdUndo } from './useGtdUndo.js';

/** GTD 侧栏渲染单条会话所需的最小视图信息。 */
export interface GtdSidebarItem extends GtdSessionSignal {
  readonly title: string;
  readonly projectName?: string;
  readonly harnessLabel?: string;
}

/** `GtdSidebarView` 入参。 */
export interface GtdSidebarViewProps {
  readonly items: readonly GtdSidebarItem[];
  readonly ledger: Readonly<Record<string, GtdLedgerEntry>>;
  readonly activeSessionId?: string | null;
  readonly now?: number;
  readonly isEn?: boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onPatchLedger: (
    sessionId: string,
    patch: { readonly settledAt?: number | null; readonly snoozeUntil?: number | null },
  ) => Promise<boolean>;
  readonly onOpenSplit?: (sessionId: string) => void;
}

const BUCKET_LABELS: Readonly<Record<GtdBucketId, { readonly zh: string; readonly en: string }>> = {
  'needs-you': { zh: '待处理', en: 'Needs you' },
  pinned: { zh: '置顶', en: 'Pinned' },
  active: { zh: '活跃', en: 'Active' },
  working: { zh: '运行中', en: 'Working' },
  snoozed: { zh: '稍后提醒', en: 'Snoozed' },
  settled: { zh: '已结清', en: 'Settled' },
};

const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * 侧栏 GTD 6 桶多代理分诊收件箱组件。
 */
export function GtdSidebarView({
  items,
  ledger,
  activeSessionId,
  now = Date.now(),
  isEn = false,
  onSelectSession,
  onPatchLedger,
  onOpenSplit,
}: GtdSidebarViewProps) {
  const [collapsed, setCollapsed] = useState<Partial<Record<GtdBucketId, boolean>>>({
    settled: true,
    snoozed: true,
  });

  const itemById = useMemo(() => new Map(items.map((item) => [item.sessionId, item])), [items]);
  const buckets = useMemo(() => projectGtdBuckets(items, ledger, now), [items, ledger, now]);

  const { pendingUndo, recordSettle, triggerUndo } = useGtdUndo((sessionId, prevSettledAt) => {
    onPatchLedger(sessionId, { settledAt: prevSettledAt ?? null });
  });

  return (
    <div className="flex flex-col gap-2 px-2 py-1" data-testid="gtd-sidebar-view">
      {pendingUndo ? (
        <output className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs">
          <span className="truncate">
            {isEn ? `Settled "${pendingUndo.title}"` : `已结清「${pendingUndo.title}」`}
          </span>
          <Button size="sm" variant="ghost" onClick={triggerUndo}>
            {isEn ? 'Undo' : '撤销'}
          </Button>
        </output>
      ) : null}

      {GTD_BUCKET_ORDER.map((bucketId) => {
        const list = buckets[bucketId];
        if (list.length === 0) return null;
        const isCollapsed = Boolean(collapsed[bucketId]);
        const label = isEn ? BUCKET_LABELS[bucketId].en : BUCKET_LABELS[bucketId].zh;

        return (
          <section key={bucketId} data-gtd-bucket={bucketId} className="flex flex-col gap-0.5">
            <button
              type="button"
              className="flex items-center justify-between rounded px-1.5 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:bg-[var(--surface-hover)]"
              onClick={() => setCollapsed((prev) => ({ ...prev, [bucketId]: !isCollapsed }))}
            >
              <span className="inline-flex items-center gap-1">
                <Icon name={isCollapsed ? 'caret-right' : 'caret-down'} size={12} />
                <span>{label}</span>
              </span>
              <span className="tabular-nums opacity-75">{list.length}</span>
            </button>

            {!isCollapsed
              ? list.map((projected) => {
                  const meta = itemById.get(projected.sessionId);
                  if (!meta) return null;
                  const active = activeSessionId === projected.sessionId;
                  return (
                    <div
                      key={projected.sessionId}
                      draggable={Boolean(onOpenSplit)}
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-kpbl-session', projected.sessionId);
                      }}
                      className={`group flex items-center justify-between gap-1 rounded-md px-2 py-1.5 text-xs transition-colors ${
                        active
                          ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        onClick={() => onSelectSession(projected.sessionId)}
                      >
                        {projected.unread ? (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]"
                            aria-label={isEn ? 'Unread' : '未读'}
                          />
                        ) : null}
                        <span className="truncate font-medium">{meta.title}</span>
                      </button>

                      <div className="hidden shrink-0 items-center gap-0.5 group-hover:inline-flex">
                        {bucketId !== 'settled' ? (
                          <>
                            <IconButton
                              icon="alarm"
                              size="sm"
                              aria-label={isEn ? 'Snooze 1h' : '1 小时后提醒'}
                              onClick={() =>
                                onPatchLedger(projected.sessionId, {
                                  snoozeUntil: Date.now() + ONE_HOUR_MS,
                                })
                              }
                            />
                            <IconButton
                              icon="check"
                              size="sm"
                              aria-label={isEn ? 'Settle' : '结清'}
                              onClick={async () => {
                                const prevSettledAt = ledger[projected.sessionId]?.settledAt;
                                const saved = await onPatchLedger(projected.sessionId, {
                                  settledAt: Date.now(),
                                  snoozeUntil: null,
                                });
                                // 仅持久化成功后开放撤销窗口，避免失败时仍宣告已结清。
                                if (!saved) return;
                                recordSettle({
                                  sessionId: projected.sessionId,
                                  title: meta.title,
                                  previousSettledAt: prevSettledAt,
                                });
                              }}
                            />
                          </>
                        ) : (
                          <IconButton
                            icon="arrow-clockwise"
                            size="sm"
                            aria-label={isEn ? 'Restore to active' : '恢复到活跃'}
                            onClick={() => onPatchLedger(projected.sessionId, { settledAt: null })}
                          />
                        )}
                      </div>
                    </div>
                  );
                })
              : null}
          </section>
        );
      })}
    </div>
  );
}
