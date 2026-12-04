import { useCallback, useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { Button, EmptyState, Segmented, SettingSection } from '../../ui/index.js';

/** `InsightsStage` 入参契约：一级洞察大盘，数据源为宿主 7/30 天派生索引。 */
export interface InsightsStageProps {
  readonly active?: boolean;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly hostDown?: boolean;
  readonly report?: (message: string) => void;
}

type InsightsSnapshot = Output<'insights.snapshot'>;
type InsightsDay = InsightsSnapshot['heatmap'][number];
type InsightsModel = InsightsSnapshot['models'][number];
type InsightsTool = InsightsSnapshot['tools'][number];

function formatTokens(value: number): string {
  return value.toLocaleString('zh-CN');
}

function formatCompact(value: number): string {
  return new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 }).format(
    value,
  );
}

/** 微单位费用按币种格式化；未知币种退化为「数值 + 代码」，不伪造货币符号。 */
function formatCosts(costs: Readonly<Record<string, number>>): string {
  const entries = Object.entries(costs).filter(([, micros]) => micros > 0);
  if (entries.length === 0) return '未配置单价';
  return entries
    .map(([currency, micros]) => {
      try {
        return new Intl.NumberFormat('zh-CN', {
          style: 'currency',
          currency,
          maximumFractionDigits: 2,
        }).format(micros / 1_000_000);
      } catch {
        return `${(micros / 1_000_000).toFixed(2)} ${currency}`;
      }
    })
    .join(' + ');
}

function formatPercent(value: number): string {
  return `${(Math.max(0, Math.min(1, value)) * 100).toFixed(1)}%`;
}

/** 热力等级只做相对分档；全零窗口统一 0 级，避免除零伪造热度。 */
function heatLevel(day: InsightsDay, max: number): number {
  if (day.tokens <= 0 || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((day.tokens / max) * 4)));
}

function barPercent(value: number, max: number): string {
  return max > 0 ? `${Math.max(2, Math.round((value / max) * 100))}%` : '0%';
}

function modelRow(model: InsightsModel, max: number) {
  return (
    <div key={model.modelId} className="kpbl-insights-rank-row">
      <span className="kpbl-insights-rank-label" title={model.modelId}>
        {model.modelId}
      </span>
      <span className="kpbl-insights-track">
        <span className="kpbl-insights-bar" style={{ width: barPercent(model.tokens, max) }} />
      </span>
      <span className="kpbl-insights-rank-value">
        {formatCompact(model.tokens)} · {formatCountCalls(model.calls)} 次
      </span>
    </div>
  );
}

function formatCountCalls(calls: number): string {
  return calls.toLocaleString('zh-CN');
}

function toolRow(tool: InsightsTool) {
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
          style={{ width: `${Math.max(2, Math.round(tool.successRate * 100))}%` }}
        />
      </span>
      <span className="kpbl-insights-rank-value">
        {formatPercent(tool.successRate)} · {formatCountCalls(tool.calls)} 次
      </span>
    </div>
  );
}

