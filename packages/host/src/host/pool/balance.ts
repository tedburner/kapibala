import { createHash } from 'node:crypto';
import type { ModelProfile } from '@kiturone/kapibala';
import { detectProviderFamily } from '../settings.js';

/** 厂商账号余额查询结果；不支持余额 API 的厂商显式返回 `supported: false`。 */
export interface ProviderBalanceResult {
  readonly providerFamily: string;
  readonly supported: boolean;
  readonly currency?: string;
  readonly availableBalance?: number;
  readonly totalBalance?: number;
  readonly cached?: boolean;
  readonly fetchedAt: number;
  readonly message?: string;
}

const BALANCE_CACHE_TTL_MS = 5 * 60_000;
const MAX_BALANCE_CACHE_ENTRIES = 128;
const balanceCache = new Map<string, ProviderBalanceResult>();

function hashKeyForCache(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

function toFiniteBalance(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

/** 严格校验余额查询端点必须为对应官方 HTTPS 域名，防止 SSRF 与 API Key 外泄。 */
function resolveSafeBalanceUrl(
  effectiveFamily: 'deepseek' | 'moonshot' | 'openrouter',
  baseURL: string,
): string | undefined {
  if (effectiveFamily === 'openrouter') {
    return 'https://openrouter.ai/api/v1/credits';
  }
  let parsed: URL;
  try {
    parsed = new URL(baseURL);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  const host = parsed.hostname.toLowerCase();
  if (effectiveFamily === 'deepseek') {
    if (host !== 'api.deepseek.com' && !host.endsWith('.deepseek.com')) return undefined;
    return `${parsed.origin}/user/balance`;
  }
  if (
    host !== 'api.moonshot.cn' &&
    !host.endsWith('.moonshot.cn') &&
    host !== 'api.moonshot.ai' &&
    !host.endsWith('.moonshot.ai')
  ) {
    return undefined;
  }
  return `${parsed.origin}/v1/users/me/balance`;
}

/** 清空内存余额缓存（供测试或强制刷新使用）。 */
export function clearBalanceCache(): void {
  balanceCache.clear();
}

/**
 * 查询指定模型所属厂商的账户剩余额度（只读 GET，5 分钟内存缓存）。
 *
 * 边界：首版支持 DeepSeek、Moonshot 与 OpenRouter 标准余额端点；其余未公开余额 API 的厂商
 * 显式返回 `{ supported: false }` 与友好指引，不把未支持当作网络故障。
 */
export async function queryProviderBalance(
  profile: ModelProfile,
  apiKey: string | undefined,
  options: {
    readonly forceRefresh?: boolean;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  } = {},
): Promise<ProviderBalanceResult> {
  const family = detectProviderFamily(profile);
  const now = Date.now();
  const base = (profile.baseURL ?? '').replace(/\/+$/, '');
  let parsedHost = '';
  try {
    parsedHost = new URL(base).hostname.toLowerCase();
  } catch {
    parsedHost = '';
  }
  const isOpenRouter = parsedHost === 'openrouter.ai' || parsedHost.endsWith('.openrouter.ai');
  const effectiveFamily = isOpenRouter ? 'openrouter' : family;

  if (
    effectiveFamily !== 'deepseek' &&
    effectiveFamily !== 'moonshot' &&
    effectiveFamily !== 'openrouter'
  ) {
    return {
      providerFamily: effectiveFamily,
      supported: false,
      fetchedAt: now,
      message: `厂商 '${effectiveFamily}' 暂未提供标准余额查询接口，请前往对应厂商控制台查看。`,
    };
  }

  const safeUrl = resolveSafeBalanceUrl(effectiveFamily, base);
  if (!safeUrl) {
    return {
      providerFamily: effectiveFamily,
      supported: false,
      fetchedAt: now,
      message: `端点不在 '${effectiveFamily}' 官方 HTTPS 域名白名单内，已拒绝发起余额查询以防凭据外泄。`,
    };
  }

  if (!apiKey?.trim()) {
    return {
      providerFamily: effectiveFamily,
      supported: true,
      fetchedAt: now,
      message: '当前未配置可用 API Key，无法查询余额。',
    };
  }

  const cacheKey = `${effectiveFamily}:${safeUrl}:${hashKeyForCache(apiKey.trim())}`;
  if (!options.forceRefresh) {
    const cached = balanceCache.get(cacheKey);
    if (cached && now - cached.fetchedAt < BALANCE_CACHE_TTL_MS) {
      return { ...cached, cached: true };
    }
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);

  try {
    const res = await fetchImpl(safeUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey.trim()}` },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        providerFamily: effectiveFamily,
        supported: true,
        fetchedAt: now,
        message: `余额查询失败（HTTP ${res.status}）`,
      };
    }
    const rawText = await res.text();
    if (Buffer.byteLength(rawText, 'utf8') > 1024 * 1024) {
      return {
        providerFamily: effectiveFamily,
        supported: true,
        fetchedAt: now,
        message: '余额接口响应体积超过 1 MiB 上限，已中止解析。',
      };
    }
    const json = JSON.parse(rawText) as Record<string, unknown>;
    let result: ProviderBalanceResult;

    if (effectiveFamily === 'deepseek') {
      const infos = Array.isArray(json.balance_infos)
        ? (json.balance_infos as Array<Record<string, unknown>>)
        : [];
      const first = infos[0];
      const total = toFiniteBalance(first?.total_balance);
      result = {
        providerFamily: effectiveFamily,
        supported: true,
        currency: typeof first?.currency === 'string' ? first.currency : 'CNY',
        ...(total !== undefined ? { availableBalance: total, totalBalance: total } : {}),
        fetchedAt: now,
      };
    } else if (effectiveFamily === 'moonshot') {
      const data = (
        json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : json
      ) as Record<string, unknown>;
      const available = toFiniteBalance(data.available_balance);
      result = {
        providerFamily: effectiveFamily,
        supported: true,
        currency: 'CNY',
        ...(available !== undefined ? { availableBalance: available } : {}),
        fetchedAt: now,
      };
    } else {
      const data = (
        json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : json
      ) as Record<string, unknown>;
      const total = toFiniteBalance(data.total_credits);
      const used = toFiniteBalance(data.total_usage) ?? 0;
      result = {
        providerFamily: effectiveFamily,
        supported: true,
        currency: 'USD',
        ...(total !== undefined
          ? { availableBalance: Math.max(0, total - used), totalBalance: total }
          : {}),
        fetchedAt: now,
      };
    }

    if (balanceCache.size >= MAX_BALANCE_CACHE_ENTRIES) {
      const oldest = balanceCache.keys().next().value;
      if (oldest !== undefined) balanceCache.delete(oldest);
    }
    balanceCache.set(cacheKey, result);
    return result;
  } catch (error) {
    return {
      providerFamily: effectiveFamily,
      supported: true,
      fetchedAt: now,
      message: `余额查询异常：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
