import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';

/** 凭据池槽位健康状态机。 */
export type PoolAccountStatus = 'active' | 'cooldown' | 'exhausted' | 'dead';

/** 多账号额度池选槽策略。 */
export type PoolSelectionStrategy = 'priority' | 'least_used' | 'round_robin';

/** 单个账号/订阅槽位持久化记录（存于 `0600` 权限的 `credential-pools.json`）。 */
export interface PoolAccountEntry {
  readonly id: string;
  readonly label: string;
  readonly apiKey: string;
  readonly priority: number;
  readonly enabled: boolean;
  readonly status: PoolAccountStatus;
  readonly cooldownUntil?: number;
  /** 按具体模型 ID 隔离的冷却截止时间戳（毫秒），避免单模型限流连坐全厂商。 */
  readonly modelCooldowns?: Readonly<Record<string, number>>;
  readonly requestCount: number;
  readonly lastStatusAt?: number;
  readonly lastErrorCode?: string;
}

/** 单个厂商/端点分组的凭据池配置。 */
export interface ProviderCredentialPool {
  readonly providerGroup: string;
  readonly strategy: PoolSelectionStrategy;
  readonly cursor: number;
  readonly accounts: readonly PoolAccountEntry[];
}

/** `credential-pools.json` 磁盘根结构。 */
export interface CredentialPoolsFile {
  readonly schemaVersion: 1;
  readonly pools: Readonly<Record<string, ProviderCredentialPool>>;
}

export const CREDENTIAL_POOLS_FILE = 'credential-pools.json';

/** 返回全局凭据池文件路径（`~/.kapibala/credential-pools.json`）。 */
export function getCredentialPoolsPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.kapibala', CREDENTIAL_POOLS_FILE);
}

function emptyFile(): CredentialPoolsFile {
  return { schemaVersion: 1, pools: {} };
}

const RESERVED_POOL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeProviderGroup(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || RESERVED_POOL_KEYS.has(trimmed)) {
    throw new Error('厂商分组名称无效。');
  }
  return trimmed;
}

/** 读取凭据池文件；文件不存在或损坏时安全回退为空结构。 */
export function loadCredentialPools(homeDir = os.homedir()): CredentialPoolsFile {
  const filePath = getCredentialPoolsPath(homeDir);
  if (!fs.existsSync(filePath)) return emptyFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<CredentialPoolsFile>;
    if (
      parsed.schemaVersion !== 1 ||
      !parsed.pools ||
      typeof parsed.pools !== 'object' ||
      Array.isArray(parsed.pools)
    ) {
      return emptyFile();
    }
    return { schemaVersion: 1, pools: parsed.pools };
  } catch {
    return emptyFile();
  }
}

/**
 * 为写回路径读取凭据池文件：文件不存在返回空结构；文件存在但 JSON 损坏或结构非法时直接抛错，
 * 防止下一次写盘把已保存的多账号 API Key 静默清空。
 */