/** 桌面左栏一级「洞察」视图：7/30 天 KPI、每日热力、模型与工具成功率排行。 */
export function InsightsStage({
  active = true,
  workspaceId,
  sessionId,
  hostDown = false,
  report,
}: InsightsStageProps) {
  const [days, setDays] = useState<'7' | '30'>('7');
  const [snapshot, setSnapshot] = useState<InsightsSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const available = Boolean(workspaceId) && !hostDown;

  const load = useCallback(() => {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    void window.kapibala.insights
      .snapshot(workspaceId, Number(days), sessionId)
      .then((value) => {
        setSnapshot(value);
        setError('');
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : '读取洞察数据失败。';
        setError(message);
        report?.(message);
      });
  }, [days, hostDown, report, sessionId, workspaceId]);

  useEffect(() => {
    if (active) load();
  }, [active, load]);

  function rebuild(): void {
    if (!workspaceId || busy) return;
    setBusy(true);
    setError('');
    void window.kapibala.insights
      .rebuild(workspaceId, sessionId)
      .then((value) => {
        // 重建固定返回 7 天窗口；同步切换开关，避免标签与数据窗口不一致。
        setDays('7');
        setSnapshot(value);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : '重建洞察索引失败。';
        setError(message);
        report?.(message);
      })
      .finally(() => setBusy(false));
  }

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
    <section aria-label="洞察大盘" className="kpbl-insights-stage">
      <div className="kpbl-insights-container">
        <header className="kpbl-insights-header">
          <div>
            <h2 className="kpbl-insights-title">洞察</h2>
            <p className="kpbl-insights-desc">
              基于用户级会话 JSONL
              的幂等派生索引；费用按币种分账，缓存命中率与成功率均为窗口内比例。
            </p>
          </div>
          <div className="kpbl-insights-actions">
            <Segmented
              aria-label="洞察统计窗口"
              value={days}
              onValueChange={setDays}
              options={[
                { value: '7', label: '7 天' },
                { value: '30', label: '30 天' },
              ]}
            />
            <Button
              variant="outline"
              size="sm"
              leadingIcon="arrow-clockwise"
              disabled={!available || busy}
              onClick={rebuild}
            >
              {busy ? '重建中…' : '重建索引'}
            </Button>
          </div>
        </header>

        {error ? (
          <div role="alert" className="kpbl-settings-banner" data-tone="danger">
            <span>{error}</span>
          </div>
        ) : null}

        {!available ? (
          <EmptyState
            icon="pulse"
            title={workspaceId ? '宿主未连接' : '暂无可用工作区上下文'}
            description="连接宿主后即可查看项目与全局洞察。"
          />
        ) : !snapshot ? (
          <EmptyState icon="pulse" title="正在汇总洞察数据…" />
        ) : (
          <>
            <div className="kpbl-insights-kpis">
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">Token 总量</span>
                <strong className="kpbl-insights-card-value">
                  {formatCompact(snapshot.totals.tokens)}
                </strong>
                <span className="kpbl-insights-card-hint">
                  输入 {formatCompact(snapshot.totals.promptTokens)} · 输出{' '}
                  {formatCompact(snapshot.totals.completionTokens)}
                </span>
              </article>
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">预估费用</span>
                <strong className="kpbl-insights-card-value">
                  {formatCosts(snapshot.costMicrosByCurrency)}
                </strong>
                <span className="kpbl-insights-card-hint">仅统计已配置单价的模型用量</span>
              </article>
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">缓存命中率</span>
                <strong className="kpbl-insights-card-value">
                  {formatPercent(snapshot.cacheHitRate)}
                </strong>
                <span className="kpbl-insights-card-hint">缓存读取 token / 输入 token</span>
              </article>
              <article className="kpbl-insights-card">
                <span className="kpbl-insights-card-label">会话与子代理</span>
                <strong className="kpbl-insights-card-value">
                  {formatTokens(snapshot.totals.sessions)}
                </strong>
                <span className="kpbl-insights-card-hint">
                  子代理 {formatTokens(snapshot.totals.subagents)} 个
                </span>
              </article>
            </div>

            <SettingSection
              title={`每日 Token 热力（${snapshot.from} → ${snapshot.to}）`}
              description="方格按窗口内单日 token 相对分四档；全零日期保持空档，不伪造活动。"
            >
              <div className="kpbl-insights-heatmap-wrap">
                <ul aria-label="每日 token 热力" className="kpbl-insights-heatmap">
                  {snapshot.heatmap.map((day) => (
                    <li
                      key={day.date}
                      data-level={heatLevel(day, maxDayTokens)}
                      title={`${day.date} · ${formatTokens(day.tokens)} tokens · ${formatCosts(day.costMicrosByCurrency)} · ${day.sessions} 会话`}
                      className="kpbl-insights-heat-cell"
                    />
                  ))}
                </ul>
                <div className="kpbl-insights-heat-axis">
                  <span>{snapshot.from}</span>
                  <span>{snapshot.to}</span>
                </div>
                <p className="kpbl-insights-muted">
                  重建时间：
                  {snapshot.rebuiltAt > 0
                    ? new Date(snapshot.rebuiltAt).toLocaleString('zh-CN')
                    : '—'}
                </p>
              </div>
            </SettingSection>

            <SettingSection
              title="模型 Token 排行"
              description="按窗口内 token 总量降序展示前 8 个模型。"
            >
              {topModels.length === 0 ? (
                <EmptyState icon="cpu" title="窗口内暂无模型用量" />
              ) : (
                <div className="kpbl-insights-rank">
                  {topModels.map((model) => modelRow(model, maxModelTokens))}
                </div>
              )}
            </SettingSection>

            <SettingSection
              title="工具成功率"
              description="按窗口内调用次数降序展示前 8 个工具；失败率不隐藏，低成功率会显式标记。"
            >
              {topTools.length === 0 ? (
                <EmptyState icon="code" title="窗口内暂无工具调用" />
              ) : (
                <div className="kpbl-insights-rank">{topTools.map((tool) => toolRow(tool))}</div>
              )}
            </SettingSection>
          </>
        )}
      </div>
    </section>
  );
}
