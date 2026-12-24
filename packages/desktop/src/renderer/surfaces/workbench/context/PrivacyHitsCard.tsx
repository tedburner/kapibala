import { useEffect, useState } from 'react';
import type { Output } from '../../../../shared/contracts.js';
import { useI18n } from '../../../i18n.js';
import { Badge } from '../../../ui/index.js';

type SessionPrivacySummary = Output<'privacy.sessionSummary'>;

/** 右侧「上下文」看板实时隐私脱敏命中卡片 Props。 */
export interface PrivacyHitsCardProps {
  readonly sessionId?: string;
  /** 会话轮次/更新时间戳变化时触发重新拉取，防止命中统计停留在首次挂载快照。 */
  readonly refreshKey?: string | number;
}

/**
 * 展示当前活跃会话纯内存脱敏映射表的实时命中统计（仅展示占位符与遮罩预览，零明文原值）。
 */
export function PrivacyHitsCard({ sessionId, refreshKey }: PrivacyHitsCardProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [summary, setSummary] = useState<SessionPrivacySummary | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey 变更时需刷新内存命中摘要
  useEffect(() => {
    if (!sessionId || typeof window === 'undefined' || !window.kapibala?.v0115) {
      setSummary(null);
      return;
    }
    let active = true;
    void window.kapibala.v0115
      .sessionPrivacySummary({ sessionId })
      .then((res) => {
        if (active) setSummary(res);
      })
      .catch(() => {
        if (active) setSummary(null);
      });
    return () => {
      active = false;
    };
  }, [sessionId, refreshKey]);

  if (!summary || (!summary.enabled && summary.totalEntries === 0)) {
    return null;
  }

  return (
    <section className="kpbl-context-card" data-testid="context-privacy-hits-card">
      <header className="kpbl-context-card-head">
        <h3>{isEn ? 'Privacy Redaction (In-Memory)' : '本地隐私脱敏实时命中'}</h3>
        <Badge tone={!summary.enabled ? 'neutral' : summary.exemptModel ? 'warning' : 'success'}>
          {!summary.enabled
            ? isEn
              ? 'Off'
              : '已关闭'
            : summary.exemptModel
              ? isEn
                ? 'Exempt Model'
                : '当前模型免脱敏'
              : 'Fail-Closed'}
        </Badge>
      </header>
      <p className="kpbl-context-muted-hint">
        {summary.exemptModel
          ? isEn
            ? `Active model is in the unredacted allowlist (${summary.totalEntries} earlier masked values in memory).`
            : `当前模型处于免脱敏白名单，本次请求将直通发送（内存中保留历史脱敏 ${summary.totalEntries} 项）。`
          : isEn
            ? `${summary.totalEntries} masked values (Secrets ${summary.secretHits} · PII ${summary.piiHits} · Custom ${summary.customHits})`
            : `本会话已脱敏 ${summary.totalEntries} 项敏感值（密钥 ${summary.secretHits} · 个人隐私 ${summary.piiHits} · 自定义 ${summary.customHits}），原值仅驻内存。`}
      </p>
      {summary.entries.length > 0 ? (
        <div className="kpbl-privacy-hits-list">
          {summary.entries.slice(0, 12).map((entry) => (
            <div key={entry.placeholder} className="kpbl-pool-row">
              <code>{entry.placeholder}</code>
              <span>
                {entry.maskedPreview} ×{entry.hits}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