function loadCredentialPoolsForWrite(homeDir = os.homedir()): CredentialPoolsFile {
  const filePath = getCredentialPoolsPath(homeDir);
  if (!fs.existsSync(filePath)) return emptyFile();
  let parsed: Partial<CredentialPoolsFile>;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<CredentialPoolsFile>;
  } catch (err) {
    throw new Error(
      `凭据池文件损坏，已中止写入以防数据丢失：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    parsed.schemaVersion !== 1 ||
    !parsed.pools ||
    typeof parsed.pools !== 'object' ||
    Array.isArray(parsed.pools)
  ) {
    throw new Error('凭据池文件格式无效（schemaVersion 或 pools 缺失），已中止写入以防数据丢失。');
  }
  return { schemaVersion: 1, pools: parsed.pools };
}

/**
 * 按模型凭据分组（`family:<name>` 或 `host:<host>`）解析匹配的凭据池键与对象。
 * 兼容历史/界面以裸厂商名（如 `deepseek`）或规范键（如 `family:deepseek`）存储的池配置。
 */
export function resolveCredentialPoolForGroup(
  file: CredentialPoolsFile,
  group: string,
): { readonly key: string; readonly pool: ProviderCredentialPool } | undefined {
  if (Object.hasOwn(file.pools, group)) {
    const pool = file.pools[group];
    if (pool) return { key: group, pool };
  }
  if (group.startsWith('family:') || group.startsWith('host:')) {
    const bare = group.slice(group.indexOf(':') + 1);
    if (bare && !RESERVED_POOL_KEYS.has(bare) && Object.hasOwn(file.pools, bare)) {
      const pool = file.pools[bare];
      if (pool) return { key: bare, pool };
    }
  }
  return undefined;
}

/** 收集凭据池内全部有效 API Key（长度 ≥ 4）供日志与输出脱敏使用；读盘异常时安全返回空数组。 */
export function collectPoolSecrets(homeDir = os.homedir()): string[] {
  const file = loadCredentialPools(homeDir);
  const secrets: string[] = [];
  for (const pool of Object.values(file.pools)) {
    if (!pool || !Array.isArray(pool.accounts)) continue;
    for (const account of pool.accounts) {
      const key = typeof account?.apiKey === 'string' ? account.apiKey.trim() : '';
      if (key.length >= 4) secrets.push(key);
    }
  }
  return secrets;
}

/**
 * 跨进程安全修改并原子写回凭据池文件（强制 `0600` 权限）。
 * 锁内重新读盘再执行 `mutator`，防止多窗口并发切槽互相覆盖健康态与请求计数。
 */
export function mutateCredentialPools(
  mutator: (current: CredentialPoolsFile) => CredentialPoolsFile,
  homeDir = os.homedir(),
): CredentialPoolsFile {
  const filePath = getCredentialPoolsPath(homeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withFileLockSync(filePath, () => {
    const current = loadCredentialPoolsForWrite(homeDir);
    const next = mutator(current);
    writeTextFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows NTFS 忽略 POSIX mode
    }
    return next;
  });
}

/** 向指定厂商分组添加一个新账号槽位。 */
export function addPoolAccount(
  providerGroup: string,
  input: {
    readonly label: string;
    readonly apiKey: string;
    readonly strategy?: PoolSelectionStrategy;
  },
  homeDir = os.homedir(),
): PoolAccountEntry {
  const safeGroup = assertSafeProviderGroup(providerGroup);
  const trimmedKey = input.apiKey.trim();
  if (!trimmedKey) {
    throw new Error('账号槽位 API Key 不能为空。');
  }
  let created!: PoolAccountEntry;
  mutateCredentialPools((file) => {
    const existing = Object.hasOwn(file.pools, safeGroup)
      ? file.pools[safeGroup]!
      : {
          providerGroup: safeGroup,
          strategy: input.strategy ?? 'priority',
          cursor: 0,
          accounts: [],
        };
    created = {
      id: randomUUID().slice(0, 12),
      label: input.label.trim() || `Account ${existing.accounts.length + 1}`,
      apiKey: trimmedKey,
      priority: existing.accounts.length,
      enabled: true,
      status: 'active',
      requestCount: 0,
    };
    return {
      schemaVersion: 1,
      pools: {
        ...file.pools,
        [safeGroup]: {
          ...existing,
          ...(input.strategy ? { strategy: input.strategy } : {}),
          accounts: [...existing.accounts, created],
        },
      },
    };
  }, homeDir);
  return created;
}

/** 清除指定槽位的冷却/耗尽/失效状态，恢复参与轮转。 */
export function resetPoolAccountStatus(
  providerGroup: string,
  accountId: string,
  homeDir = os.homedir(),
): boolean {
  const safeGroup = assertSafeProviderGroup(providerGroup);
  let updated = false;
  mutateCredentialPools((file) => {
    const pool = Object.hasOwn(file.pools, safeGroup) ? file.pools[safeGroup] : undefined;
    if (!pool) return file;
    const accounts = pool.accounts.map((account) => {
      if (account.id !== accountId) return account;
      updated = true;
      return {
        ...account,
        status: 'active' as const,
        cooldownUntil: undefined,
        modelCooldowns: undefined,
        lastErrorCode: undefined,
        lastStatusAt: Date.now(),
      };
    });
    if (!updated) return file;
    return {
      schemaVersion: 1,
      pools: {
        ...file.pools,
        [safeGroup]: { ...pool, accounts },
      },
    };
  }, homeDir);
  return updated;
}

/** 从指定分组移除账号槽位并重新规整优先级序号。 */
export function removePoolAccount(
  providerGroup: string,
  accountId: string,
  homeDir = os.homedir(),
): boolean {
  const safeGroup = assertSafeProviderGroup(providerGroup);
  let removed = false;
  mutateCredentialPools((file) => {
    const pool = Object.hasOwn(file.pools, safeGroup) ? file.pools[safeGroup] : undefined;
    if (!pool) return file;
    const kept = pool.accounts
      .filter((account) => {
        if (account.id === accountId) {
          removed = true;
          return false;
        }
        return true;
      })
      .map((account, index) => ({ ...account, priority: index }));
    if (!removed) return file;
    return {
      schemaVersion: 1,
      pools: {
        ...file.pools,
        [safeGroup]: { ...pool, accounts: kept },
      },
    };
  }, homeDir);
  return removed;
}
