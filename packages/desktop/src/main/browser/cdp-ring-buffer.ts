/**
 * @fileoverview 内嵌 CDP 浏览器 Console / Network 有界脱敏环形缓冲区（零 Electron 依赖）。
 *
 * 设计取舍：
 * - 单缓冲区严格封顶 200 条，防止长跑开发服务页面刷屏导致主进程内存增长；
 * - 所有文本与 URL 在入队前经过 `redactBrowserText` 与 `sanitizeBrowserUrlForDisplay` 脱敏。
 */

import {
  type BrowserConsoleEntry,
  type BrowserDiagnosticsSnapshot,
  type BrowserNetworkEntry,
  MAX_BROWSER_RING_ENTRIES,
  redactBrowserText,
  sanitizeBrowserUrlForDisplay,
} from '../../shared/cdp-browser.js';

/** 供测试或主进程复用的有界 CDP 诊断环形缓冲区。 */
export class CdpDiagnosticsBuffer {
  private readonly maxEntries: number;
  private consoleEntries: BrowserConsoleEntry[] = [];
  private networkEntries: BrowserNetworkEntry[] = [];
  private readonly pendingRequests = new Map<
    string,
    { readonly method: string; readonly url: string; readonly startedAt: number }
  >();
  private seq = 0;

  constructor(maxEntries = MAX_BROWSER_RING_ENTRIES) {
    this.maxEntries = Math.max(10, maxEntries);
  }

  /** 追加一条控制台日志或未捕获异常。 */
  pushConsole(entry: {
    readonly level: BrowserConsoleEntry['level'];
    readonly text: string;
    readonly url?: string;
    readonly lineNumber?: number;
    readonly timestamp?: number;
  }): BrowserConsoleEntry {
    const item: BrowserConsoleEntry = {
      id: `c-${++this.seq}`,
      level: entry.level,
      text: redactBrowserText(entry.text),
      timestamp: entry.timestamp ?? Date.now(),
      ...(entry.url ? { url: sanitizeBrowserUrlForDisplay(entry.url) } : {}),
      ...(typeof entry.lineNumber === 'number' && Number.isFinite(entry.lineNumber)
        ? { lineNumber: entry.lineNumber }
        : {}),
    };
    this.consoleEntries.push(item);
    if (this.consoleEntries.length > this.maxEntries) {
      this.consoleEntries = this.consoleEntries.slice(-this.maxEntries);
    }
    return item;
  }

  /** 记录网络请求发起（用于后续配对响应或失败计算耗时）。 */
  recordRequestStart(requestId: string, method: string, rawUrl: string, now = Date.now()): void {
    if (this.pendingRequests.size > this.maxEntries * 2) {
      const oldestKey = this.pendingRequests.keys().next().value;
      if (oldestKey) this.pendingRequests.delete(oldestKey);
    }
    this.pendingRequests.set(requestId, {
      method: method.toUpperCase().slice(0, 16),
      url: sanitizeBrowserUrlForDisplay(rawUrl),
      startedAt: now,
    });
  }

  /** 记录网络响应完成并写入环形缓冲。 */
  recordResponse(
    requestId: string,
    status: number,
    statusText: string,
    fallbackUrl?: string,
    now = Date.now(),
  ): BrowserNetworkEntry {
    const pending = this.pendingRequests.get(requestId);
    this.pendingRequests.delete(requestId);
    const entry: BrowserNetworkEntry = {
      id: `n-${++this.seq}`,
      method: pending?.method ?? 'GET',
      url: pending?.url ?? sanitizeBrowserUrlForDisplay(fallbackUrl ?? ''),
      status,
      statusText: redactBrowserText(statusText, 128),
      ok: status >= 200 && status < 400,
      durationMs: pending ? Math.max(0, now - pending.startedAt) : undefined,
      timestamp: now,
    };
    this.appendNetwork(entry);
    return entry;
  }

  /** 记录网络请求失败（DNS/连接拒绝/CORS/取消）。 */
  recordFailure(requestId: string, errorText: string, now = Date.now()): BrowserNetworkEntry {
    const pending = this.pendingRequests.get(requestId);
    this.pendingRequests.delete(requestId);
    const entry: BrowserNetworkEntry = {
      id: `n-${++this.seq}`,
      method: pending?.method ?? 'GET',
      url: pending?.url ?? '',
      ok: false,
      durationMs: pending ? Math.max(0, now - pending.startedAt) : undefined,
      errorText: redactBrowserText(errorText, 256),
      timestamp: now,
    };
    this.appendNetwork(entry);
    return entry;
  }

  /** 获取当前不可变诊断快照。 */
  snapshot(): BrowserDiagnosticsSnapshot {
    return {
      console: [...this.consoleEntries],
      network: [...this.networkEntries],
    };
  }

  /** 汇总错误与警告角标计数。 */
  counts(): {
    readonly errorCount: number;
    readonly warningCount: number;
    readonly networkErrorCount: number;
  } {
    let errorCount = 0;
    let warningCount = 0;
    for (const item of this.consoleEntries) {
      if (item.level === 'error') errorCount += 1;
      else if (item.level === 'warn') warningCount += 1;
    }
    let networkErrorCount = 0;
    for (const item of this.networkEntries) {
      if (!item.ok) networkErrorCount += 1;
    }
    return { errorCount, warningCount, networkErrorCount };
  }

  /** 清空所有已采集的诊断条目。 */
  clear(): void {
    this.consoleEntries = [];
    this.networkEntries = [];
    this.pendingRequests.clear();
  }

  private appendNetwork(entry: BrowserNetworkEntry): void {
    this.networkEntries.push(entry);
    if (this.networkEntries.length > this.maxEntries) {
      this.networkEntries = this.networkEntries.slice(-this.maxEntries);
    }
  }
}
