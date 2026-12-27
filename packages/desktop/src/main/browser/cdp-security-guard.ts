/**
 * @fileoverview 内嵌 CDP 浏览器主进程纵深安全守卫（导航、302 重定向、弹窗与子资源 SSRF 防线）。
 *
 * 前置约束：
 * - 顶层导航与重定向唯一复用 `guardBrowserNavigationUrl`（仅放行本机回环开发端口）；
 * - 子资源请求拦截 `file:`、RFC1918 私网、链路本地与云元数据 IP，防止本机开发页经子资源探测宿主内网。
 */

import type { WebContents } from 'electron';
import {
  type BrowserNavigationGuardResult,
  guardBrowserNavigationUrl,
} from '../../shared/cdp-browser.js';
import { classifyPreviewUrl, isAllowedLoopbackSubframeUrl } from '../../shared/preview-url.js';

/** 被拦截导航事件载荷（严禁包含 query/cookie 原文）。 */
export interface BlockedNavigationInfo {
  readonly reason: string;
  readonly scheme: string;
  readonly source: 'navigate' | 'redirect' | 'window_open' | 'subresource';
}

/**
 * 校验浏览器子资源请求是否命中危险协议、私网段或云元数据 SSRF 地址。
 * 允许本机回环服务与常规公网静态资源（如开发态字体/CDN），硬拦截 `file:`、私网与元数据 IP。
 */
export function isBlockedBrowserSubresourceUrl(
  rawUrl: string,
  hostOrigin?: string,
  blockedOrigins?: readonly (string | null | undefined)[],
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  if (/^(?:data|blob):/i.test(trimmed)) return false;
  const decision = classifyPreviewUrl(trimmed, hostOrigin ? { hostOrigin } : undefined);
  // embed_loopback（本机开发服务）与 open_external（公网非私网 https）允许作为子资源加载；
  // 其余（file:、javascript:、RFC1918、169.254.169.254、宿主自身端口等）一律硬拦截。
  if (/^wss?:/i.test(trimmed) || decision.kind === 'embed_loopback')
    return !isAllowedLoopbackSubframeUrl(trimmed, { hostOrigin, blockedOrigins });
  return decision.kind === 'blocked';
}

/**
 * 在受控 `WebContents` 上挂载顶层导航、302 重定向、弹窗与子资源 SSRF 守卫。
 */
export function installBrowserSecurityGuards(
  contents: WebContents,
  options: {
    readonly hostOrigin?: string;
    readonly daemon?: () => string | null;
    readonly onBlocked: (info: BlockedNavigationInfo) => void;
    readonly onNavigateLoopback?: (normalizedUrl: string) => void;
    readonly onOpenExternal?: (url: string) => void;
  },
): () => void {
  const checkTopLevel = (
    rawUrl: string,
    source: 'navigate' | 'redirect',
  ): BrowserNavigationGuardResult => {
    const verdict = guardBrowserNavigationUrl(rawUrl, options.hostOrigin, [options.daemon?.()]);
    if (!verdict.allowed) {
      options.onBlocked({
        reason: verdict.reason,
        scheme: verdict.scheme,
        source,
      });
    }
    return verdict;
  };

  const onWillNavigate = (event: Electron.Event, url: string) => {
    const verdict = checkTopLevel(url, 'navigate');
    if (!verdict.allowed) {
      event.preventDefault();
    }
  };

  const onWillRedirect = (event: Electron.Event, url: string) => {
    const verdict = checkTopLevel(url, 'redirect');
    if (!verdict.allowed) {
      event.preventDefault();
    }
  };

  contents.on('will-navigate', onWillNavigate);
  contents.on('will-redirect', onWillRedirect);

  contents.setWindowOpenHandler(({ url }) => {
    const verdict = guardBrowserNavigationUrl(url, options.hostOrigin, [options.daemon?.()]);
    if (verdict.allowed) {
      options.onNavigateLoopback?.(verdict.normalizedUrl);
      return { action: 'deny' };
    }
    if (verdict.openExternalUrl) {
      options.onOpenExternal?.(verdict.openExternalUrl);
    } else {
      options.onBlocked({
        reason: verdict.reason,
        scheme: verdict.scheme,
        source: 'window_open',
      });
    }
    return { action: 'deny' };
  });

  contents.session.webRequest.onBeforeRequest((details, callback) => {
    if (
      details.resourceType === 'mainFrame'
        ? !guardBrowserNavigationUrl(details.url, options.hostOrigin, [options.daemon?.()]).allowed
        : isBlockedBrowserSubresourceUrl(details.url, options.hostOrigin, [options.daemon?.()])
    ) {
      let scheme = 'unknown';
      try {
        scheme = new URL(details.url).protocol.replace(/:$/, '').toLowerCase() || 'unknown';
      } catch {
        scheme = 'invalid';
      }
      options.onBlocked({
        reason: '已拦截非法的私网、元数据或本地文件子资源请求',
        scheme,
        source: 'subresource',
      });
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });

  return () => {
    if (!contents.isDestroyed()) {
      contents.removeListener('will-navigate', onWillNavigate);
      contents.removeListener('will-redirect', onWillRedirect);
      contents.session.webRequest.onBeforeRequest(null);
    }
  };
}
