import type {
  ViewContextCategoryKey,
  ViewContextInspection,
  ViewContextTrendPoint,
} from '@kiturone/kapibala-host/view-model';
import { useState } from 'react';
import { useI18n } from '../../../i18n.js';
import { Badge, Segmented } from '../../../ui/index.js';
import {
  CATEGORY_CHART_VARS,
  buildDonutSegments,
  formatContextTokens,
  formatDurationCompact,
  formatSignedDeltaTokens,
  formatThroughputCompact,
} from './context-format.js';

/**
 * `ContextCharts` 入参契约：
 * 供第 2 卡（8 类 Token 环形图 + 4 阶段耗时环形图与吞吐速度条）
 * 与第 4 卡（按步/按轮 × 全量/增量 SVG 上下文演进趋势柱状图）复用。
 */
export interface ContextChartsProps {
  readonly inspection: ViewContextInspection;
}

const DONUT_RADIUS = 38;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;

/**
 * 第 2 卡：双环形统计图（8 类 Token 构成 & 4 阶段执行耗时拆解与吞吐率）。
 */
export function ContextDonutsCard({ inspection }: ContextChartsProps) {
  const { t } = useI18n();
  const categoryLabel = (key: ViewContextCategoryKey) => t(`context.cat.${key}` as const);

  const tokenArcs = buildDonutSegments(
    inspection.categories.map((cat) => ({
      key: cat.key,
      value: cat.tokens,
      colorVar: CATEGORY_CHART_VARS[cat.key],
    })),
    DONUT_CIRCUMFERENCE,
  );

  const timingItems = [
    {
      key: 'wait',
      label: t('context.timingWaitFirstToken'),
      value: inspection.timing.waitDurationMs,
      colorVar: 'var(--kpbl-chart-6)',
    },
    {
      key: 'thinking',
      label: t('context.timingThinking'),
      value: inspection.timing.thinkingDurationMs,
      colorVar: 'var(--kpbl-chart-7)',
    },
    {
      key: 'generation',
      label: t('context.timingGeneration'),
      value: inspection.timing.generationDurationMs,
      colorVar: 'var(--kpbl-chart-5)',
    },
    {
      key: 'tools',
      label: t('context.timingTools'),
      value: inspection.timing.toolDurationMs,
      colorVar: 'var(--kpbl-chart-4)',
    },
  ];
  const timingArcs = buildDonutSegments(timingItems, DONUT_CIRCUMFERENCE);
  const totalTimingMs = Math.max(
    1,
    timingItems.reduce((sum, item) => sum + Math.max(0, item.value), 0),
  );

  return (
    <div className="kpbl-context-dual-grid">
      <section className="kpbl-context-card" aria-label={t('context.chartsTokenTitle')}>
        <header className="kpbl-context-card-header">
          <h3 className="kpbl-context-card-title">{t('context.chartsTokenTitle')}</h3>
          {inspection.fleet.currentAgent.cachedRatio > 0 ? (
            <Badge tone="success">
              {t('context.cacheHitBadge', {
                percent: Math.round(inspection.fleet.currentAgent.cachedRatio * 100),
              })}
            </Badge>
          ) : null}
        </header>

        <div className="kpbl-context-donut-layout kpbl-tabular">
          <svg viewBox="0 0 100 100" className="kpbl-context-donut-svg" aria-hidden="true">
            <circle
              cx="50"
              cy="50"
              r={DONUT_RADIUS}
              fill="none"
              stroke="var(--kpbl-line-subtle)"
              strokeWidth="12"
            />
            {tokenArcs.map((seg) => (
              <circle
                key={seg.key}
                cx="50"
                cy="50"
                r={DONUT_RADIUS}
                fill="none"
                stroke={seg.colorVar}
                strokeWidth="12"
                strokeDasharray={seg.dashArray}
                strokeDashoffset={seg.dashOffset}
                transform="rotate(-90 50 50)"
              />
            ))}
            <text x="50" y="48" textAnchor="middle" className="kpbl-context-donut-primary">
              {formatContextTokens(inspection.usedTokens)}
            </text>
            <text x="50" y="61" textAnchor="middle" className="kpbl-context-donut-secondary">
              tok
            </text>
          </svg>

          <ul className="kpbl-context-mini-list">
            {inspection.categories
              .filter((cat) => cat.tokens > 0)
              .slice(0, 5)
              .map((cat) => (
                <li key={cat.key} className="kpbl-context-mini-row">
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="kpbl-context-legend-swatch"
                      style={{ backgroundColor: CATEGORY_CHART_VARS[cat.key] }}
                    />
                    <span className="truncate">{categoryLabel(cat.key)}</span>
                  </span>
                  <span className="kpbl-context-mini-val">{formatContextTokens(cat.tokens)}</span>
                </li>
              ))}
          </ul>
        </div>

        {tokenArcs.length > 0 ? (
          <p className="kpbl-context-io-line">{t('context.chartsTokenCaption')}</p>
        ) : null}
      </section>

      <section className="kpbl-context-card" aria-label={t('context.chartsTimingTitle')}>
        <header className="kpbl-context-card-header">
          <h3 className="kpbl-context-card-title">{t('context.chartsTimingTitle')}</h3>
          {inspection.timing.throughputTokPerSec !== null &&
          inspection.timing.throughputTokPerSec > 0 ? (
            <Badge tone="info">
              {t('context.throughputSpeed', {
                speed: formatThroughputCompact(inspection.timing.throughputTokPerSec),
              })}
            </Badge>
          ) : null}
        </header>

        <div className="kpbl-context-donut-layout kpbl-tabular">
          <svg viewBox="0 0 100 100" className="kpbl-context-donut-svg" aria-hidden="true">
            <circle
              cx="50"
              cy="50"
              r={DONUT_RADIUS}
              fill="none"
              stroke="var(--kpbl-line-subtle)"
              strokeWidth="12"
            />
            {timingArcs.map((seg) => (
              <circle
                key={seg.key}
                cx="50"
                cy="50"
                r={DONUT_RADIUS}
                fill="none"
                stroke={seg.colorVar}
                strokeWidth="12"
                strokeDasharray={seg.dashArray}
                strokeDashoffset={seg.dashOffset}
                transform="rotate(-90 50 50)"
              />
            ))}
            <text x="50" y="52" textAnchor="middle" className="kpbl-context-donut-primary">
              {formatDurationCompact(inspection.timing.totalDurationMs)}
            </text>
          </svg>

          <ul className="kpbl-context-mini-list">
            {timingItems.map((item) => (
              <li
                key={item.key}
                className="kpbl-context-mini-row"
                data-empty={item.value <= 0 ? 'true' : undefined}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="kpbl-context-legend-swatch"
                    style={{ backgroundColor: item.colorVar }}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="kpbl-context-mini-val">{formatDurationCompact(item.value)}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="kpbl-context-timing-bar" aria-hidden="true">
          {timingItems.map((item) =>
            item.value > 0 ? (
              <span
                key={item.key}
                className="kpbl-context-window-seg"
                style={{
                  width: `${((item.value / totalTimingMs) * 100).toFixed(2)}%`,
                  backgroundColor: item.colorVar,
                }}
              />
            ) : null,
          )}
        </div>
      </section>
    </div>
  );
}

/**
 * 第 4 卡：按步/按轮 × 全量/增量上下文演进趋势柱状图。
 */
export function ContextTrendsCard({ inspection }: ContextChartsProps) {
  const { t } = useI18n();
  const [granularity, setGranularity] = useState<'step' | 'turn'>('step');
  const [metric, setMetric] = useState<'total' | 'delta'>('total');

  const rawPoints: readonly ViewContextTrendPoint[] =
    granularity === 'step' ? inspection.stepTrends : inspection.turnTrends;
  const visiblePoints = rawPoints.slice(-24);
  const maxTrendMagnitude = Math.max(
    1,
    ...visiblePoints.map((pt) => Math.abs(metric === 'total' ? pt.totalTokens : pt.deltaTokens)),
  );

  return (
    <section className="kpbl-context-card" aria-label={t('context.trendsCardTitle')}>
      <header className="kpbl-context-card-header">
        <h3 className="kpbl-context-card-title">{t('context.trendsCardTitle')}</h3>
        <div className="inline-flex flex-wrap items-center gap-2">
          <Segmented
            size="sm"
            aria-label={t('context.trendsGranularityAria')}
            value={granularity}
            onValueChange={setGranularity}
            options={[
              { value: 'step', label: t('context.trendsByStep') },
              { value: 'turn', label: t('context.trendsByTurn') },
            ]}
          />
          <Segmented
            size="sm"
            aria-label={t('context.trendsMetricAria')}
            value={metric}
            onValueChange={setMetric}
            options={[
              { value: 'total', label: t('context.trendsTotal') },
              { value: 'delta', label: t('context.trendsDelta') },
            ]}
          />
        </div>
      </header>

      {visiblePoints.length === 0 ? (
        <p className="kpbl-context-muted-hint">{t('context.trendsEmpty')}</p>
      ) : (
        <div className="kpbl-context-trends-bars kpbl-tabular">
          {visiblePoints.map((pt) => {
            const rawVal = metric === 'total' ? pt.totalTokens : pt.deltaTokens;
            const heightPct =
              rawVal === 0 ? 0 : Math.max(8, (Math.abs(rawVal) / maxTrendMagnitude) * 100);
            const isNegative = metric === 'delta' && rawVal < 0;
            const barColor = isNegative ? 'var(--kpbl-status-success)' : 'var(--kpbl-chart-4)';
            return (
              <div key={`${pt.kind}-${pt.index}`} className="kpbl-context-trend-col">
                <span className="kpbl-context-trend-val">
                  {metric === 'total'
                    ? formatContextTokens(rawVal)
                    : formatSignedDeltaTokens(rawVal)}
                </span>
                <div className="kpbl-context-trend-bar-area">
                  {heightPct > 0 ? (
                    <span
                      className="kpbl-context-trend-bar-fill"
                      style={{ height: `${heightPct.toFixed(1)}%`, backgroundColor: barColor }}
                      title={`${pt.label}: ${formatContextTokens(pt.totalTokens)} tok`}
                    />
                  ) : null}
                </div>
                <span className="kpbl-context-trend-label">{pt.label}</span>
                <span className="kpbl-context-trend-flag-slot">
                  {pt.flags.length > 0 ? (
                    <span
                      className="kpbl-context-trend-flag"
                      title={pt.flags.map((f) => t(`context.eventBadge.${f}` as const)).join(' / ')}
                    >
                      {t(`context.eventBadge.${pt.flags[0]!}` as const)}
                      {pt.flags.length > 1 ? `+${pt.flags.length - 1}` : ''}
                    </span>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
