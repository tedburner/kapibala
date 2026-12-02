import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DesktopQuotaResult } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { AnchoredPopover, Button, IconButton } from '../../ui/index.js';
import { getQuotaForModel } from './quota-selection.js';

const AUTO_REFRESH_AGE_MS = 60_000;

function QuotaRing({
  remaining,
  compact = false,
}: {
  readonly remaining?: number;
  readonly compact?: boolean;
}) {
  const tone =
    remaining === undefined
      ? 'unknown'
      : remaining === 0
        ? 'exhausted'
        : remaining <= 20
          ? 'low'
          : 'available';
  return (
    <svg
      aria-hidden="true"
      className="kpbl-quota-ring"
      data-tone={tone}
      data-compact={compact || undefined}
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth="2.75"
    >
      <circle className="kpbl-quota-ring-track" cx="12" cy="12" r="9.5" />
      {remaining !== undefined && remaining > 0 ? (
        <circle
          className="kpbl-quota-ring-progress"
          cx="12"
          cy="12"
          r="9.5"
          pathLength="100"
          strokeDasharray={remaining === 100 ? undefined : `${remaining} 100`}
          strokeLinecap="round"
          transform="rotate(-90 12 12)"
        />
      ) : null}
    </svg>
  );
}

/** 纯展示从宿主读取额度；调用方在切换会话或来源时重新挂载以隔离临时快照。 */
export interface QuotaPopoverProps {
  readonly sourceLabel: string;
  readonly modelNames: readonly string[];
  readonly query: () => Promise<DesktopQuotaResult>;
}

/** 输入框右侧的按需额度查询入口。首开查询，短时间内复用最近结果，支持用户手动刷新。 */
export function QuotaPopover({ sourceLabel, modelNames, query }: QuotaPopoverProps) {
  const { locale, t } = useI18n();
  const titleId = useId();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<DesktopQuotaResult>();
  const [loading, setLoading] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const snapshot = result?.status === 'ok' ? result.snapshot : undefined;
  const { groups, activeIds, remainingPercent } = getQuotaForModel(
    snapshot?.groups ?? [],
    modelNames,
  );
  const summary =
    remainingPercent === undefined
      ? t('quota.trigger')
      : t('quota.triggerRemaining', { percent: remainingPercent });
  const dateTime = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }),
    [locale],
  );

  async function refresh() {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const next = await query();
      if (mounted.current) setResult(next);
    } catch {
      if (mounted.current) setResult({ status: 'failed' });
    } finally {
      inFlight.current = false;
      if (mounted.current) setLoading(false);
    }
  }

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (
      next &&
      (!snapshot ||
        (snapshot.refreshable &&
          (Date.now() - snapshot.observedAt >= AUTO_REFRESH_AGE_MS ||
            snapshot.groups.some((group) =>
              group.windows.some(
                (window) =>
                  window.resetsAt !== undefined &&
                  snapshot.observedAt < window.resetsAt &&
                  window.resetsAt <= Date.now(),
              ),
            ))))
    )
      void refresh();
  }

  return (
    <AnchoredPopover
      open={open}
      onOpenChange={handleOpenChange}
      placement="top-end"
      className="kpbl-quota-popover"
      trigger={
        <Button
          size="sm"
          variant="ghost"
          className="kpbl-quota-trigger"
          aria-label={summary}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          title={summary}
          onClick={() => handleOpenChange(!open)}
        >
          <QuotaRing remaining={remainingPercent} />
        </Button>
      }
    >
      <section id={panelId} aria-labelledby={titleId}>
        <header className="kpbl-quota-heading">
          <div className="min-w-0">
            <h2 id={titleId} className="kpbl-quota-title">
              {t('quota.heading', { source: sourceLabel })}
            </h2>
            {snapshot ? (
              <span className="kpbl-quota-muted">
                {t('quota.observedAt', { time: dateTime.format(snapshot.observedAt) })}
              </span>
            ) : null}
          </div>
          {snapshot?.refreshable !== false ? (
            <IconButton
              size="xs"
              variant="ghost"
              icon="arrows-clockwise"
              aria-label={t('quota.refresh')}
              title={t('quota.refresh')}
              disabled={loading}
              onClick={() => void refresh()}
            />
          ) : null}
        </header>

        {loading || (result && result.status !== 'ok') ? (
          <output className="kpbl-quota-status kpbl-quota-muted">
            {loading
              ? t('quota.loading')
              : result && result.status !== 'ok'
                ? t(`quota.${result.status}`)
                : null}
          </output>
        ) : null}

        {groups.map((group) => (
          <div key={group.id} className="kpbl-quota-group">
            <h3>
              {group.label}
              {activeIds.has(group.id) && group.scope !== 'account' ? (
                <span className="kpbl-quota-current">{t('quota.currentModel')}</span>
              ) : null}
            </h3>
            <dl>
              {group.windows.map((window) => (
                <div key={window.id} className="kpbl-quota-window">
                  <dt>
                    {window.period === 'other'
                      ? (window.label ?? t('quota.other'))
                      : t(`quota.${window.period}`)}
                    {window.resetsAt !== undefined ? (
                      <span className="kpbl-quota-muted">
                        {t('quota.resetsAt', { time: dateTime.format(window.resetsAt) })}
                      </span>
                    ) : null}
                  </dt>
                  <dd data-exhausted={window.remainingPercent === 0 || undefined}>
                    <span>
                      {window.state === 'disabled'
                        ? t('quota.disabled')
                        : window.remainingPercent === undefined
                          ? t('quota.unknown')
                          : t('quota.remaining', { percent: window.remainingPercent })}
                    </span>
                    <QuotaRing
                      compact
                      remaining={window.state === 'available' ? window.remainingPercent : undefined}
                    />
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </section>
    </AnchoredPopover>
  );
}
