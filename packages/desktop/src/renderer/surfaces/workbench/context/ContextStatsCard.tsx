import type {
  ViewContextCategoryKey,
  ViewContextInspection,
} from '@kiturone/kapibala-host/view-model';
import { useI18n } from '../../../i18n.js';
import { Badge, Button, Icon } from '../../../ui/index.js';
import { CATEGORY_CHART_VARS, formatContextTokens } from './context-format.js';

/**
 * `ContextStatsCard` 入参契约：
 * 供第 1 卡（会话统计指标、生命周期事件、IO 汇总与编队多币种成本账本）
 * 与第 3 卡（当前上下文窗口 8 维堆叠占用条及自动压缩安全冗余斜纹区）复用。
 */
export interface ContextStatsCardProps {
  readonly inspection: ViewContextInspection;
  readonly onOpenSubagentSession?: (childSessionId: string) => void;
}

/**
 * 第 1 卡：会话概览四宫格、生命周期事件徽章、IO 汇总与编队（Fleet）多币种成本账本。
 */
export function ContextOverviewCard({ inspection, onOpenSubagentSession }: ContextStatsCardProps) {
  const { t } = useI18n();
  const { fleet, eventsSummary, ioSummary } = inspection;

  return (
    <section className="kpbl-context-card" aria-label={t('context.statsCardTitle')}>
      <header className="kpbl-context-card-header">
        <h3 className="kpbl-context-card-title">{t('context.statsCardTitle')}</h3>
        <div className="inline-flex flex-wrap items-center gap-1.5">
          {eventsSummary.injections > 0 ? (
            <Badge tone="neutral">
              {t('context.eventsInjections', { count: eventsSummary.injections })}
            </Badge>
          ) : null}
          {eventsSummary.compactions > 0 ? (
            <Badge tone="info">
              {t('context.eventsCompactions', { count: eventsSummary.compactions })}
            </Badge>
          ) : null}
          {eventsSummary.prunes > 0 ? (
            <Badge tone="warning">
              {t('context.eventsPrunes', { count: eventsSummary.prunes })}
            </Badge>
          ) : null}
          {eventsSummary.modelSwitches > 0 ? (
            <Badge tone="neutral">
              {t('context.eventsModelSwitches', { count: eventsSummary.modelSwitches })}
            </Badge>
          ) : null}
        </div>
      </header>

      <div className="kpbl-context-tiles-grid kpbl-tabular">
        <div className="kpbl-context-tile">
          <span className="kpbl-context-tile-label">{t('context.tileTurns')}</span>
          <strong className="kpbl-context-tile-value">{inspection.turnCount}</strong>
        </div>
        <div className="kpbl-context-tile">
          <span className="kpbl-context-tile-label">{t('context.tileSteps')}</span>
          <strong className="kpbl-context-tile-value">{inspection.stepCount}</strong>
        </div>
        <div className="kpbl-context-tile">
          <span className="kpbl-context-tile-label">{t('context.tileSkills')}</span>
          <strong className="kpbl-context-tile-value">{inspection.skillLoadCount}</strong>
        </div>
        <div className="kpbl-context-tile">
          <span className="kpbl-context-tile-label">{t('context.tileReplies')}</span>
          <strong className="kpbl-context-tile-value">{inspection.modelReplyCount}</strong>
        </div>
      </div>

      <p className="kpbl-context-io-line kpbl-tabular">
        {t('context.ioSummary', {
          prompts: ioSummary.userPrompts,
          reads: ioSummary.fileReads,
          writes: ioSummary.fileWrites,
          shells: ioSummary.shellCommands,
          tools: ioSummary.toolCalls,
        })}
      </p>

      <div className="kpbl-context-fleet-box kpbl-tabular">
        <div className="kpbl-context-fleet-row">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Icon name="squares-four" size={14} />
            <span>{t('context.fleetTotal')}</span>
          </span>
          <span className="inline-flex items-center gap-2">
            <span>{formatContextTokens(fleet.totalTokens)} tok</span>
            <strong>{fleet.totalCostFormatted}</strong>
          </span>
        </div>

        <div className="kpbl-context-fleet-row kpbl-context-fleet-subrow">
          <span className="inline-flex items-center gap-1.5">
            <span>{t('context.currentAgent')}</span>
            {fleet.currentAgent.cachedRatio > 0 ? (
              <Badge tone="success">
                {t('context.cacheHitBadge', {
                  percent: Math.round(fleet.currentAgent.cachedRatio * 100),
                })}
              </Badge>
            ) : null}
          </span>
          <span className="inline-flex items-center gap-2">
            <span>{formatContextTokens(fleet.currentAgent.tokens)} tok</span>
            <span>{fleet.currentAgent.costFormatted}</span>
          </span>
        </div>

        {fleet.subagents.length > 0 ? (
          <div className="kpbl-context-subagent-group">
            <span className="kpbl-context-subagent-heading">
              {t('context.subagentsLabel', { count: fleet.subagents.length })}
            </span>
            <ul className="kpbl-context-subagent-list">
              {fleet.subagents.map((sub) => {
                const canJump = Boolean(
                  sub.kind === 'detached' && sub.sessionId && onOpenSubagentSession,
                );
                return (
                  <li key={sub.agentId} className="kpbl-context-subagent-item">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <Badge tone={sub.kind === 'detached' ? 'info' : 'neutral'}>
                        {sub.kind === 'detached'
                          ? t('context.subagentDetached')
                          : t('context.subagentEphemeral')}
                      </Badge>
                      {canJump ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={t('context.openSubagentAria', { label: sub.label })}
                          onClick={() => sub.sessionId && onOpenSubagentSession?.(sub.sessionId)}
                        >
                          <span className="truncate">{sub.label}</span>
                        </Button>
                      ) : (
                        <span className="truncate">{sub.label}</span>
                      )}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-2">
                      <span>{formatContextTokens(sub.tokens)} tok</span>
                      <span>{sub.costFormatted}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/**
 * 第 3 卡：当前上下文窗口 8 维堆叠占用条与自动压缩安全冗余斜纹区。
 */
export function ContextWindowCard({ inspection }: Pick<ContextStatsCardProps, 'inspection'>) {
  const { t } = useI18n();
  const hasWindowLimit = inspection.contextWindowTokens > 0;
  const windowLimit = Math.max(1, inspection.contextWindowTokens);
  const usedPercent = hasWindowLimit ? Math.min(100, Math.round(inspection.usageRatio * 100)) : 0;
  const compactionStartPct =
    hasWindowLimit &&
    inspection.compactionThresholdTokens > 0 &&
    inspection.compactionThresholdTokens < windowLimit
      ? Math.max(0, Math.min(100, (inspection.compactionThresholdTokens / windowLimit) * 100))
      : null;

  const categoryLabel = (key: ViewContextCategoryKey) => t(`context.cat.${key}` as const);

  return (
    <section className="kpbl-context-card" aria-label={t('context.windowCardTitle')}>
      <header className="kpbl-context-card-header">
        <div className="inline-flex flex-wrap items-center gap-2">
          <h3 className="kpbl-context-card-title">{t('context.windowCardTitle')}</h3>
          <Badge tone="neutral">{inspection.modelLabel}</Badge>
          <Badge tone={inspection.supportsVision ? 'info' : 'neutral'}>
            {inspection.supportsVision
              ? t('context.visionSupported')
              : t('context.visionUnsupported')}
          </Badge>
        </div>
        <span className="kpbl-context-window-readout kpbl-tabular">
          {hasWindowLimit
            ? t('context.windowUsedSummary', {
                used: formatContextTokens(inspection.usedTokens),
                limit: formatContextTokens(windowLimit),
                percent: usedPercent,
              })
            : `${formatContextTokens(inspection.usedTokens)} tok`}
        </span>
      </header>

      <div className="kpbl-context-window-track">
        {compactionStartPct !== null ? (
          <div
            className="kpbl-context-window-reserve"
            style={{
              left: `${compactionStartPct.toFixed(2)}%`,
              width: `${(100 - compactionStartPct).toFixed(2)}%`,
            }}
            title={t('context.windowCompactionZone', {
              threshold: formatContextTokens(inspection.compactionThresholdTokens),
            })}
          />
        ) : null}

        <div className="kpbl-context-window-segments">
          {inspection.categories.map((cat) => {
            if (cat.tokens <= 0) return null;
            const widthPct = Math.min(100, (cat.tokens / windowLimit) * 100);
            return (
              <span
                key={cat.key}
                className="kpbl-context-window-seg"
                style={{
                  width: `${Math.max(0.6, widthPct).toFixed(2)}%`,
                  backgroundColor: CATEGORY_CHART_VARS[cat.key],
                }}
                title={`${categoryLabel(cat.key)}: ${formatContextTokens(cat.tokens)} tok`}
              />
            );
          })}
        </div>
      </div>

      <div className="kpbl-context-legend-grid kpbl-tabular">
        {inspection.categories.map((cat) => (
          <div
            key={cat.key}
            className="kpbl-context-legend-item"
            data-empty={cat.tokens <= 0 ? 'true' : undefined}
          >
            <span
              aria-hidden="true"
              className="kpbl-context-legend-swatch"
              style={{ backgroundColor: CATEGORY_CHART_VARS[cat.key] }}
            />
            <span className="truncate">{categoryLabel(cat.key)}</span>
            <span className="kpbl-context-legend-value">
              {formatContextTokens(cat.tokens)} ({Math.round(cat.ratio * 100)}%)
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
