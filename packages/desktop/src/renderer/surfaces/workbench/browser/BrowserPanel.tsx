/**
 * @fileoverview 内嵌 CDP 浏览器面板主容器（承载原生 `WebContentsView` 几何锚点、工具栏与诊断抽屉）。
 */

import { useEffect, useRef, useState } from 'react';
import { formatPickedElementForComposer } from '../../../../shared/preview-picker.js';
import { useSessionStore } from '../../../stores/index.js';
import { EmptyState } from '../../../ui/index.js';
import { BrowserDiagnosticsDrawer } from './BrowserDiagnosticsDrawer.js';
import { BrowserToolbar } from './BrowserToolbar.js';
import { useBrowserPanel } from './useBrowserPanel.js';

/** `BrowserPanel` 入参契约。 */
export interface BrowserPanelProps {
  readonly active: boolean;
  readonly initialUrl?: string;
  readonly draftScope?: string;
  readonly onReport?: (message: string) => void;
  readonly onExitCdpMode?: () => void;
}

/**
 * 本机回环 URL 预览出口：默认使用轻量受控 iframe（保持零回归与低开销），
 * 桌面端存在原生 CDP 桥接时提供一键切换至「CDP 调试浏览器」(`WebContentsView` + CDP) 的入口。
 */
export function LoopbackPreviewFrame(props: {
  readonly url: string;
  readonly reloadNonce: number;
  readonly title: string;
  readonly draftScope?: string;
  readonly onReport?: (message: string) => void;
}) {
  const [cdpMode, setCdpMode] = useState(false);
  const hasCdpBridge = typeof window !== 'undefined' && Boolean(window.kapibala?.browser);

  if (cdpMode && hasCdpBridge) {
    return (
      <BrowserPanel
        key={props.draftScope}
        active
        initialUrl={props.url}
        draftScope={props.draftScope}
        onReport={props.onReport}
        onExitCdpMode={() => setCdpMode(false)}
      />
    );
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {hasCdpBridge ? (
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2 py-1 text-xs">
          <span className="truncate text-[var(--text-secondary)]">轻量回环预览</span>
          <button
            type="button"
            className="rounded border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            data-testid="toggle-cdp-browser-mode"
            onClick={() => setCdpMode(true)}
          >
            打开 CDP 调试浏览器
          </button>
        </div>
      ) : null}
      <iframe
        key={`${props.url}:${props.reloadNonce}`}
        title={props.title}
        src={props.url}
        sandbox="allow-scripts allow-forms allow-same-origin"
        referrerPolicy="no-referrer"
        className="kpbl-preview-iframe"
      />
    </div>
  );
}

/**
 * 右侧工作台内嵌 CDP 浏览器面板：
 * 仅允许加载本机回环开发端口（`localhost` / `127.0.0.1` / `[::1]`），支持实时 Console/Network 诊断、
 * 响应式视口仿真、元素拾取与截图回传。
 */
export function BrowserPanel({
  active,
  initialUrl,
  draftScope,
  onReport,
  onExitCdpMode,
}: BrowserPanelProps) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const browser = useBrowserPanel(anchorRef, active, draftScope);

  useEffect(() => {
    if (active && initialUrl && !browser.state.open) {
      void browser.openUrl(initialUrl);
    }
  }, [active, browser.openUrl, browser.state.open, initialUrl]);

  const appendToDraft = (snippet: string) => {
    if (!draftScope) return;
    const store = useSessionStore.getState();
    const cur = store.draftsByKey[draftScope] ?? '';
    store.setDraft(draftScope, cur.trim() ? `${cur.trim()}\n\n${snippet}` : snippet);
  };

  const handlePickElement = async () => {
    const picked = await browser.pickElement();
    if (!picked) return;
    appendToDraft(formatPickedElementForComposer(picked));
    onReport?.(`已拾取元素 ${picked.selector} 并插入输入框`);
  };

  const handleCaptureScreenshot = async () => {
    const shot = await browser.captureScreenshot();
    if (!shot) {
      onReport?.('当前浏览器视图不可截图');
      return;
    }
    const base64 = shot.dataUrl.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    const stageBlob = typeof window !== 'undefined' ? window.kapibala?.media?.stageBlob : undefined;
    if (draftScope && stageBlob && base64) {
      try {
        const attachment = await stageBlob({
          base64,
          name: `browser-${Date.now()}.png`,
        });
        useSessionStore.getState().addImageAttachment(draftScope, {
          attachment,
          previewUrl: shot.dataUrl,
        });
        onReport?.(`已截取页面（${shot.width}×${shot.height}）并插入输入框`);
        return;
      } catch {
        // 降级提示尺寸，不阻断交互
      }
    }
    onReport?.(`已截取页面画面（${shot.width}×${shot.height}）`);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="cdp-browser-panel">
      {browser.state.externalUrl ? (
        <button
          type="button"
          onClick={() => void window.kapibala.app.openExternal(browser.state.externalUrl!)}
        >
          在系统浏览器打开 {new URL(browser.state.externalUrl).host}
        </button>
      ) : null}
      <BrowserToolbar
        state={browser.state}
        picking={browser.picking}
        drawerOpen={drawerOpen}
        onNavigate={(url) => void browser.openUrl(url)}
        onReload={() => void browser.reload()}
        onGoBack={() => void browser.goBack()}
        onGoForward={() => void browser.goForward()}
        onViewportChange={(vp) => void browser.setViewport(vp)}
        onPickElement={() => void handlePickElement()}
        onCaptureScreenshot={() => void handleCaptureScreenshot()}
        onToggleDrawer={() => setDrawerOpen((v) => !v)}
        onClose={() => {
          void browser.close();
          onExitCdpMode?.();
        }}
      />

      {browser.state.blockedReason ? (
        <div
          className="border-b border-[var(--border-subtle)] bg-[var(--danger-subtle)] px-3 py-2 text-xs text-[var(--danger-text)]"
          role="alert"
        >
          {browser.state.blockedReason}
        </div>
      ) : null}

      <div ref={anchorRef} className="relative min-h-0 flex-1 bg-[var(--surface-canvas)]">
        {!browser.state.open ? (
          <EmptyState
            title="内嵌 CDP 调试浏览器"
            description="在上方地址栏输入本机回环开发服务地址（如 http://localhost:5173）即可开启实时 Console、Network、元素拾取与视口调试。"
          />
        ) : null}
      </div>

      {drawerOpen ? (
        <BrowserDiagnosticsDrawer
          diagnostics={browser.diagnostics}
          onClear={() => void browser.clearDiagnostics()}
          onSendErrorsToAgent={
            draftScope
              ? (summary) => {
                  appendToDraft(summary);
                  onReport?.('已将浏览器报错摘要插入输入框');
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
