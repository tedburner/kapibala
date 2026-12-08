import { useEffect, useRef, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { type ResolvedDesktopLocale, type TranslationKey, useI18n } from '../../i18n.js';
import { Button, EmptyState, Segmented, SettingSection } from '../../ui/index.js';

/** `InsightsStage` 入参契约：一级洞察大盘，数据源为宿主 7/30 天派生索引。 */
export interface InsightsStageProps {
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly hostDown?: boolean;
}

type InsightsSnapshot = Output<'insights.snapshot'>;
type InsightsDay = InsightsSnapshot['heatmap'][number];
type InsightsModel = InsightsSnapshot['models'][number];
type InsightsTool = InsightsSnapshot['tools'][number];
type Translate = ReturnType<typeof useI18n>['t'];
type WindowDays = '7' | '30';
type QueryResult = {
  days: WindowDays;
  workspaceId: string;
  sessionId?: string;
} & ({ snapshot: InsightsSnapshot } | { error: true });

const REBUILD_TIMEOUT_MS = 30_000;

function formatCompact(value: number, locale: ResolvedDesktopLocale): string {
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(
    value,
  );
}

/** 微单位费用按币种格式化；未知币种退化为「数值 + 代码」，不伪造货币符号。 */
function formatCosts(
  costs: Readonly<Record<string, number>>,
  locale: ResolvedDesktopLocale,
): string {
  const entries = Object.entries(costs).filter(([, micros]) => micros > 0);
  if (entries.length === 0) return '—';
  return entries
    .map(([currency, micros]) => {
      try {
        return new Intl.NumberFormat(locale, {
          style: 'currency',
          currency,
          ...(micros < 10_000 ? { maximumFractionDigits: 6 } : {}),
        }).format(micros / 1_000_000);
      } catch {
        return `${(micros / 1_000_000).toFixed(2)} ${currency}`;
      }
    })
    .join(' + ');
}

function formatPercent(value: number, locale: ResolvedDesktopLocale): string {
  return value.toLocaleString(locale, { style: 'percent', maximumFractionDigits: 1 });
}

/** 热力等级只做相对分档；全零窗口统一 0 级，避免除零伪造热度。 */
function heatLevel(day: InsightsDay, max: number): number {
  if (day.tokens <= 0 || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((day.tokens / max) * 4)));
}

function barPercent(value: number, max: number): string {
  return value > 0 && max > 0 ? `${Math.max(2, (value / max) * 100)}%` : '0%';
}

function modelRow(model: InsightsModel, max: number, locale: ResolvedDesktopLocale, t: Translate) {
  return (
    <div key={model.modelId} className="kpbl-insights-rank-row">
      <span className="kpbl-insights-rank-label" title={model.modelId}>
        {model.modelId}
      </span>
      <span className="kpbl-insights-track">
        <span className="kpbl-insights-bar" style={{ width: barPercent(model.tokens, max) }} />
      </span>
      <span className="kpbl-insights-rank-value">
        {formatCompact(model.tokens, locale)} ·{' '}
        {t('insights.calls', { count: model.calls.toLocaleString(locale) })}
      </span>
    </div>
  );
}

function toolRow(tool: InsightsTool, locale: ResolvedDesktopLocale, t: Translate) {
  const tone = tool.successRate >= 0.9 ? 'success' : tool.successRate >= 0.6 ? 'warning' : 'danger';
  return (
    <div key={tool.name} className="kpbl-insights-rank-row">
      <span className="kpbl-insights-rank-label" title={tool.name}>
        {tool.name}
      </span>
      <span className="kpbl-insights-track">
        <span
          className="kpbl-insights-bar"
          data-tone={tone}
          style={{ width: barPercent(tool.successRate, 1) }}
        />
      </span>
      <span className="kpbl-insights-rank-value">
        {formatPercent(tool.successRate, locale)} ·{' '}
        {t('insights.calls', { count: tool.calls.toLocaleString(locale) })}
      </span>
    </div>
  );
}

