import type { ViewTool, ViewUsage } from '../../../view-model/index.js';
import { redactCommonSecrets } from '../../redaction.js';
import { sanitizeUntrustedOutput } from '../../ui/text-safety.js';
import {
  type ExternalApprovalDecision,
  ExternalHarnessError,
  type ExternalInspectResult,
} from '../types.js';

/** 宿主休眠唤醒导致的墙钟跳变容差（10 秒）；超过此跳变自动顺延看门狗基准时间，避免合盖唤醒误杀活跃会话。 */
export const SLEEP_JUMP_TOLERANCE_MS = 10_000;

/** 轮次取消后等待对端优雅结算的默认宽限期（5 秒）；届满则升级终止子进程。 */
export const DEFAULT_CANCEL_SETTLE_GRACE_MS = 5_000;

/** 单会话工具追踪表软上限，防止长会话或单轮高频工具调用导致内存无界增长。 */
export const MAX_TRACKED_TOOLS = 256;

/** 将任意未知值收窄为普通键值对象（排除 null 与数组）。 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 规范化工具调用 ID，裁剪首尾空白并限制在 256 字符以内，空串回退至 `fallback`。 */
export function clampCallId(raw: string, fallback = 'tool'): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, 256);
}

/** 将未知 token 计数收窄为非负安全整数，非法或非正值返回 0。 */
export function clampUsageCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}

/**
 * 统一解析各外部代理（Claude / Pi / Codex 等）返回的 token 用量结构。
 * 兼容 snake_case 与 camelCase 字段，并合并 cache read/write 计入 `promptTokens`。
 */
export function parseUsage(raw: unknown): ViewUsage | undefined {
  const u = asRecord(raw);
  if (!u) return undefined;
  const input = clampUsageCount(u.input_tokens ?? u.input ?? u.inputTokens ?? u.promptTokens);
  const cacheRead = clampUsageCount(u.cache_read_input_tokens ?? u.cacheRead);
  const cacheWrite = clampUsageCount(u.cache_creation_input_tokens ?? u.cacheWrite);
  const output = clampUsageCount(
    u.output_tokens ?? u.output ?? u.outputTokens ?? u.completionTokens,
  );
  const promptTokens = Math.min(Number.MAX_SAFE_INTEGER, input + cacheRead + cacheWrite);
  const completionTokens = output;
  const explicitTotal = clampUsageCount(u.total_tokens ?? u.totalTokens);
  const totalTokens = Math.max(
    Math.min(Number.MAX_SAFE_INTEGER, promptTokens + completionTokens),
    explicitTotal,
  );
  if (totalTokens <= 0) return undefined;
  return { promptTokens, completionTokens, totalTokens };
}

/**
 * 从工具结果载荷中提取脱敏且安全的展示文本（兼容纯字符串、多段 `{ text }` 数组与结构化对象）。
 */
export function extractToolResultText(
  content: unknown,
  formatFallback?: (value: unknown) => string,
): string | undefined {
  if (typeof content === 'string') {
    return redactCommonSecrets(sanitizeUntrustedOutput(content));
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      const item = asRecord(entry);
      if (typeof item?.text === 'string' && item.text) {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) {
      return redactCommonSecrets(sanitizeUntrustedOutput(parts.join('\n')));
    }
  }
  if (content !== undefined && content !== null) {
    const formatted = formatFallback
      ? formatFallback(content)
      : typeof content === 'object'
        ? JSON.stringify(content, null, 2)
        : String(content);
    if (formatted) {
      return redactCommonSecrets(sanitizeUntrustedOutput(formatted));
    }
  }
  return undefined;
}

/**
 * 将驱动探测阶段捕获的异常统一映射为结构化 `ExternalInspectResult`。
 * `EXTERNAL_ABORTED` 透传重新抛出，不伪装为探测失败。
 */
export function inspectErrorToResult(
  err: unknown,
  options: {
    readonly loginHint?: string;
    readonly installHint?: string;
    readonly loadSupported?: boolean;
  } = {},
): ExternalInspectResult {
  if (err instanceof ExternalHarnessError && err.code === 'EXTERNAL_ABORTED') {
    throw err;
  }
  if (err instanceof ExternalHarnessError) {
    if (err.code === 'EXTERNAL_COMMAND_NOT_FOUND' || err.code === 'EXTERNAL_NODE_NOT_FOUND') {
      return {
        available: false,
        status: 'not_installed',
        loadSupported: false,
        reason: err.message,
        ...(options.installHint ? { installHint: options.installHint } : {}),
      };
    }
    if (err.code === 'EXTERNAL_UNSUPPORTED_SHIM' || err.code === 'EXTERNAL_INVALID_COMMAND') {
      return {
        available: false,
        status: 'invalid_shim',
        loadSupported: false,
        reason: err.message,
        ...(options.installHint ? { installHint: options.installHint } : {}),
      };
    }
    if (err.code === 'EXTERNAL_AUTH_REQUIRED') {
      return {
        available: false,
        status: 'needs_login',
        loadSupported: options.loadSupported ?? false,
        reason: err.message,
        ...((err.loginHint ?? options.loginHint)
          ? { loginHint: err.loginHint ?? options.loginHint }
          : {}),
      };
    }
  }
  return {
    available: false,
    status: 'handshake_failed',
    loadSupported: false,
    reason: err instanceof Error ? redactCommonSecrets(err.message) : String(err),
    ...(options.installHint ? { installHint: options.installHint } : {}),
  };
}

