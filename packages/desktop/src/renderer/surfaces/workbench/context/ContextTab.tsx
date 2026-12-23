import type { ViewContextInspection } from '@kiturone/kapibala-host/view-model';
import { useI18n } from '../../../i18n.js';
import { Button, EmptyState, Icon } from '../../../ui/index.js';
import { ContextBrowser } from './ContextBrowser.js';
import { ContextDonutsCard, ContextTrendsCard } from './ContextCharts.js';
import { ContextOverviewCard, ContextWindowCard } from './ContextStatsCard.js';
import { PrivacyHitsCard } from './PrivacyHitsCard.js';

/**
 * `ContextTab` 入参契约（019 §3.4）：
 * - 右侧工程工作台第 6 标签（`Ctrl+6` / `⌘6`）；
 * - 当 `inspection.isExternal` 为真时展示优雅降级说明横幅并保留已采集的会话轮次/IO 概览；
 * - 依次编排五大卡片：会话统计与编队账本 → 双环形图 → 上下文窗口堆叠条 → 演进趋势 → 内容解剖浏览器。
 */
export interface ContextTabProps {
  readonly inspection?: ViewContextInspection | null;
  readonly loading?: boolean;
  readonly error?: string;
  readonly onRefresh?: () => void;
  readonly onOpenSubagentSession?: (childSessionId: string) => void;
}

/**
 * 右侧工作台「上下文」标签主视图。
 */
export function ContextTab({
  inspection,
  loading = false,
  error,
  onRefresh,
  onOpenSubagentSession,
}: ContextTabProps) {
  const { t } = useI18n();

  return (
    <div className="kpbl-context-tab">
      <header className="kpbl-context-toolbar">
        <div className="inline-flex min-w-0 items-center gap-2">
          <Icon name="pulse" size={15} />
          <h2 className="kpbl-context-toolbar-title truncate">{t('context.title')}</h2>
        </div>
        {onRefresh ? (
          <Button
            size="xs"
            variant="outline"
            leadingIcon="arrows-clockwise"
            aria-label={t('context.refreshAria')}
            loading={loading}
            disabled={loading}
            onClick={onRefresh}
          >
            {t('context.refreshBtn')}
          </Button>
        ) : null}
      </header>

      {error ? (
        <div role="alert" className="kpbl-context-banner" data-tone="danger">
          <Icon name="warning-circle" size={14} />
          <span>{error}</span>
        </div>
      ) : null}

      {!inspection ? (
        loading ? (
          <p className="kpbl-context-muted-hint">{t('context.loading')}</p>
        ) : (
          <EmptyState
            icon="pulse"
            title={t('context.emptyTitle')}
            description={t('context.emptyDesc')}
          />
        )
      ) : (
        <div className="kpbl-context-scroll">
          {inspection.isExternal && inspection.externalNote ? (
            <div className="kpbl-context-banner" data-tone="info">
              <Icon name="info" size={14} />
              <span>{inspection.externalNote}</span>
            </div>
          ) : null}

          <ContextOverviewCard
            inspection={inspection}
            onOpenSubagentSession={onOpenSubagentSession}
          />
          <ContextDonutsCard inspection={inspection} />
          <ContextWindowCard inspection={inspection} />
          <ContextTrendsCard inspection={inspection} />
          <PrivacyHitsCard sessionId={inspection.sessionId} refreshKey={inspection.turnCount} />
          <ContextBrowser inspection={inspection} />
        </div>
      )}
    </div>
  );
}
