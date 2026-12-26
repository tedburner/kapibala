/**
 * @fileoverview 流式增量 Leading + Trailing 合流器（借鉴 Paseo `AgentStreamCoalescer`）。
 *
 * 设计取舍：
 * - 空闲后的首帧立即同步 flush（首字零延迟），后续突发增量按 `windowMs`（默认 60ms）合流批量提交；
 * - 回合结束前调用 `flushNow()` 强制排空队列，防止回合终态先于尾字落屏导致二次跳动；
 * - 零 Node/DOM 依赖，支持注入自定义调度器以实现确定性零 `sleep` 单测。
 */

/** 默认流式合流窗口（毫秒）。 */
export const DEFAULT_STREAM_COALESCE_MS = 60;

/** 流式合流器配置项。 */
export interface StreamCoalescerOptions<T> {
  readonly windowMs?: number;
  readonly onFlush: (batch: readonly T[]) => void;
  readonly scheduleTimer?: (cb: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/**
 * Leading + Trailing 流式合流器：平抑高频流式突发，同时保持首字即时响应与回合边界同步排空。
 */
export class StreamCoalescer<T> {
  private readonly windowMs: number;
  private readonly onFlush: (batch: readonly T[]) => void;
  private readonly scheduleTimer: (cb: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private pending: T[] = [];
  private timerHandle: unknown = null;
  private inCooldown = false;
  private disposed = false;

  constructor(options: StreamCoalescerOptions<T>) {
    this.windowMs = Math.max(0, options.windowMs ?? DEFAULT_STREAM_COALESCE_MS);
    this.onFlush = options.onFlush;
    this.scheduleTimer = options.scheduleTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** 推入一条流式增量：空闲时立即 leading flush，冷却窗口内暂存等待 trailing 合并提交。 */
  push(item: T): void {
    if (this.disposed) return;
    if (!this.inCooldown) {
      this.inCooldown = true;
      this.onFlush([item]);
      this.armTimer();
      return;
    }
    this.pending.push(item);
    if (this.timerHandle === null) {
      this.armTimer();
    }
  }

  /** 在回合结束或视图切换前同步排空所有暂存增量，保证终态完整落屏。 */
  flushNow(): void {
    if (this.disposed) return;
    if (this.timerHandle !== null) {
      this.clearTimer(this.timerHandle);
      this.timerHandle = null;
    }
    this.inCooldown = false;
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    this.onFlush(batch);
  }

  /** 销毁合流器并取消未触发定时器。 */
  dispose(): void {
    this.disposed = true;
    if (this.timerHandle !== null) {
      this.clearTimer(this.timerHandle);
      this.timerHandle = null;
    }
    this.pending = [];
    this.inCooldown = false;
  }

  private armTimer(): void {
    this.timerHandle = this.scheduleTimer(() => {
      this.timerHandle = null;
      if (this.disposed) return;
      if (this.pending.length > 0) {
        const batch = this.pending;
        this.pending = [];
        this.onFlush(batch);
        this.armTimer();
      } else {
        this.inCooldown = false;
      }
    }, this.windowMs);
  }
}
