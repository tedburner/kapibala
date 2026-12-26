/**
 * @fileoverview 内嵌 CDP 浏览器面板共享契约、视口预设、准入裁决与脱敏裁剪（零 Node 依赖）。
 *
 * 前置约束：
 * - 导航准入唯一复用 `classifyPreviewUrl`（仅允许本机回环开发端口 `embed_loopback`）；
 * - 控制台与网络条目在进入渲染层或回传 Agent 前必须经本模块脱敏并截断。
 */

import { classifyPreviewUrl, isAllowedLoopbackSubframeUrl } from './preview-url.js';

/** 内嵌 CDP 浏览器主进程与预加载共用的 IPC 通道常量（位于 `shared/` 避免跨进程边界导入）。 */
export const BROWSER_IPC = {
  open: 'kapibala:browser:open',
  navigate: 'kapibala:browser:navigate',
  reload: 'kapibala:browser:reload',
  goBack: 'kapibala:browser:goBack',
  goForward: 'kapibala:browser:goForward',
  setBounds: 'kapibala:browser:setBounds',
  setViewport: 'kapibala:browser:setViewport',
  captureScreenshot: 'kapibala:browser:captureScreenshot',
  pickElement: 'kapibala:browser:pickElement',
  cancelPickElement: 'kapibala:browser:cancelPickElement',
  getState: 'kapibala:browser:getState',
  getDiagnostics: 'kapibala:browser:getDiagnostics',
  clearDiagnostics: 'kapibala:browser:clearDiagnostics',
  close: 'kapibala:browser:close',
  stateChanged: 'kapibala:browser:stateChanged',
  diagnosticsChanged: 'kapibala:browser:diagnosticsChanged',
} as const;

/** 浏览器面板支持的响应式视口预设。 */
export type BrowserViewportPreset = 'responsive' | 'desktop' | 'tablet' | 'mobile';

/** 视口预设对应的固定逻辑像素尺寸；`responsive` 表示自适应容器大小。 */
export const BROWSER_VIEWPORT_DIMENSIONS: Readonly<
  Record<
    Exclude<BrowserViewportPreset, 'responsive'>,
    { readonly width: number; readonly height: number }
  >
> = {
  desktop: { width: 1280, height: 800 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
};

/** 渲染层同步给 Main `WebContentsView` 的窗口坐标系矩形与可见性。 */
export interface BrowserBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly visible: boolean;
}

/** 单条脱敏后的控制台日志或未捕获异常。 */
export interface BrowserConsoleEntry {
  readonly id: string;
  readonly level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  readonly text: string;
  readonly timestamp: number;
  readonly url?: string;
  readonly lineNumber?: number;
}

/** 单条脱敏后的网络请求摘要（不含请求/响应敏感头与凭据）。 */
export interface BrowserNetworkEntry {
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly ok: boolean;
  readonly durationMs?: number;
  readonly errorText?: string;
  readonly timestamp: number;
}

/** 内嵌 CDP 浏览器当前状态快照。 */
export interface BrowserStateSnapshot {
  readonly open: boolean;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly viewport: BrowserViewportPreset;
  readonly blockedReason?: string;
  readonly externalUrl?: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly networkErrorCount: number;
}

/** 诊断抽屉一次性读取的脱敏快照。 */
export interface BrowserDiagnosticsSnapshot {
  readonly console: readonly BrowserConsoleEntry[];
  readonly network: readonly BrowserNetworkEntry[];
}

/** CDP 浏览器导航安全裁决结果。 */
export type BrowserNavigationGuardResult =
  | { readonly allowed: true; readonly normalizedUrl: string; readonly port: number }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly scheme: string;
      readonly openExternalUrl?: string;
    };

/** 单条控制台文本最大保留字符数。 */
export const MAX_BROWSER_CONSOLE_TEXT_CHARS = 2_048;

/** 控制台与网络环形缓冲最大保留条目数。 */
export const MAX_BROWSER_RING_ENTRIES = 200;

