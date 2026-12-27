/**
 * @fileoverview 宿主层受控内嵌 CDP 浏览器验证桥接服务（`HostBrowserService`）。
 *
 * 前置约束：
 * - 仅允许对本机回环开发服务（`localhost` / `127.0.0.1` / `[::1]`）发起导航与验证；
 * - 无活跃桌面浏览器桥接时返回明确错误 `BROWSER_UNAVAILABLE`，不静默拉起无头浏览器。
 * 失败边界：
 * - 非法导航目标直接拦截并记录永久审计事件 `browser.navigation_blocked`；
 * - 所有观测与交互动作均记录 `browser.action_executed` 审计日志（不含 Cookie/Token/裸路径）。
 */

import { type EventLogger, digestLogPath } from '@kiturone/kapibala';

/** 宿主层看到的浏览器诊断摘要。 */
export interface HostBrowserDiagnostics {
  readonly console: ReadonlyArray<{
    readonly level: 'log' | 'info' | 'warn' | 'error' | 'debug';
    readonly text: string;
    readonly timestamp: number;
  }>;
  readonly network: ReadonlyArray<{
    readonly method: string;
    readonly url: string;
    readonly status?: number;
    readonly ok: boolean;
    readonly durationMs?: number;
    readonly errorText?: string;
  }>;
}

/** 宿主层看到的浏览器状态摘要。 */
export interface HostBrowserState {
  readonly open: boolean;
  readonly url: string;
  readonly title: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly networkErrorCount: number;
}

/** 受控浏览器页面交互指令（仅作用于当前回环预览实例）。 */
export interface HostBrowserInteractAction {
  readonly kind: 'click' | 'fill' | 'press';
  readonly selector: string;
  readonly value?: string;
}

/** 由桌面端注入的可选底层浏览器桥接接口。 */
export interface HostBrowserBridge {
  getState(): Promise<HostBrowserState>;
  getDiagnostics(): Promise<HostBrowserDiagnostics>;
  captureScreenshot(): Promise<{
    readonly dataUrl: string;
    readonly width: number;
    readonly height: number;
  } | null>;
  navigate(url: string): Promise<HostBrowserState>;
  interact?(
    action: HostBrowserInteractAction,
  ): Promise<{ readonly ok: boolean; readonly summary: string }>;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Chromium / Fetch 禁止访问的高危传统服务端口子集（与 desktop `preview-url.ts` 口径一致）。 */
const RESTRICTED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

function matchesHostOriginPort(port: number, hostOrigin?: string): boolean {
  if (!hostOrigin) return false;
  try {
    const u = new URL(hostOrigin);
    const h = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (!LOOPBACK_HOSTS.has(h)) return false;
    const p = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return p === port;
  } catch {
    return false;
  }
}

/** 校验目标 URL 是否为允许的本机回环 HTTP 地址（排除受限端口与宿主自身端口）。 */
export function isLoopbackBrowserTarget(
  rawUrl: string,
  options?: { readonly hostOrigin?: string },
): {
  readonly ok: boolean;
  readonly scheme: string;
  readonly originDigest: string;
} {
  try {
    const parsed = new URL(rawUrl.trim());
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    const port = parsed.port ? Number(parsed.port) : Number.NaN;
    const portValid =
      Number.isInteger(port) &&
      port >= 1 &&
      port <= 65535 &&
      !RESTRICTED_PORTS.has(port) &&
      !matchesHostOriginPort(port, options?.hostOrigin);
    const ok =
      (scheme === 'http' || scheme === 'https') &&
      LOOPBACK_HOSTS.has(host) &&
      !parsed.username &&
      !parsed.password &&
      portValid;
    return {
      ok,
      scheme,
      originDigest: digestLogPath(parsed.origin),
    };
  } catch {
    return {
      ok: false,
      scheme: 'invalid',
      originDigest: digestLogPath('invalid'),
    };
  }
}

/**
 * 宿主层受控内嵌浏览器服务：统一鉴权回环目标、桥接只读观测与交互，并写入脱敏审计日志。
 */
export class HostBrowserService {
  private readonly bridge?: HostBrowserBridge;
  private readonly logger?: EventLogger;
  private readonly hostOrigin?: string;

