import {
  VIEW_LOG_DOMAINS,
  type ViewLogEvent,
  type ViewLogLevel,
  type ViewLogStats,
} from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  type BadgeTone,
  Button,
  EmptyState,
  Icon,
  SearchField,
  Segmented,
  Select,
  type SelectOption,
  SettingSection,
} from '../../ui/index.js';
import { formatByteSize } from './settings-helpers.js';

type ChannelFilter = 'all' | 'operation' | 'audit';
type LevelFilter = 'all' | 'warn' | 'error';

const LEVEL_RANK: Readonly<Record<ViewLogLevel, number>> = {
  trace: 0,
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function levelBadgeTone(level: ViewLogLevel): BadgeTone {
  if (level === 'error') return 'danger';
  if (level === 'warn') return 'warning';
  if (level === 'info') return 'info';
  return 'neutral';
}

function formatLogBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return formatByteSize(bytes);
}

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    const idx = iso.indexOf('T');
    return idx < 0 ? iso : iso.slice(idx + 1).replace('Z', '');
  }
  return date.toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * `SystemLogsSection` 入参契约（019 §8.3）：
 * 面向桌面「设置 → 诊断」提供多维筛选的系统运行与安全审计日志监控台、磁盘分片统计与脱敏诊断包导出。
 */
export interface SystemLogsSectionProps {
  readonly active?: boolean;
  readonly initialLogs?: readonly ViewLogEvent[];
  readonly initialLogStats?: ViewLogStats;
  readonly report?: (message: string) => void;
}

/**
 * 系统运行与安全审计日志监控面板（单文件严守 `<= 450` 行与零 Node 依赖边界）。
 */
