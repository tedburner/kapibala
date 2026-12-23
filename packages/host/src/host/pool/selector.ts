import type {
  PoolAccountEntry,
  PoolAccountStatus,
  PoolSelectionStrategy,
  ProviderCredentialPool,
} from './store.js';

/** 默认 429 限流冷却时间（60 秒）。 */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
/** 默认 5xx 瞬态冷却时间（30 秒）。 */
export const DEFAULT_TRANSIENT_COOLDOWN_MS = 30_000;
/** 默认 402 配额耗尽冷却时间（30 分钟）。 */
export const DEFAULT_EXHAUSTED_COOLDOWN_MS = 30 * 60_000;

/** 失败分类结果，决定槽位状态变迁与是否继续故障转移。 */
export interface PoolFailureClassification {
  readonly nextStatus: PoolAccountStatus;
  readonly cooldownMs?: number;
  readonly modelScoped: boolean;
  readonly failoverEligible: boolean;
  readonly reason: string;
}

/** 判断槽位在当前时刻对指定模型是否可用（不修改原对象）。 */
export function isAccountEligible(
  account: PoolAccountEntry,
  modelId: string,
  now = Date.now(),
): boolean {
  if (!account.enabled || !account.apiKey.trim()) return false;
  if (account.status === 'dead') return false;
  if (account.cooldownUntil !== undefined && now < account.cooldownUntil) return false;
  const modelCooldown = account.modelCooldowns?.[modelId];
  if (modelCooldown !== undefined && now < modelCooldown) return false;
  return true;
}

/** 按策略从可用槽位中挑选下一账号（`priority` / `least_used` / `round_robin`）。 */
export function selectPoolAccount(
  pool: ProviderCredentialPool,
  modelId: string,
  excludeIds?: ReadonlySet<string>,
  now = Date.now(),
): { account: PoolAccountEntry; nextCursor: number } | undefined {
  const candidates = pool.accounts.filter(
    (account) => !excludeIds?.has(account.id) && isAccountEligible(account, modelId, now),
  );
  if (candidates.length === 0) return undefined;

  const strategy: PoolSelectionStrategy = pool.strategy ?? 'priority';
  if (strategy === 'least_used') {
    const sorted = [...candidates].sort(
      (a, b) => a.requestCount - b.requestCount || a.priority - b.priority,
    );
    return { account: sorted[0]!, nextCursor: pool.cursor };
  }
  if (strategy === 'round_robin') {
    const total = pool.accounts.length;
    const start = total > 0 ? ((pool.cursor % total) + total) % total : 0;
    for (let offset = 0; offset < total; offset++) {
      const idx = (start + offset) % total;
      const candidate = pool.accounts[idx]!;
      if (!excludeIds?.has(candidate.id) && isAccountEligible(candidate, modelId, now)) {
        return {
          account: candidate,
          nextCursor: (idx + 1) % total,
        };
      }
    }
    return undefined;
  }
  const sorted = [...candidates].sort((a, b) => a.priority - b.priority);
  return { account: sorted[0]!, nextCursor: pool.cursor };
}

/**
 * 将底层模型错误归类为多账号池状态变迁策略：
 * - 401/403 鉴权失效 → 标 `dead` 并切换下一槽位；
 * - 402 / 配额耗尽 → 标 `exhausted`（冷却 30m）并切换下一槽位；
 * - 429 限流 → 按 `retryAfterMs` 或默认 60s 仅冷却当前模型并切槽；
 * - 5xx 服务端故障 → 冷却 30s 并切槽；
 * - 参数错误/用户取消等非账号故障 → 不切槽直接上抛。
 */
export function classifyPoolFailure(error: unknown): PoolFailureClassification {
  const err = error as {
    status?: number;
    code?: string;
    message?: string;
    retryAfterMs?: number;
    name?: string;
  };
  const status = typeof err?.status === 'number' ? err.status : undefined;
  const code = (err?.code ?? '').toUpperCase();
  const msg = (err?.message ?? '').toLowerCase();

  if (err?.name === 'AbortError' || code === 'ABORTED' || code === 'PRIVACY_REDACTION_FAILED') {
    return {
      nextStatus: 'active',
      modelScoped: false,
      failoverEligible: false,
      reason: code || 'non_pool_error',
    };
  }

  // HTTP 403 常见于单模型未开通权限或区域/WAF 限制，必须先于通用 AUTH 分类判定，仅对当前模型做 10 分钟冷却而非永久标死全账号。
  if (status === 403) {
    return {
      nextStatus: 'cooldown',
      cooldownMs: 10 * 60_000,
      modelScoped: true,
      failoverEligible: true,
      reason: 'http_403',
    };
  }

  if (status === 401 || code.includes('AUTH') || msg.includes('invalid api key')) {
    return {
      nextStatus: 'dead',
      modelScoped: false,
      failoverEligible: true,
      reason: status ? `http_${status}` : 'auth_failed',
    };
  }

  if (
    status === 402 ||
    code.includes('QUOTA') ||
    msg.includes('insufficient_quota') ||
    msg.includes('insufficient balance') ||
    msg.includes('credit balance')
  ) {
    return {
      nextStatus: 'exhausted',
      cooldownMs: DEFAULT_EXHAUSTED_COOLDOWN_MS,
      modelScoped: false,
      failoverEligible: true,
      reason: status ? `http_${status}` : 'quota_exhausted',
    };
  }

  if (status === 429 || code.includes('RATE_LIMIT') || msg.includes('rate limit')) {
    const cooldownMs =
      typeof err?.retryAfterMs === 'number' && err.retryAfterMs > 0
        ? Math.min(err.retryAfterMs, 10 * 60_000)
        : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    return {
      nextStatus: 'cooldown',
      cooldownMs,
      modelScoped: true,
      failoverEligible: true,
      reason: 'rate_limited',
    };
  }

  if (status !== undefined && status >= 500) {
    return {
      nextStatus: 'cooldown',
      cooldownMs: DEFAULT_TRANSIENT_COOLDOWN_MS,
      modelScoped: true,
      failoverEligible: true,
      reason: `http_${status}`,
    };
  }

  return {
    nextStatus: 'active',
    modelScoped: false,
    failoverEligible: false,
    reason: code || 'unknown_error',
  };
}
