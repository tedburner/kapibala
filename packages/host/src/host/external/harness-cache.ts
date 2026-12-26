import fs from 'node:fs';
import type {
  ViewExternalConfigOption,
  ViewExternalSession,
  ViewExternalSnapshot,
  ViewWorktreeSummary,
} from '../../view-model/index.js';
import { redactViewMessage } from '../public-projection.js';
import type { CachedHarnessConfigEntry } from './config-cache.js';
import {
  type ResolvedExternalHarnessEntry,
  getExternalHarnessesConfigPath,
  listResolvedExternalHarnesses,
} from './config.js';
import type { ExternalSessionArchive, ExternalSessionRecord } from './registry.js';
import type { ExternalHarnessDefinition } from './types.js';

/** 外部代理定义解析缓存 TTL（5s），避免流式推送与列表查询重复扫描 `$PATH`。 */
export const HARNESS_MAP_CACHE_TTL_MS = 5_000;

/** 单次外部代理定义解析结果的只读快照（列表 + 按 ID 索引表）。 */
export interface ResolvedHarnessesSnapshot {
  readonly entries: readonly ResolvedExternalHarnessEntry[];
  readonly map: ReadonlyMap<string, ExternalHarnessDefinition>;
}

/**
 * 外部代理定义解析缓存。
 *
 * 按 `(harnesses.json ino/size/mtimeMs/ctimeMs, PATH)` 与 5s TTL 记忆化解析结果，
 * 避免流式快照推送与列表查询高频触发 `$PATH` 可执行文件探测；配置变更后调用方须显式 `invalidate()`。
 */
export class HarnessResolutionCache {
  private cached?: {
    readonly sig: string;
    readonly expiresAt: number;
    readonly snapshot: ResolvedHarnessesSnapshot;
  };

  constructor(
    private readonly homeDir: string,
    private readonly hostEnv?: Readonly<Record<string, string | undefined>>,
  ) {}

  /** 清空内存缓存；修改外部代理配置或覆写项后必须立即调用。 */
  invalidate(): void {
    this.cached = undefined;
  }

  /** 读取当前有效的外部代理定义列表与 ID 映射，未命中或过期时重新解析并回填缓存。 */
  get(): ResolvedHarnessesSnapshot {
    const configPath = getExternalHarnessesConfigPath(this.homeDir);
    let fileSig = 'missing';
    try {
      const stat = fs.statSync(configPath);
      fileSig = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch {
      /* 配置文件不存在视为默认值 */
    }
    const env = this.hostEnv ?? process.env;
    const pathEnv = env.PATH ?? env.Path ?? '';
    const sig = `${fileSig}\0${pathEnv}`;
    const now = Date.now();
    if (this.cached && this.cached.sig === sig && now < this.cached.expiresAt) {
      return this.cached.snapshot;
    }
    const entries = listResolvedExternalHarnesses({
      homeDir: this.homeDir,
      hostEnv: this.hostEnv,
    });
    const map = new Map<string, ExternalHarnessDefinition>();
    for (const item of entries) {
      map.set(item.definition.id, item.definition);
    }
    const snapshot: ResolvedHarnessesSnapshot = { entries, map };
    this.cached = { sig, expiresAt: now + HARNESS_MAP_CACHE_TTL_MS, snapshot };
    return snapshot;
  }

  /** 仅返回按外部代理 ID 索引的定义映射。 */
  getMap(): ReadonlyMap<string, ExternalHarnessDefinition> {
    return this.get().map;
  }
}

/**
 * 从配置缓存映射中筛选与当前 `configDigest` 匹配的非空配置选项；
 * 仅当配置摘要一致时返回，防止配置变更后回放过期模型/模式选项。
 */
export function pickCachedHarnessConfigOptions(
  configCache: Record<string, CachedHarnessConfigEntry> | undefined,
  harnessId: string,
  configDigest: string,
):
  | { readonly options: readonly ViewExternalConfigOption[]; readonly updatedAt: number }
  | undefined {
  if (!configCache || !Object.hasOwn(configCache, harnessId)) return undefined;
  const entry = configCache[harnessId];
  if (!entry || entry.configDigest !== configDigest || entry.configOptions.length === 0) {
    return undefined;
  }
  return { options: entry.configOptions, updatedAt: entry.updatedAt };
}

/**
 * 将持久化外部会话记录投影为 UI 只读视图对象 `ViewExternalSession`。
 *
 * 前置约束：调用方须已完成工作区信任校验与可续聊判定，并将实时的 `canContinue` / `hasArchive` / `pendingApprovalCount` 传入。
 */
export function buildViewExternalSession(params: {
  readonly record: ExternalSessionRecord;
  readonly canContinue: boolean;
  readonly hasArchive: boolean;
  readonly pendingApprovalCount: number;
}): ViewExternalSession {
  const { record, canContinue, hasArchive, pendingApprovalCount } = params;
  const worktreeSummary: ViewWorktreeSummary | undefined = record.worktree
    ? {
        id: record.worktree.id,
        projectRoot: record.worktree.projectRoot,
        worktreePath: record.worktree.worktreePath,
        branch: record.worktree.branch,
        baseRef: record.worktree.baseRef,
        baseCommit: record.worktree.baseCommit,
        createdAt: record.worktree.createdAt,
      }
    : undefined;
  return {
    id: record.id,
    harnessId: record.harnessId,
    harnessName: record.harnessName,
    transport: record.transport,
    workspaceRoot: record.workspaceRoot,
    title: record.title,
    ...(record.customTitle ? { customTitle: true } : {}),
    status: record.status,
    resumable: record.resumable,
    canContinue,
    hasArchive,
    pendingApprovalCount,
    ...(record.modelLabel ? { modelLabel: record.modelLabel } : {}),
    ...(record.modeLabel ? { modeLabel: record.modeLabel } : {}),
    ...(record.thoughtLevelLabel ? { thoughtLevelLabel: record.thoughtLevelLabel } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.lastError ? { lastError: record.lastError } : {}),
    ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
    ...(record.diffSummary ? { diffSummary: record.diffSummary } : {}),
  };
}

/**
 * 将磁盘归档快照与已脱敏函数组装为只读 `ViewExternalSnapshot`。
 *
 * 用于已结束或已回收的外部会话展示，确保消息、计划标题与通知正文在返回前均经过统一密钥脱敏。
 */
export function buildArchivedExternalSnapshot(params: {
  readonly viewSession: ViewExternalSession;
  readonly archive: ExternalSessionArchive | undefined;
  readonly redact: (text: string) => string;
  readonly cachedOptions?: readonly ViewExternalConfigOption[];
}): ViewExternalSnapshot {
  const { viewSession, archive, redact, cachedOptions } = params;
  return {
    session: viewSession,
    sequence: 0,
    ...(archive?.truncated ? { truncatedArchive: true } : {}),
    messages: archive?.messages ? archive.messages.map((m) => redactViewMessage(m, redact)) : [],
    approvals: [],
    ...(archive?.plan
      ? {
          plan: {
            ...archive.plan,
            items: archive.plan.items.map((item) => ({
              ...item,
              title: redact(item.title),
            })),
          },
        }
      : {}),
    notices: archive?.notices ? archive.notices.map((n) => ({ ...n, text: redact(n.text) })) : [],
    ...(cachedOptions ? { configOptions: cachedOptions } : {}),
    ...(viewSession.worktree ? { worktree: viewSession.worktree } : {}),
    ...(viewSession.diffSummary ? { diffSummary: viewSession.diffSummary } : {}),
  };
}