/**
 * 轮次活跃度看门狗与取消宽限计时器。
 *
 * 工程保证：
 * - 内置休眠唤醒跳变补偿（超过 `SLEEP_JUMP_TOLERANCE_MS` 自动顺延）；
 * - 存在待决人工审批时暂停计时（`isPaused` 返回 `true` 时刷新活动时间）；
 * - 统一托管 `cancelGraceTimer`，调用 `dispose()` 保证无条件清理全部定时器，杜绝定时器泄漏。
 */
export class TurnWatchdog {
  private lastActivityAt: number;
  private lastTickAt: number;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private graceTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly options: {
      readonly timeoutMs: number;
      readonly isPaused: () => boolean;
      readonly onTimeout: () => void;
    },
  ) {
    const now = Date.now();
    this.lastActivityAt = now;
    this.lastTickAt = now;
    const checkIntervalMs = Math.max(25, Math.min(2_000, Math.floor(options.timeoutMs / 4)));
    this.intervalTimer = setInterval(() => {
      if (this.disposed) return;
      const current = Date.now();
      const wallJump = current - this.lastTickAt - checkIntervalMs;
      this.lastTickAt = current;
      if (wallJump > SLEEP_JUMP_TOLERANCE_MS) {
        this.lastActivityAt += wallJump;
      }
      if (this.options.isPaused()) {
        this.lastActivityAt = current;
        return;
      }
      if (current - this.lastActivityAt > this.options.timeoutMs) {
        this.dispose();
        this.options.onTimeout();
      }
    }, checkIntervalMs);
    this.intervalTimer.unref?.();
  }

  /** 刷新最近活跃时间（收到任意流式增量或协议事件时调用）。 */
  bump(): void {
    this.lastActivityAt = Date.now();
  }

  /** 启动一次性取消优雅宽限计时器；重复调用幂等，销毁时自动清理。 */
  armCancelGrace(graceMs: number, onExpire: () => void): void {
    if (this.disposed || this.graceTimer !== undefined) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (!this.disposed) {
        onExpire();
      }
    }, graceMs);
    this.graceTimer.unref?.();
  }

  /** 幂等停止看门狗与取消宽限计时器。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.intervalTimer !== undefined) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    if (this.graceTimer !== undefined) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
  }
}

/**
 * 外部代理人工审批门闩：统一管理待决审批请求、一次性结算防重入与批量取消收口。
 */
export class ApprovalGate<TMeta = undefined> {
  private readonly pending = new Map<
    string,
    {
      readonly meta: TMeta;
      readonly onDecision: (decision: ExternalApprovalDecision, silent: boolean) => void;
    }
  >();

  /** 当前待决审批数量。 */
  get size(): number {
    return this.pending.size;
  }

  /** 是否存在未结算的待决审批。 */
  hasPending(): boolean {
    return this.pending.size > 0;
  }

  /**
   * 注册一条待决审批并返回一次性结算回调；多次调用返回的回调仅首次生效。
   */
  register(
    requestId: string,
    meta: TMeta,
    onDecision: (decision: ExternalApprovalDecision, silent: boolean) => void,
  ): (decision: ExternalApprovalDecision) => void {
    this.pending.set(requestId, { meta, onDecision });
    return (decision: ExternalApprovalDecision): void => {
      const entry = this.pending.get(requestId);
      if (!entry) return;
      this.pending.delete(requestId);
      entry.onDecision(decision, false);
    };
  }

  /** 按 `requestId` 主动结算一条待决审批（例如收到对端取消事件）；不存在时返回 `false`。 */
  settle(requestId: string, decision: ExternalApprovalDecision, silent = false): TMeta | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    this.pending.delete(requestId);
    entry.onDecision(decision, silent);
    return entry.meta;
  }

  /** 将全部待决审批统一按 `{ outcome: 'cancelled' }` 结算并清空队列。 */
  settleAllCancelled(silent = false): void {
    for (const [requestId, entry] of [...this.pending]) {
      this.pending.delete(requestId);
      entry.onDecision({ outcome: 'cancelled' }, silent);
    }
  }
}

function isActiveToolStatus(status: ViewTool['status']): boolean {
  return status === 'running';
}

/**
 * 向有界工具追踪表写入条目；超出上限时优先淘汰最早的终态条目，防止长会话内存泄漏。
 */
export function setBoundedTool<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  getStatus: (item: T) => ViewTool['status'],
  maxSize = MAX_TRACKED_TOOLS,
): void {
  if (!map.has(key) && map.size >= maxSize) {
    let evicted = false;
    for (const [k, item] of map) {
      if (!isActiveToolStatus(getStatus(item))) {
        map.delete(k);
        evicted = true;
        if (map.size < maxSize) break;
      }
    }
    if (!evicted && map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

/**
 * 轮次结算后清理已完成的工具追踪条目；若仍有待决审批则跳过清理，保留审批卡片关联状态。
 */
export function pruneCompletedTools<T>(
  map: Map<string, T>,
  getStatus: (item: T) => ViewTool['status'],
  hasPendingApprovals: boolean,
): void {
  if (hasPendingApprovals || map.size === 0) return;
  for (const [key, item] of map) {
    if (!isActiveToolStatus(getStatus(item))) {
      map.delete(key);
    }
  }
}
