import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventLogger, ModelPricing, ModelProfile } from '@kiturone/kapibala';
import { writeTextFileAtomic } from '../resource/file-lock.js';
import { detectProviderFamily } from '../settings.js';

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';
export const MODELS_DEV_TIMEOUT_MS = 10_000;
export const MODELS_DEV_MAX_BYTES = 16 * 1024 * 1024;

/** 规范化后的 `models.dev` 单模型目录元数据条目。 */
export interface ModelsDevEntry {
  readonly providerKey: string;
  readonly modelId: string;
  readonly name: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportsVision?: boolean;
  readonly supportsThinking?: boolean;
  readonly pricing?: ModelPricing;
}

/** 目录刷新与加载快照。 */
export interface ModelsDevCatalogSnapshot {
  readonly source: 'bundled' | 'cache' | 'remote';
  readonly fetchedAt: number;
  readonly providerCount: number;
  readonly entries: readonly ModelsDevEntry[];
}

/** 针对单个用户 Profile 的增量元数据补全建议（不覆盖已有用户手填值）。 */
export interface CatalogProfileSuggestion {
  readonly profileId: string;
  readonly matchedModelId: string;
  readonly suggestedPatch: Partial<
    Pick<
      ModelProfile,
      'contextWindow' | 'maxOutputTokens' | 'supportsVision' | 'supportsThinking' | 'pricing'
    >
  >;
}

/** 随包静态兜底目录快照（离线或远端不可达时的零配置基线）。 */
const BUNDLED_ENTRIES: readonly ModelsDevEntry[] = [
  {
    providerKey: 'deepseek',
    modelId: 'deepseek-flash',
    name: 'DeepSeek Flash',
    contextWindow: 1_000_000,
    maxOutputTokens: 16_384,
    supportsVision: false,
    supportsThinking: true,
    pricing: { currency: 'CNY', inputPerMillion: 1, cacheReadPerMillion: 0.1, outputPerMillion: 2 },
  },
  {
    providerKey: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsVision: true,
    supportsThinking: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 3,
      cacheReadPerMillion: 0.3,
      outputPerMillion: 15,
    },
  },
  {
    providerKey: 'openai',
    modelId: 'gpt-4.1',
    name: 'GPT-4.1',
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsVision: true,
    supportsThinking: false,
    pricing: { currency: 'USD', inputPerMillion: 2, cacheReadPerMillion: 0.5, outputPerMillion: 8 },
  },
];

/** 返回本地 `models.dev` 缓存文件路径。 */
export function getModelsDevCachePath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.kapibala', 'cache', 'models-dev.json');
}

/** 解析 `models.dev/api.json` 原始 JSON 为规范条目集合。 */
export function parseModelsDevPayload(raw: unknown): {
  providerCount: number;
  entries: ModelsDevEntry[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('models.dev 目录载荷格式无效');
  }
  const entries: ModelsDevEntry[] = [];
  let providerCount = 0;

  for (const [providerKey, providerValue] of Object.entries(raw as Record<string, unknown>)) {
    if (!providerValue || typeof providerValue !== 'object') continue;
    const models = (providerValue as Record<string, unknown>).models;
    if (!models || typeof models !== 'object') continue;
    providerCount += 1;

    for (const [modelId, modelValue] of Object.entries(models as Record<string, unknown>)) {
      if (!modelValue || typeof modelValue !== 'object') continue;
      const m = modelValue as Record<string, unknown>;
      const limit = (m.limit && typeof m.limit === 'object' ? m.limit : {}) as Record<
        string,
        unknown
      >;
      const cost = (m.cost && typeof m.cost === 'object' ? m.cost : undefined) as
        | Record<string, unknown>
        | undefined;
      const modalities = (
        m.modalities && typeof m.modalities === 'object' ? m.modalities : undefined
      ) as Record<string, unknown> | undefined;
      const inputModalities = Array.isArray(modalities?.input) ? modalities.input : [];

      const isNonNegFinite = (v: unknown): v is number =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0;
      const pricing: ModelPricing | undefined =
        cost && isNonNegFinite(cost.input) && isNonNegFinite(cost.output)
          ? {
              currency: 'USD',
              inputPerMillion: cost.input,
              outputPerMillion: cost.output,
              ...(isNonNegFinite(cost.cache_read) ? { cacheReadPerMillion: cost.cache_read } : {}),
              ...(isNonNegFinite(cost.cache_write)
                ? { cacheWritePerMillion: cost.cache_write }
                : {}),
            }
          : undefined;

      entries.push({
        providerKey,
        modelId,
        name: typeof m.name === 'string' ? m.name : modelId,
        ...(typeof limit.context === 'number' &&
        Number.isSafeInteger(limit.context) &&
        limit.context > 0
          ? { contextWindow: limit.context }
          : {}),
        ...(typeof limit.output === 'number' &&
        Number.isSafeInteger(limit.output) &&
        limit.output > 0
          ? { maxOutputTokens: limit.output }
          : {}),
        ...(inputModalities.length > 0
          ? { supportsVision: inputModalities.includes('image') }
          : {}),
        ...(typeof m.reasoning === 'boolean' ? { supportsThinking: m.reasoning } : {}),
        ...(pricing ? { pricing } : {}),
      });
    }
  }
  return { providerCount, entries };
}