  constructor(options?: {
    readonly bridge?: HostBrowserBridge;
    readonly logger?: EventLogger;
    readonly hostOrigin?: string;
  }) {
    this.bridge = options?.bridge;
    this.logger = options?.logger;
    this.hostOrigin = options?.hostOrigin;
  }

  /** 是否存在可用的桌面内嵌 CDP 浏览器桥接。 */
  isAvailable(): boolean {
    return Boolean(this.bridge);
  }

  /** 读取当前页面状态（只读）。 */
  async getState(sessionId = 'host'): Promise<HostBrowserState> {
    const bridge = this.requireBridge();
    const state = await bridge.getState();
    this.recordAction(sessionId, 'snapshot', state.url, true);
    return state;
  }

  /** 读取当前脱敏 Console 与 Network 诊断摘要（只读）。 */
  async getDiagnostics(sessionId = 'host'): Promise<HostBrowserDiagnostics> {
    const bridge = this.requireBridge();
    const diag = await bridge.getDiagnostics();
    this.recordAction(sessionId, 'diagnostics', 'loopback', true, {
      consoleCount: diag.console.length,
      networkCount: diag.network.length,
    });
    return diag;
  }

  /** 截取当前回环页面 PNG 截图（只读）。 */
  async captureScreenshot(sessionId = 'host') {
    const bridge = this.requireBridge();
    const shot = await bridge.captureScreenshot();
    this.recordAction(sessionId, 'screenshot', 'loopback', Boolean(shot));
    return shot;
  }

  /** 在当前内嵌浏览器导航至指定本机回环 URL；非回环目标一律硬拦截并落审计。 */
  async navigate(url: string, sessionId = 'host'): Promise<HostBrowserState> {
    const check = isLoopbackBrowserTarget(url, { hostOrigin: this.hostOrigin });
    if (!check.ok) {
      void this.logger
        ?.recordAudit({
          level: 'warn',
          domain: 'host.browser',
          event: 'browser.navigation_blocked',
          sessionId,
          fields: {
            scheme: check.scheme,
            originDigest: check.originDigest,
          },
        })
        .catch(() => {});
      throw new Error('BROWSER_NAVIGATION_BLOCKED: 仅允许导航至显式端口的本机回环开发地址');
    }
    const bridge = this.requireBridge();
    const state = await bridge.navigate(url.trim());
    this.recordAction(sessionId, 'navigate', url.trim(), true);
    return state;
  }

  /** 在当前回环预览页执行受控交互（click / fill / press）并写审计日志。 */
  async interact(
    action: HostBrowserInteractAction,
    sessionId = 'host',
  ): Promise<{ readonly ok: boolean; readonly summary: string }> {
    const bridge = this.requireBridge();
    if (!bridge.interact) {
      throw new Error('BROWSER_INTERACT_UNSUPPORTED: 当前浏览器桥接未启用交互执行');
    }
    const res = await bridge.interact(action);
    this.recordAction(sessionId, `interact:${action.kind}`, 'loopback', res.ok);
    return res;
  }

  private requireBridge(): HostBrowserBridge {
    if (!this.bridge) {
      throw new Error('BROWSER_UNAVAILABLE: 当前无活跃的桌面内嵌 CDP 浏览器实例');
    }
    return this.bridge;
  }

  private recordAction(
    sessionId: string,
    browserAction: string,
    urlOrOrigin: string,
    ok: boolean,
    extra?: Record<string, number>,
  ): void {
    void this.logger
      ?.recordAudit({
        level: 'info',
        domain: 'host.browser',
        event: 'browser.action_executed',
        sessionId,
        fields: {
          browserAction,
          originDigest: digestLogPath(urlOrOrigin || 'empty'),
          ok,
          ...extra,
        },
      })
      .catch(() => {});
  }
}
