/**
 * @fileoverview 跨端共享 GTD 6 桶多代理分诊纯投影状态机（借鉴 PiDeck `gtd-inbox-plan`）。
 *
 * 设计取舍：
 * - 纯函数、无副作用：6 个分诊桶完全由「运行时实时信号 + 稀疏人工意图账本」实时投影，账本不存桶名以消除状态漂移；
 * - 铁律：`needs-you` 压过一切（包括置顶与已结清），已结清会话一旦出现新活动即自动复活回到 `working`/`active`。
 */

/** GTD 收件箱 6 个分诊桶（按严格展示优先级排列）。 */
export type GtdBucketId = 'needs-you' | 'pinned' | 'active' | 'working' | 'snoozed' | 'settled';

/** 固定展示顺序常量。 */
export const GTD_BUCKET_ORDER: readonly GtdBucketId[] = [
  'needs-you',
  'pinned',
  'active',
  'working',
  'snoozed',
  'settled',
] as const;

/** 持久化稀疏账本中单会话的人类分诊意图水位线（毫秒 epoch）。 */
export interface GtdLedgerEntry {
  readonly settledAt?: number;
  readonly viewedAt?: number;
  readonly snoozeUntil?: number;
}

/** 运行时传入投影函数的单会话实时信号。 */
export interface GtdSessionSignal {
  readonly sessionId: string;
  readonly hasPendingApproval?: boolean;
  readonly hasPendingQuestion?: boolean;
  readonly hasReviewBlocker?: boolean;
  readonly hasError?: boolean;
  readonly pinned?: boolean;
  readonly running?: boolean;
  readonly lastActivityAt: number;
}

/** 投影后的会话分诊结果。 */
export interface GtdProjectedSession {
  readonly sessionId: string;
  readonly bucket: GtdBucketId;
  readonly unread: boolean;
  readonly lastActivityAt: number;
}

/**
 * 计算单个会话的 GTD 分诊桶与未读状态。
 *
 * 判定顺序：`needs-you` > `pinned` > `snoozed` > `settled` > `working` > `active`。
 */
export function projectGtdBucket(
  signal: GtdSessionSignal,
  entry: GtdLedgerEntry | undefined,
  now: number,
): GtdProjectedSession {
  const needsYou = Boolean(
    signal.hasPendingApproval ||
      signal.hasPendingQuestion ||
      signal.hasReviewBlocker ||
      signal.hasError,
  );
  let bucket: GtdBucketId;
  if (needsYou) {
    bucket = 'needs-you';
  } else if (signal.pinned) {
    bucket = 'pinned';
  } else if (entry?.snoozeUntil !== undefined && entry.snoozeUntil > now) {
    bucket = 'snoozed';
  } else if (entry?.settledAt !== undefined && signal.lastActivityAt <= entry.settledAt) {
    bucket = 'settled';
  } else if (signal.running) {
    bucket = 'working';
  } else {
    bucket = 'active';
  }

  const unread = bucket !== 'settled' && signal.lastActivityAt > (entry?.viewedAt ?? 0);
  return {
    sessionId: signal.sessionId,
    bucket,
    unread,
    lastActivityAt: signal.lastActivityAt,
  };
}

/**
 * 批量将所有会话实时信号投影到 6 个 GTD 分诊桶中，桶内按 `lastActivityAt` 降序排列。
 */
export function projectGtdBuckets(
  signals: readonly GtdSessionSignal[],
  ledger: Readonly<Record<string, GtdLedgerEntry>>,
  now: number,
): Record<GtdBucketId, readonly GtdProjectedSession[]> {
  const buckets: Record<GtdBucketId, GtdProjectedSession[]> = {
    'needs-you': [],
    pinned: [],
    active: [],
    working: [],
    snoozed: [],
    settled: [],
  };
  for (const signal of signals) {
    const projected = projectGtdBucket(signal, ledger[signal.sessionId], now);
    buckets[projected.bucket].push(projected);
  }
  for (const key of GTD_BUCKET_ORDER) {
    buckets[key].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }
  return buckets;
}
