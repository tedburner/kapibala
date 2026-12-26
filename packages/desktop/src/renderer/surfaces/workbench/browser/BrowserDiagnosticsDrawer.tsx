/**
 * @fileoverview 内嵌 CDP 浏览器底部 Console / Network 实时诊断抽屉。
 */

import { useState } from 'react';
import {
  type BrowserDiagnosticsSnapshot,
  formatBrowserIssuesForAgent,
} from '../../../../shared/cdp-browser.js';
import { Badge, Button, Segmented } from '../../../ui/index.js';

export { formatBrowserIssuesForAgent };

type DrawerTab = 'console' | 'network';

/** `BrowserDiagnosticsDrawer` 入参契约。 */
export interface BrowserDiagnosticsDrawerProps {
  readonly diagnostics: BrowserDiagnosticsSnapshot;
  readonly onClear: () => void;
  readonly onSendErrorsToAgent?: (summary: string) => void;
}

/** 渲染脱敏后的 Console 与 Network 实时诊断抽屉。 */
export function BrowserDiagnosticsDrawer({
  diagnostics,
  onClear,
  onSendErrorsToAgent,
}: BrowserDiagnosticsDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>('console');
  const hasIssues =
    diagnostics.console.some((c) => c.level === 'error') || diagnostics.network.some((n) => !n.ok);

  return (
    <div
      className="flex h-48 flex-col border-t border-[var(--border-subtle)] bg-[var(--surface-panel)]"
      data-testid="cdp-browser-diagnostics-drawer"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-2 py-1">
        <Segmented<DrawerTab>
          aria-label="诊断面板切换"
          value={tab}
          options={[
            { value: 'console', label: `Console (${diagnostics.console.length})` },
            { value: 'network', label: `Network (${diagnostics.network.length})` },
          ]}
          onValueChange={setTab}
        />
        <div className="flex items-center gap-1.5">
          {onSendErrorsToAgent && hasIssues ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onSendErrorsToAgent(formatBrowserIssuesForAgent(diagnostics))}
            >
              发送报错给 Agent
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={onClear}>
            清空
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1 font-mono text-xs">
        {tab === 'console' ? (
          diagnostics.console.length === 0 ? (
            <div className="py-4 text-center text-[var(--text-tertiary)]">暂无 Console 输出</div>
          ) : (
            diagnostics.console.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start gap-2 border-b border-[var(--border-subtle)]/50 py-1"
              >
                <Badge
                  tone={
                    entry.level === 'error'
                      ? 'danger'
                      : entry.level === 'warn'
                        ? 'warning'
                        : 'neutral'
                  }
                >
                  {entry.level}
                </Badge>
                <span className="min-w-0 flex-1 break-words text-[var(--text-primary)]">
                  {entry.text}
                </span>
              </div>
            ))
          )
        ) : diagnostics.network.length === 0 ? (
          <div className="py-4 text-center text-[var(--text-tertiary)]">暂无 Network 请求</div>
        ) : (
          diagnostics.network.map((req) => (
            <div
              key={req.id}
              className="flex items-center gap-2 border-b border-[var(--border-subtle)]/50 py-1"
            >
              <Badge tone={req.ok ? 'success' : 'danger'}>{req.status ?? 'ERR'}</Badge>
              <span className="font-semibold text-[var(--text-secondary)]">{req.method}</span>
              <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{req.url}</span>
              {req.durationMs !== undefined ? (
                <span className="text-[var(--text-tertiary)]">{req.durationMs}ms</span>
              ) : null}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
