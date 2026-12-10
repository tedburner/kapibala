import type { ViewLogEvent, ViewLogLevel } from '@kiturone/kapibala-host/view-model';
import { useI18n } from '../../i18n.js';
import { Badge, type BadgeTone, Icon } from '../../ui/index.js';

function levelBadgeTone(level: ViewLogLevel): BadgeTone {
  if (level === 'error') return 'danger';
  if (level === 'warn') return 'warning';
  if (level === 'info') return 'info';
  return 'neutral';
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

/** `SystemLogRow` 入参契约：渲染单条可展开的系统运行/安全审计日志行。 */
export interface SystemLogRowProps {
  readonly item: ViewLogEvent;
  readonly rowKey: string;
  readonly expanded: boolean;
  readonly onToggle: (rowKey: string) => void;
}

/** 单条日志展开行组件，供 `SystemLogsSection` 虚拟滚动列表复用。 */
export function SystemLogRow({ item, rowKey, expanded, onToggle }: SystemLogRowProps) {
  const { t } = useI18n();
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
    <>
      <button
        type="button"
        className="kpbl-log-row-btn"
        aria-expanded={expanded}
        onClick={() => onToggle(rowKey)}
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
          {sourceMeta ? <span className="kpbl-log-meta-text">{sourceMeta}</span> : null}
        </span>
        <span className="kpbl-log-time kpbl-tabular">{formatLogTime(item.timestamp)}</span>
      </button>

      {expanded ? (
        <div className="kpbl-log-detail">
          {correlations.length > 0 ? (
            <div>
              <span className="kpbl-row-meta-line">{t('diagnostics.logsCorrelationTitle')}</span>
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
            <span className="kpbl-row-meta-line">{t('diagnostics.logsFieldsTitle')}</span>
            {fieldEntries.length === 0 ? (
              <span className="kpbl-row-meta-line">{t('diagnostics.logsNoFields')}</span>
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
    </>
  );
}
