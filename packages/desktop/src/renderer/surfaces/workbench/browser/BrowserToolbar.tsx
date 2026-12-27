/**
 * @fileoverview 内嵌 CDP 浏览器顶部工具栏（导航、地址栏、视口预设、元素拾取、截图与诊断抽屉开关）。
 */

import { type FormEvent, useEffect, useState } from 'react';
import type {
  BrowserStateSnapshot,
  BrowserViewportPreset,
} from '../../../../shared/cdp-browser.js';
import { Badge, IconButton, Segmented, TextField } from '../../../ui/index.js';

/** `BrowserToolbar` 入参契约。 */
export interface BrowserToolbarProps {
  readonly state: BrowserStateSnapshot;
  readonly picking: boolean;
  readonly drawerOpen: boolean;
  readonly onNavigate: (url: string) => void;
  readonly onReload: () => void;
  readonly onGoBack: () => void;
  readonly onGoForward: () => void;
  readonly onViewportChange: (viewport: BrowserViewportPreset) => void;
  readonly onPickElement: () => void;
  readonly onCaptureScreenshot: () => void;
  readonly onToggleDrawer: () => void;
  readonly onClose: () => void;
}

/** 渲染内嵌 CDP 浏览器面板控制条。 */
export function BrowserToolbar(props: BrowserToolbarProps) {
  const { state } = props;
  const [urlDraft, setUrlDraft] = useState(state.url || 'http://localhost:5173');

  useEffect(() => {
    if (state.url) setUrlDraft(state.url);
  }, [state.url]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = urlDraft.trim();
    if (trimmed) props.onNavigate(trimmed);
  };

  const totalIssues = state.errorCount + state.networkErrorCount;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2 py-1.5"
      data-testid="cdp-browser-toolbar"
    >
      <div className="flex items-center gap-0.5">
        <IconButton
          icon="arrow-left"
          size="sm"
          aria-label="后退"
          disabled={!state.canGoBack}
          onClick={props.onGoBack}
        />
        <IconButton
          icon="arrow-right"
          size="sm"
          aria-label="前进"
          disabled={!state.canGoForward}
          onClick={props.onGoForward}
        />
        <IconButton
          icon="arrow-clockwise"
          size="sm"
          aria-label="刷新页面"
          disabled={!state.open}
          onClick={props.onReload}
        />
      </div>

      <form className="min-w-[180px] flex-1" onSubmit={handleSubmit}>
        <TextField
          aria-label="回环开发服务地址"
          value={urlDraft}
          placeholder="http://localhost:5173"
          onChange={(e) => setUrlDraft(e.target.value)}
        />
      </form>

      <Segmented<BrowserViewportPreset>
        aria-label="视口预设"
        value={state.viewport}
        options={[
          { value: 'responsive', label: '自适应' },
          { value: 'desktop', label: '桌面' },
          { value: 'tablet', label: '平板' },
          { value: 'mobile', label: '手机' },
        ]}
        onValueChange={props.onViewportChange}
      />

      <div className="flex items-center gap-1">
        <IconButton
          icon="hand"
          size="sm"
          active={props.picking}
          aria-label="拾取页面元素"
          disabled={!state.open}
          onClick={props.onPickElement}
        />
        <IconButton
          icon="image"
          size="sm"
          aria-label="截图插入输入框"
          disabled={!state.open}
          onClick={props.onCaptureScreenshot}
        />
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          onClick={props.onToggleDrawer}
          aria-expanded={props.drawerOpen}
          data-testid="cdp-browser-diagnostics-toggle"
        >
          <span>诊断</span>
          {totalIssues > 0 ? <Badge tone="danger">{totalIssues}</Badge> : null}
        </button>
        {state.open ? (
          <IconButton icon="x" size="sm" aria-label="关闭内嵌浏览器" onClick={props.onClose} />
        ) : null}
      </div>
    </div>
  );
}
