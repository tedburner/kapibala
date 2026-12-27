/**
 * @fileoverview 桌面右侧工作台 LSP 实时诊断面板（错误/警告计数、筛选、行号定位与一键发送给 Agent 修复）。
 */

import { useState } from 'react';

/** 单条诊断展示模型。 */
export interface WorkbenchDiagnosticItem {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly severity: 'error' | 'warning' | 'info' | 'hint';
  readonly message: string;
  readonly code?: string;
}

/** `LspDiagnosticsPanel` 入参。 */
export interface LspDiagnosticsPanelProps {
  readonly errorCount: number;
  readonly warningCount: number;
  readonly items: readonly WorkbenchDiagnosticItem[];
  readonly onOpenLocation?: (file: string, line: number) => void;
  readonly onSendToAgent?: (promptText: string) => void;
}

/** 展示当前工作树活跃文件的 LSP 实时诊断列表，支持按级别过滤与一键回传修复。 */
export function LspDiagnosticsPanel({
  errorCount,
  warningCount,
  items,
  onOpenLocation,
  onSendToAgent,
}: LspDiagnosticsPanelProps) {
  const [filter, setFilter] = useState<'all' | 'error' | 'warning'>('all');
  const filtered = items.filter((item) => {
    if (filter === 'error') return item.severity === 'error';
    if (filter === 'warning') return item.severity === 'warning';
    return true;
  });

  const handleSend = () => {
    if (!onSendToAgent || filtered.length === 0) return;
    const summary = [
      `请修复以下 LSP 诊断问题（错误 ${errorCount}，警告 ${warningCount}）：`,
      ...filtered
        .slice(0, 25)
        .map(
          (d) =>
            `- ${d.file}:${d.line}:${d.column} (${d.severity}${d.code ? ` ${d.code}` : ''}) ${d.message}`,
        ),
    ].join('\n');
    onSendToAgent(summary);
  };

  return (
    <section
      className="flex flex-col border-t border-[var(--border-subtle)] bg-[var(--surface-panel)] text-xs"
      data-testid="lsp-diagnostics-panel"
    >
      <header className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="font-medium text-[var(--text-primary)]">LSP 诊断</span>
          <span className="rounded bg-[var(--surface-canvas)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--status-danger)]">
            {errorCount} 错误
          </span>
          <span className="rounded bg-[var(--surface-canvas)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--status-warning)]">
            {warningCount} 警告
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {(['all', 'error', 'warning'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`rounded px-2 py-0.5 ${
                filter === mode
                  ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                  : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
              }`}
              onClick={() => setFilter(mode)}
            >
              {mode === 'all' ? '全部' : mode === 'error' ? '仅错误' : '仅警告'}
            </button>
          ))}
          {onSendToAgent && filtered.length > 0 ? (
            <button
              type="button"
              data-testid="lsp-send-to-agent"
              className="rounded bg-[var(--accent-primary)] px-2 py-0.5 font-medium text-white hover:opacity-90"
              onClick={handleSend}
            >
              发送给 Agent 修复
            </button>
          ) : null}
        </div>
      </header>

      <div className="max-h-48 overflow-y-auto border-t border-[var(--border-subtle)]">
        {filtered.length === 0 ? (
          <div className="px-3 py-4 text-center text-[var(--text-tertiary)]">
            当前暂无 LSP 诊断告警
          </div>
        ) : (
          <ul className="divide-y divide-[var(--border-subtle)]">
            {filtered.map((item, idx) => (
              <li key={`${item.file}:${item.line}:${item.column}:${idx}`}>
                <button
                  type="button"
                  className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                  onClick={() => onOpenLocation?.(item.file, item.line)}
                >
                  <span
                    className={`mt-0.5 shrink-0 font-mono text-[10px] uppercase ${
                      item.severity === 'error'
                        ? 'text-[var(--status-danger)]'
                        : 'text-[var(--status-warning)]'
                    }`}
                  >
                    {item.severity === 'error' ? 'ERR' : 'WRN'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[var(--text-primary)]">{item.message}</div>
                    <div className="font-mono text-[11px] text-[var(--text-tertiary)]">
                      {item.file}:{item.line}:{item.column}
                      {item.code ? ` · ${item.code}` : ''}
                    </div>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