const SENSITIVE_TEXT_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /["']?\b(?:Authorization|Cookie|Set-Cookie|X-Api-Key)["']?\s*[:=]\s*[^\r\n]+/gi,
  /\b(?:sk|rk|pk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g,
  /["']?\b(?:password|passwd|secret|(?:access[_-]?|refresh[_-]?|id[_-]?)?token|api[_-]?key|session[_-]?id)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi,
];

/**
 * 脱敏并裁剪来自页面控制台或网络错误的自由文本，防止 Token/Cookie/密码进入日志或模型上下文。
 */
export function redactBrowserText(raw: string, maxChars = MAX_BROWSER_CONSOLE_TEXT_CHARS): string {
  let clean = raw.replace(/\b(https?|wss?):\/\/[^\s"'<>]+/gi, (url) =>
    url.split(/[?#]/, 1)[0]!.replace(/\/\/[^/]*@/, '//'),
  );
  for (const pattern of SENSITIVE_TEXT_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  const trimmed = clean.replace(/\r\n/g, '\n').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

/**
 * 脱敏 URL 用于控制台/网络面板展示：去除 userinfo 与敏感 query 参数值。
 */
export function sanitizeBrowserUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    parsed.username = '';
    parsed.password = '';
    for (const key of [...parsed.searchParams.keys()]) {
      parsed.searchParams.set(key, 'REDACTED');
    }
    return parsed.toString().slice(0, 1_024);
  } catch {
    return redactBrowserText(rawUrl, 512);
  }
}

/**
 * 内嵌 CDP 浏览器导航安全守卫：唯一复用 `classifyPreviewUrl`，仅放行本机回环开发端口。
 *
 * 失败边界：公网 HTTPS 返回 `allowed: false` 并附 `openExternalUrl` 供用户显式在系统浏览器打开；
 * 私网段、云元数据 IP、非回环地址及危险协议一律硬拦截。
 */
export function guardBrowserNavigationUrl(
  rawUrl: string,
  hostOrigin?: string,
  blockedOrigins?: readonly (string | null | undefined)[],
): BrowserNavigationGuardResult {
  const decision = classifyPreviewUrl(rawUrl, hostOrigin ? { hostOrigin } : undefined);
  if (decision.kind === 'embed_loopback') {
    if (!isAllowedLoopbackSubframeUrl(rawUrl, { hostOrigin, blockedOrigins }))
      return { allowed: false, scheme: 'http', reason: '禁止访问宿主保留端口' };
    return {
      allowed: true,
      normalizedUrl: decision.normalizedUrl,
      port: decision.port,
    };
  }
  let scheme = 'unknown';
  try {
    scheme = new URL(rawUrl.trim()).protocol.replace(/:$/, '').toLowerCase() || 'unknown';
  } catch {
    scheme = 'invalid';
  }
  if (decision.kind === 'open_external') {
    return {
      allowed: false,
      reason: decision.reason,
      scheme,
      openExternalUrl: decision.normalizedUrl,
    };
  }
  return {
    allowed: false,
    reason: decision.reason,
    scheme,
  };
}

/** 将最近的控制台报错与失败网络请求格式化为紧凑可发送给 Agent 的文本摘要。 */
export function formatBrowserIssuesForAgent(diagnostics: BrowserDiagnosticsSnapshot): string {
  const consoleErrors = diagnostics.console.filter((c) => c.level === 'error').slice(-10);
  const netErrors = diagnostics.network.filter((n) => !n.ok).slice(-10);
  const lines: string[] = ['[内嵌浏览器诊断摘要]'];
  if (consoleErrors.length > 0) {
    lines.push('Console 错误：');
    for (const err of consoleErrors) {
      const loc = err.url ? ` (${err.url}${err.lineNumber ? `:${err.lineNumber}` : ''})` : '';
      lines.push(`- ${err.text}${loc}`);
    }
  }
  if (netErrors.length > 0) {
    lines.push('失败网络请求：');
    for (const req of netErrors) {
      const status =
        req.status !== undefined
          ? `${req.status} ${req.statusText ?? ''}`.trim()
          : (req.errorText ?? 'FAILED');
      lines.push(`- ${req.method} ${req.url} -> ${status}`);
    }
  }
  return redactBrowserText(lines.join('\n'), 16384);
}
