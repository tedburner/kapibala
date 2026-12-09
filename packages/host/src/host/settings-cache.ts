import fs from 'node:fs';

/**
 * 轻量文件元数据签名缓存项，用于 `loadSettings` 避免热路径 O(N) 重复同步读盘与 JSON 解析。
 */
interface SettingsCacheEntry<T> {
  readonly globalSig: string;
  readonly projectSig: string;
  readonly value: T;
}

const MAX_SETTINGS_CACHE_ENTRIES = 32;
const loadSettingsCache = new Map<string, SettingsCacheEntry<unknown>>();

/**
 * 计算配置文件的 `ino/size/mtimeMs/ctimeMs` 元数据签名；文件缺失或不可读时返回 `'missing'`。
 */
export function statSettingsFileSignature(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

/**
 * 按缓存键及全局/项目文件签名查询已缓存的加载结果；命中时返回深拷贝以隔离调用方原地修改。
 */
export function getCachedLoadedSettings<T>(
  cacheKey: string,
  globalSig: string,
  projectSig: string,
): T | undefined {
  const cached = loadSettingsCache.get(cacheKey);
  if (cached && cached.globalSig === globalSig && cached.projectSig === projectSig) {
    return structuredClone(cached.value) as T;
  }
  return undefined;
}

/**
 * 写入配置加载结果缓存（深拷贝隔离调用方后续变更），超过 32 条时按 FIFO 淘汰最早条目。
 */
export function setCachedLoadedSettings<T>(
  cacheKey: string,
  globalSig: string,
  projectSig: string,
  value: T,
): void {
  if (loadSettingsCache.size >= MAX_SETTINGS_CACHE_ENTRIES) {
    const oldestKey = loadSettingsCache.keys().next().value;
    if (oldestKey !== undefined) loadSettingsCache.delete(oldestKey);
  }
  loadSettingsCache.set(cacheKey, {
    globalSig,
    projectSig,
    value: structuredClone(value),
  });
}

/** 同步清空 `loadSettings` 内存缓存，供 `saveGlobalSettings` 落盘后即时失效。 */
export function invalidateLoadSettingsCache(): void {
  loadSettingsCache.clear();
}