export function SystemLogsSection({
  active = true,
  initialLogs,
  initialLogStats,
  report,
}: SystemLogsSectionProps) {
  const { t } = useI18n();
  const [channel, setChannel] = useState<ChannelFilter>('all');
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [domain, setDomain] = useState<string>('all');
  const [keyword, setKeyword] = useState('');
  const [logs, setLogs] = useState<readonly ViewLogEvent[]>(initialLogs ?? []);
  const [stats, setStats] = useState<ViewLogStats | undefined>(initialLogStats);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState('');
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  /** 单调递增请求序号，防止筛选条件快速切换时旧查询异步乱序覆写最新结果。 */
  const requestSeqRef = useRef(0);

  const domainOptions = useMemo<readonly SelectOption<string>[]>(() => {
    const prefixItems: SelectOption<string>[] = [
      { value: 'all', label: t('diagnostics.logsDomainAll') },
      { value: 'core.', label: t('diagnostics.logsDomainCore') },
      { value: 'host.', label: t('diagnostics.logsDomainHost') },
      { value: 'desktop.', label: t('diagnostics.logsDomainDesktop') },
    ];
    const specificItems: SelectOption<string>[] = VIEW_LOG_DOMAINS.map((d) => ({
      value: d,
      label: d,
      group: d.startsWith('core.') ? 'Core' : d.startsWith('host.') ? 'Host / MCP' : 'Desktop',
    }));
    return [...prefixItems, ...specificItems];
  }, [t]);

  const loadStats = useCallback(async () => {
    if (typeof window === 'undefined' || !window.kapibala?.diagnostics) return;
    try {
      const nextStats = await window.kapibala.diagnostics.getLogStats();
      setStats(nextStats);
    } catch {
      // 统计卡片失败不阻断日志主列表阅读。
    }
  }, []);

  const loadLogs = useCallback(async () => {
    if (typeof window === 'undefined' || !window.kapibala?.diagnostics) return;
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const minLevel = levelFilter === 'all' ? undefined : levelFilter;
      const domainPrefix = domain === 'all' ? undefined : domain;
      const trimmedKeyword = keyword.trim() || undefined;
      const nextLogs = await window.kapibala.diagnostics.queryLogs({
        channel,
        ...(minLevel ? { minLevel } : {}),
        ...(domainPrefix ? { domain: domainPrefix } : {}),
        ...(trimmedKeyword ? { keyword: trimmedKeyword } : {}),
        limit: 120,
      });
      if (seq !== requestSeqRef.current) return;
      setLogs(nextLogs);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      report?.(err instanceof Error ? err.message : t('diagnostics.logsLoadFailed'));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [channel, domain, keyword, levelFilter, report, t]);

  const handleManualRefresh = useCallback(() => {
    void Promise.all([loadLogs(), loadStats()]);
  }, [loadLogs, loadStats]);

  useEffect(() => {
    if (!active) return;
    void loadStats();
  }, [active, loadStats]);

  useEffect(() => {
    if (!active) return;
    if (typeof window === 'undefined' || !window.kapibala?.diagnostics) return;
    const timer = setTimeout(
      () => {
        void loadLogs();
      },
      keyword ? 150 : 0,
    );
    return () => clearTimeout(timer);
  }, [active, keyword, loadLogs]);

  const visibleLogs = useMemo(() => {
    const minRank = levelFilter === 'all' ? 0 : LEVEL_RANK[levelFilter];
    const domainPrefix = domain === 'all' ? '' : domain;
    const q = keyword.trim().toLowerCase();
    return logs.filter((item) => {
      if (channel !== 'all' && item.channel !== channel) return false;
      if (LEVEL_RANK[item.level] < minRank) return false;
      if (domainPrefix && (!item.domain || !item.domain.startsWith(domainPrefix))) return false;
      if (q) {
        const hay =
          `${item.event} ${item.domain ?? ''} ${item.process ?? ''} ${item.sessionId} ${JSON.stringify(item.fields)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [channel, domain, keyword, levelFilter, logs]);

  const toggleExpanded = (rowKey: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  async function handleOpenLogsDir(): Promise<void> {
    if (typeof window === 'undefined' || !window.kapibala?.diagnostics) return;
    try {
      const res = await window.kapibala.diagnostics.openLogsDir();
      if (!res.opened) {
        report?.(t('diagnostics.openLogsFailedToast'));
      }
    } catch (err) {
      report?.(err instanceof Error ? err.message : t('diagnostics.openLogsFailedToast'));
    }
  }

  async function handleExportBundle(): Promise<void> {
    if (exporting || typeof window === 'undefined' || !window.kapibala?.diagnostics) return;
    setExporting(true);
    setExportNotice('');
    try {
      const res = await window.kapibala.diagnostics.exportBundle();
      if (res.saved) {
        setExportNotice(t('diagnostics.exportSavedToast'));
      }
    } catch (err) {
      report?.(err instanceof Error ? err.message : t('diagnostics.exportFailedToast'));
    } finally {
      setExporting(false);
    }
  }

  return (
    <SettingSection
      title={t('diagnostics.logsSection')}
      description={t('diagnostics.logsSectionDesc')}
      beforeRows={
        exportNotice ? (
          <output className="kpbl-settings-banner" data-tone="success">
            <span className="inline-flex items-center gap-2">
              <Icon name="check-circle" size={15} />
              <span>{exportNotice}</span>
            </span>
          </output>
        ) : null
      }
    >
      <div className="kpbl-logs-panel">
        <div className="kpbl-logs-toolbar">
          <Segmented
            aria-label={t('diagnostics.logsChannelAria')}
            value={channel}
            onValueChange={setChannel}
            options={[
              { value: 'all', label: t('diagnostics.logsChannelAll') },
              { value: 'operation', label: t('diagnostics.logsChannelOp') },
              { value: 'audit', label: t('diagnostics.logsChannelAudit') },
            ]}
          />
          <Segmented
            aria-label={t('diagnostics.logsLevelAria')}
            value={levelFilter}
            onValueChange={setLevelFilter}
            options={[
              { value: 'all', label: t('diagnostics.logsLevelAll') },
              { value: 'warn', label: t('diagnostics.logsLevelWarn') },
              { value: 'error', label: t('diagnostics.logsLevelError') },
            ]}
          />
          <Select
            aria-label={t('diagnostics.logsDomainAria')}
            size="sm"
            value={domain}
            onValueChange={setDomain}
            options={domainOptions}
          />
          <SearchField
            aria-label={t('diagnostics.logsSearchAria')}
            placeholder={t('diagnostics.logsSearchPlaceholder')}
            value={keyword}
            onValueChange={setKeyword}
            containerClassName="kpbl-logs-search"
          />
          <Button
            variant="outline"
            size="sm"
            leadingIcon="arrows-clockwise"
            loading={loading}
            onClick={handleManualRefresh}
          >
            {t('diagnostics.logsRefreshBtn')}
          </Button>
        </div>

        {visibleLogs.length === 0 ? (
          <EmptyState
            icon="file-text"
            title={loading ? t('diagnostics.logsLoading') : t('diagnostics.logsEmptyTitle')}
            description={loading ? undefined : t('diagnostics.logsEmptyDesc')}
          />
        ) : (
          <div className="kpbl-logs-list" aria-label={t('diagnostics.logsListAria')}>
            {(() => {
              const seenKeys = new Map<string, number>();
              return visibleLogs.map((item) => {
                const baseKey = `${item.timestamp}|${item.domain}|${item.event}|${item.operationId ?? item.runId ?? item.toolUseId ?? item.sessionId ?? ''}`;
                const seq = seenKeys.get(baseKey) ?? 0;
                seenKeys.set(baseKey, seq + 1);
                const rowKey = seq === 0 ? baseKey : `${baseKey}#${seq}`;
                const expanded = expandedKeys.has(rowKey);
                const fieldEntries = Object.entries(item.fields);
                const correlations = [
                  ['sessionId', item.sessionId],
                  ['conversationId', item.conversationId],
                  ['runId', item.runId],
                  ['operationId', item.operationId],
                  ['toolUseId', item.toolUseId],
                ].filter((pair): pair is [string, string] => Boolean(pair[1]));
                const sourceMeta = [item.domain, item.process].filter(Boolean).join(' · ');

                return (
                  <div key={rowKey} className="kpbl-log-item">
                    <button
                      type="button"
                      className="kpbl-log-row-btn"
                      aria-expanded={expanded}
                      onClick={() => toggleExpanded(rowKey)}
                    >
                      <span className="kpbl-log-row-main">
                        <Icon name={expanded ? 'caret-down' : 'caret-right'} size={13} />
                        <Badge tone={levelBadgeTone(item.level)} className="kpbl-log-level-badge">
                          {item.level.toUpperCase()}
                        </Badge>
                        {item.channel === 'audit' ? (
                          <Badge tone="pulse" icon="shield-check">
                            AUDIT
                          </Badge>
                        ) : null}
                        <span className="kpbl-log-event-name">{item.event}</span>
                        {sourceMeta ? (
                          <span className="kpbl-log-meta-text">{sourceMeta}</span>
                        ) : null}
                      </span>
                      <span className="kpbl-log-time kpbl-tabular">
                        {formatLogTime(item.timestamp)}
                      </span>
                    </button>

                    {expanded ? (
                      <div className="kpbl-log-detail">
                        {correlations.length > 0 ? (
                          <div>
                            <span className="kpbl-row-meta-line">
                              {t('diagnostics.logsCorrelationTitle')}
                            </span>
                            <div className="kpbl-log-kv-grid">
                              {correlations.map(([k, v]) => (
                                <span key={k} className="kpbl-log-kv-chip">
                                  <span className="kpbl-log-kv-key">{k}=</span>
                                  {v}
                                </span>
                              ))}
                            </div>
                          </div>
                        ) : null}
                        <div>
                          <span className="kpbl-row-meta-line">
                            {t('diagnostics.logsFieldsTitle')}
                          </span>
                          {fieldEntries.length === 0 ? (
                            <span className="kpbl-row-meta-line">
                              {t('diagnostics.logsNoFields')}
                            </span>
                          ) : (
                            <div className="kpbl-log-kv-grid">
                              {fieldEntries.map(([k, v]) => (
                                <span key={k} className="kpbl-log-kv-chip">
                                  <span className="kpbl-log-kv-key">{k}=</span>
                                  {String(v)}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              });
            })()}
          </div>
        )}

        <div className="kpbl-logs-footer">
          <div className="kpbl-logs-stats-group kpbl-tabular">
            <Badge>
              {t('diagnostics.logsStorageLogs', {
                size: formatLogBytes(stats?.logsBytes ?? 0),
                files: stats?.logsFileCount ?? 0,
              })}
            </Badge>
            <Badge outline>
              {t('diagnostics.logsStorageAudit', {
                size: formatLogBytes(stats?.auditBytes ?? 0),
                count: stats?.auditEventCount ?? 0,
              })}
            </Badge>
            <Badge
              tone={
                (stats?.todayErrorCount ?? 0) > 0
                  ? 'danger'
                  : (stats?.todayWarnCount ?? 0) > 0
                    ? 'warning'
                    : 'neutral'
              }
            >
              {t('diagnostics.logsTodaySummary', {
                warn: stats?.todayWarnCount ?? 0,
                error: stats?.todayErrorCount ?? 0,
              })}
            </Badge>
          </div>
          <div className="kpbl-logs-actions-group">
            <Button
              variant="outline"
              size="xs"
              leadingIcon="folder-open"
              onClick={() => void handleOpenLogsDir()}
            >
              {t('diagnostics.openLogsDirBtn')}
            </Button>
            <Button
              variant="outline"
              size="xs"
              leadingIcon="arrow-down"
              loading={exporting}
              onClick={() => void handleExportBundle()}
            >
              {t('diagnostics.exportBundleBtn')}
            </Button>
          </div>
        </div>
      </div>
    </SettingSection>
  );
}
