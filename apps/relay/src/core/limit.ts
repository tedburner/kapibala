/**
 * 接入来源限流。
 *
 * 前置约束：调用方传入的来源键必须是来源地址的摘要（见 `deriveSourceKey`），
 * 不得传明文地址；同一个键必须在同一个路由限流器内使用。
 *
 * 失败边界：状态只活在当前 Worker 实例的内存里，冷启动、多实例或重新部署都会重置，
 * 因此它是削峰手段而不是安全边界；权威约束由 Durable Object 的槽位与期限负责。
 *
 * 设计取舍：滑动窗口只保存窗口内的接入时间戳，单来源最多 6 条；来源表满时先清理
 * 全部过期来源，仍满则拒绝新来源——宁可在极端情况下拒绝新来源，也不让表无限增长。
 */
export const RELAY_RATE_WINDOW_MS = 60_000;
export const RELAY_RATE_MAX_ACCEPTS = 6;
export const RELAY_RATE_MAX_SOURCES = 128;
export const RELAY_RATE_MAX_ROUTES = 256;

/** 拒绝原因：命中窗口上限，或来源表已满无法登记新来源。 */
export type RelayLimitReason = 'RATE_LIMITED' | 'SOURCE_TABLE_FULL';

export type RelayLimitDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: RelayLimitReason;
      readonly retryAfterSeconds: number;
    };

const ALLOWED: RelayLimitDecision = Object.freeze({ allowed: true });

/** 单路由的来源限流器：固定容量、滑动窗口。 */
export class SourceRateLimiter {
  private readonly sources = new Map<string, number[]>();

  /** 记录一次接入尝试并给出结论；被拒绝时不写入时间戳，避免自我延续封锁。 */
  check(sourceKey: string, now: number): RelayLimitDecision {
    const stamps = this.sources.get(sourceKey);
    if (stamps) {
      const live = stamps.filter((stamp) => now - stamp < RELAY_RATE_WINDOW_MS);
      if (live.length >= RELAY_RATE_MAX_ACCEPTS) {
        this.sources.set(sourceKey, live);
        return this.deny('RATE_LIMITED', live[0] + RELAY_RATE_WINDOW_MS - now);
      }
      live.push(now);
      this.sources.set(sourceKey, live);
      return ALLOWED;
    }
    this.prune(now);
    if (this.sources.size >= RELAY_RATE_MAX_SOURCES) {
      return this.deny('SOURCE_TABLE_FULL', RELAY_RATE_WINDOW_MS);
    }
    this.sources.set(sourceKey, [now]);
    return ALLOWED;
  }

  /** 丢弃窗口内已无时间戳的来源；窗口空转时不会积累内存。 */
  prune(now: number): void {
    for (const [key, stamps] of this.sources) {
      if (stamps.every((stamp) => now - stamp >= RELAY_RATE_WINDOW_MS)) this.sources.delete(key);
    }
  }

  /** 当前登记的来源数量，供测试与容量判断使用。 */
  get size(): number {
    return this.sources.size;
  }

  private deny(reason: RelayLimitReason, remainingMs: number): RelayLimitDecision {
    return {
      allowed: false,
      reason,
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    };
  }
}

interface RouteEntry {
  readonly limiter: SourceRateLimiter;
  touched: number;
}

/**
 * 按路由隔离的限流表。
 *
 * 前置约束：`routeKey` 是路由标识摘要；表容量有上限，超出时先清理空转路由，
 * 仍超限则淘汰最久未使用的路由，让它重新计数。
 */
export class RouteLimiterRegistry {
  private readonly routes = new Map<string, RouteEntry>();

  /** 对一次接入尝试做判定；判定为拒绝时聚合日志由调用方记录。 */
  check(routeKey: string, sourceKey: string, now: number): RelayLimitDecision {
    let entry = this.routes.get(routeKey);
    if (!entry) {
      entry = { limiter: new SourceRateLimiter(), touched: now };
      this.routes.set(routeKey, entry);
    }
    entry.touched = now;
    const result = entry.limiter.check(sourceKey, now);
    // 新路由先记下首个来源，否则清理空表会连同新路由一起丢弃。
    this.enforceCapacity(now);
    return result;
  }

  /** 当前登记的路由数量。 */
  get size(): number {
    return this.routes.size;
  }

  private enforceCapacity(now: number): void {
    if (this.routes.size <= RELAY_RATE_MAX_ROUTES) return;
    for (const [key, entry] of this.routes) {
      entry.limiter.prune(now);
      if (entry.limiter.size === 0) this.routes.delete(key);
    }
    while (this.routes.size > RELAY_RATE_MAX_ROUTES) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.routes) {
        if (entry.touched < oldestAt) {
          oldestAt = entry.touched;
          oldestKey = key;
        }
      }
      if (oldestKey === null) return;
      this.routes.delete(oldestKey);
    }
  }
}