/** 桌面左栏一级「洞察」视图：7/30 天 KPI、每日热力、模型与工具成功率排行。 */
export function InsightsStage({ workspaceId, sessionId, hostDown = false }: InsightsStageProps) {
  const { locale, t } = useI18n();
  const [request, setRequest] = useState<{ days: WindowDays }>({ days: '7' });
  const [result, setResult] = useState<QueryResult>();
  const [busy, setBusy] = useState(false);
  const [rebuildFailed, setRebuildFailed] = useState(false);
  const skipFetchRef = useRef(false);
  const scopeRef = useRef({ workspaceId, sessionId, mounted: true });
  scopeRef.current.workspaceId = workspaceId;
  scopeRef.current.sessionId = sessionId;

  useEffect(() => {
    scopeRef.current.mounted = true;
    return () => {
      scopeRef.current.mounted = false;
    };
  }, []);

  const available = Boolean(workspaceId) && !hostDown;
  const { days } = request;
  const currentResult =
    result &&
    result.days === days &&
    result.workspaceId === workspaceId &&
    result.sessionId === sessionId
      ? result
      : undefined;
  // 切换 7天/30天 期间保留同作用域旧快照防整屏闪空。
  const sameScopeSnapshot =
    result &&
    result.workspaceId === workspaceId &&
    result.sessionId === sessionId &&
    'snapshot' in result
      ? result.snapshot
      : undefined;
  const snapshot =
    currentResult && 'snapshot' in currentResult ? currentResult.snapshot : sameScopeSnapshot;
  const queryFailed = currentResult && 'error' in currentResult;

  useEffect(() => {
    if (!workspaceId || hostDown || !window.kapibala) return;
    if (skipFetchRef.current) {
      skipFetchRef.current = false;
      return;
    }
    let current = true;
    const { days } = request;
    void window.kapibala.insights
      .snapshot(workspaceId, Number(days), sessionId)
      .then((value) => {
        if (current) setResult({ days, workspaceId, sessionId, snapshot: value });
      })
      .catch(() => {
        if (current) setResult({ days, workspaceId, sessionId, error: true });
      });
    return () => {
      current = false;
    };
  }, [hostDown, request, sessionId, workspaceId]);

  function rebuild(): void {
    if (!workspaceId || hostDown || busy || !window.kapibala) return;
    const targetWorkspaceId = workspaceId;
    const targetSessionId = sessionId;
    setBusy(true);
    setRebuildFailed(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('INSIGHTS_REBUILD_TIMEOUT')), REBUILD_TIMEOUT_MS);
    });
    void Promise.race([
      window.kapibala.insights.rebuild(targetWorkspaceId, targetSessionId),
      timeout,
    ])
      .then((value) => {
        if (
          !scopeRef.current.mounted ||
          scopeRef.current.workspaceId !== targetWorkspaceId ||
          scopeRef.current.sessionId !== targetSessionId
        ) {
          return;
        }
        // 重建固定返回 7 天窗口；同步切换开关并跳过下一轮重复拉取。
        skipFetchRef.current = true;
        setRequest({ days: '7' });
        setResult({
          days: '7',
          workspaceId: targetWorkspaceId,
          sessionId: targetSessionId,
          snapshot: value,
        });
      })
      .catch(() => {
        if (scopeRef.current.mounted && scopeRef.current.workspaceId === targetWorkspaceId) {
          setRebuildFailed(true);
        }
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
        if (scopeRef.current.mounted) setBusy(false);
      });
  }

  const unavailableTitle: TranslationKey = workspaceId
    ? 'insights.hostOffline'
    : 'insights.noWorkspace';
  const maxDayTokens = snapshot
    ? snapshot.heatmap.reduce((max, day) => Math.max(max, day.tokens), 0)
    : 0;
  const maxModelTokens = snapshot
    ? snapshot.models.reduce((max, model) => Math.max(max, model.tokens), 0)
    : 0;
  const topModels = snapshot
    ? [...snapshot.models].sort((a, b) => b.tokens - a.tokens).slice(0, 8)
    : [];
  const topTools = snapshot
    ? [...snapshot.tools].sort((a, b) => b.calls - a.calls).slice(0, 8)
    : [];

  return (
    <section aria-label={t('insights.landmark')} className="kpbl-insights-stage">
      <div className="kpbl-insights-container">
        <header className="kpbl-insights-header">
          <div>
            <h2 className="kpbl-insights-title">{t('rail.insightsLabel')}</h2>
            <p className="kpbl-insights-desc">{t('insights.description')}</p>
          </div>
          <div className="kpbl-insights-actions">
            <Segmented
              aria-label={t('insights.period')}
              value={days}
              onValueChange={(days) => setRequest({ days })}
              disabled={!available || busy}
              options={[
                { value: '7', label: t('insights.days', { count: 7 }) },
                { value: '30', label: t('insights.days', { count: 30 }) },
              ]}
            />
            <Button
              variant="outline"
              size="sm"
              leadingIcon="arrow-clockwise"
              loading={busy}
              disabled={!available || busy}
              onClick={rebuild}
            >
              {t(busy ? 'insights.rebuilding' : 'insights.rebuild')}
            </Button>
          </div>
        </header>

        {rebuildFailed ? (
          <div role="alert" className="kpbl-settings-banner" data-tone="danger">
            <span>{t('insights.rebuildError')}</span>
          </div>
        ) : null}

        {!available ? (
          <EmptyState icon="pulse" title={t(unavailableTitle)} />
        ) : queryFailed ? (
          <EmptyState
            icon="pulse"
            title={<span role="alert">{t('insights.queryError')}</span>}
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setResult(undefined);
                  setRequest({ days });
                }}
              >
                {t('insights.retry')}
              </Button>
            }
          />
        ) : !snapshot ? (
          <EmptyState icon="pulse" title={<output>{t('insights.loading')}</output>} />
        ) : (
          <>
            <div className="kpbl-insights-kpis">
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">{t('insights.tokens')}</span>
                <strong className="kpbl-insights-card-value">
                  {formatCompact(snapshot.totals.tokens, locale)}
                </strong>
                <span className="kpbl-insights-card-hint">
                  {t('insights.tokenBreakdown', {
                    input: formatCompact(snapshot.totals.promptTokens, locale),
                    output: formatCompact(snapshot.totals.completionTokens, locale),
                  })}
                </span>
              </article>
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">{t('insights.cost')}</span>
                <strong className="kpbl-insights-card-value">
                  {formatCosts(snapshot.costMicrosByCurrency, locale)}
                </strong>
                <span className="kpbl-insights-card-hint">{t('insights.costHint')}</span>
              </article>
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">{t('insights.cacheRate')}</span>
                <strong className="kpbl-insights-card-value">
                  {formatPercent(snapshot.cacheHitRate, locale)}
                </strong>
                <span className="kpbl-insights-card-hint">{t('insights.cacheHint')}</span>
              </article>
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">{t('insights.sessions')}</span>
                <strong className="kpbl-insights-card-value">
                  {snapshot.totals.sessions.toLocaleString(locale)}
                </strong>
                <span className="kpbl-insights-card-hint">
                  {t('insights.subagents', {
                    count: snapshot.totals.subagents.toLocaleString(locale),
                  })}
                </span>
              </article>
            </div>

            <SettingSection title={t('insights.heatmapTitle')}>
              <div className="kpbl-insights-heatmap-wrap">
                <ul
                  aria-label={t('insights.heatmapAria')}
                  className="kpbl-insights-heatmap"
                  style={{
                    gridTemplateColumns: `repeat(${Math.max(1, snapshot.heatmap.length)}, minmax(0, 1fr))`,
                  }}
                >
                  {snapshot.heatmap.map((day) => {
                    const label = t('insights.daySummary', {
                      date: day.date,
                      tokens: day.tokens.toLocaleString(locale),
                      cost: formatCosts(day.costMicrosByCurrency, locale),
                      sessions: day.sessions.toLocaleString(locale),
                    });
                    return (
                      <li
                        key={day.date}
                        data-level={heatLevel(day, maxDayTokens)}
                        title={label}
                        className="kpbl-insights-heat-cell"
                      >
                        <span className="kpbl-sr-only">{label}</span>
                      </li>
                    );
                  })}
                </ul>
                <div className="kpbl-insights-heat-axis">
                  <span>{snapshot.from}</span>
                  <span>{snapshot.to}</span>
                </div>
                {snapshot.rebuiltAt > 0 ? (
                  <p className="kpbl-insights-muted">
                    {t('insights.rebuiltAt', {
                      date: new Date(snapshot.rebuiltAt).toLocaleString(locale),
                    })}
                  </p>
                ) : null}
              </div>
            </SettingSection>

            <SettingSection title={t('insights.models')}>
              {topModels.length === 0 ? (
                <EmptyState icon="cpu" title={t('insights.noModels')} />
              ) : (
                <div className="kpbl-insights-rank">
                  {topModels.map((model) => modelRow(model, maxModelTokens, locale, t))}
                </div>
              )}
            </SettingSection>

            <SettingSection title={t('insights.tools')} description={t('insights.toolsHint')}>
              {topTools.length === 0 ? (
                <EmptyState icon="code" title={t('insights.noTools')} />
              ) : (
                <div className="kpbl-insights-rank">
                  {topTools.map((tool) => toolRow(tool, locale, t))}
                </div>
              )}
            </SettingSection>
          </>
        )}
      </div>
    </section>
  );
}