/** 读取本地缓存或回退内置静态兜底目录。 */
export function loadModelsDevCatalog(homeDir = os.homedir()): ModelsDevCatalogSnapshot {
  const cachePath = getModelsDevCachePath(homeDir);
  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as ModelsDevCatalogSnapshot;
      if (Array.isArray(parsed.entries) && parsed.entries.length > 0) {
        return { ...parsed, source: 'cache' };
      }
    } catch {
      // 缓存损坏时静默回退内置兜底
    }
  }
  return {
    source: 'bundled',
    fetchedAt: 0,
    providerCount: 3,
    entries: BUNDLED_ENTRIES,
  };
}

/**
 * 从 `https://models.dev/api.json` 拉取最新模型目录并原子写入本地缓存。
 *
 * 失败边界：超时（10s）、响应过大（>16 MiB）或网络故障时抛错，调用方可继续使用本地缓存或内置兜底。
 */
export async function refreshModelsDevCatalog(
  options: {
    readonly homeDir?: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly logger?: EventLogger;
    readonly sessionId?: string;
  } = {},
): Promise<ModelsDevCatalogSnapshot> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? MODELS_DEV_TIMEOUT_MS);
  try {
    const res = await fetchImpl(MODELS_DEV_API_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`拉取 models.dev 失败（HTTP ${res.status}）`);
    }
    const contentLengthHeader = res.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MODELS_DEV_MAX_BYTES) {
        controller.abort();
        throw new Error('models.dev 响应超出 16 MiB 安全上限');
      }
    }
    let text: string;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MODELS_DEV_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('models.dev 响应超出 16 MiB 安全上限');
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      text = Buffer.concat(
        chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
      ).toString('utf8');
    } else {
      text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MODELS_DEV_MAX_BYTES) {
        throw new Error('models.dev 响应超出 16 MiB 安全上限');
      }
    }
    const { providerCount, entries } = parseModelsDevPayload(JSON.parse(text));
    const snapshot: ModelsDevCatalogSnapshot = {
      source: 'remote',
      fetchedAt: Date.now(),
      providerCount,
      entries,
    };
    const cachePath = getModelsDevCachePath(options.homeDir);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    writeTextFileAtomic(cachePath, `${JSON.stringify(snapshot)}\n`);

    if (options.logger) {
      await options.logger.recordAudit({
        level: 'info',
        event: 'catalog.models_dev_refreshed',
        domain: 'host.catalog',
        sessionId: options.sessionId ?? 'global',
        fields: {
          catalogSource: 'remote',
          providerCount,
          modelCount: entries.length,
        },
      });
    }
    return snapshot;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 为现有用户 `profiles` 计算安全增量补全建议：仅填补用户未配置的缺失字段，绝不覆盖用户手动配置。
 */
export function computeCatalogSuggestions(
  profiles: readonly ModelProfile[],
  catalog: ModelsDevCatalogSnapshot,
): CatalogProfileSuggestion[] {
  const byProviderAndModel = new Map<string, ModelsDevEntry>();
  const byModelId = new Map<string, ModelsDevEntry>();
  for (const entry of catalog.entries) {
    const providerModelKey = `${entry.providerKey.toLowerCase()}:${entry.modelId}`;
    if (!byProviderAndModel.has(providerModelKey)) {
      byProviderAndModel.set(providerModelKey, entry);
    }
    if (!byModelId.has(entry.modelId)) {
      byModelId.set(entry.modelId, entry);
    }
  }
  const suggestions: CatalogProfileSuggestion[] = [];
  for (const profile of profiles) {
    const family = detectProviderFamily(profile);
    const entry =
      (family !== 'unknown'
        ? (byProviderAndModel.get(`${family}:${profile.modelName}`) ??
          byProviderAndModel.get(`${family}:${profile.id}`))
        : undefined) ??
      byModelId.get(profile.modelName) ??
      byModelId.get(profile.id);
    if (!entry) continue;
    const patch: Record<string, unknown> = {};
    if (profile.contextWindow === undefined && entry.contextWindow !== undefined) {
      patch.contextWindow = entry.contextWindow;
    }
    if (profile.maxOutputTokens === undefined && entry.maxOutputTokens !== undefined) {
      patch.maxOutputTokens = entry.maxOutputTokens;
    }
    if (profile.supportsVision === undefined && entry.supportsVision !== undefined) {
      patch.supportsVision = entry.supportsVision;
    }
    if (profile.supportsThinking === undefined && entry.supportsThinking !== undefined) {
      patch.supportsThinking = entry.supportsThinking;
    }
    if (profile.pricing === undefined && entry.pricing !== undefined) {
      patch.pricing = entry.pricing;
    }
    if (Object.keys(patch).length > 0) {
      suggestions.push({
        profileId: profile.id,
        matchedModelId: entry.modelId,
        suggestedPatch: patch as CatalogProfileSuggestion['suggestedPatch'],
      });
    }
  }
  return suggestions;
}
