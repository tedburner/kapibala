import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  HOOK_CONFIG_EVENTS,
  type HookConfigEntry,
  type HookConfigEvent,
  type HookConfigFile,
  digestLogPath,
} from '@kiturone/kapibala';
import type {
  ViewHookEntry,
  ViewHookScope,
  ViewHooksProjectStatus,
  ViewHooksSnapshot,
} from '../../view-model/hooks.js';
import { withFileLock, writeTextFileAtomic } from '../resource/file-lock.js';
import {
  TrustDigestsStore,
  computeContentSha256,
  normalizeTrustProjectRoot,
  readSafeConfigFileBytes,
} from '../resource/trust-digests.js';
import { isProjectTrusted, loadSettings } from '../settings.js';

/** 声明式钩子配置文件名（全局 `~/.kapibala/hooks.json` 与项目 `<projectRoot>/.kapibala/hooks.json` 同名）。 */
export const HOOKS_CONFIG_FILE = 'hooks.json';

/** 用户级钩子启停状态覆盖文件名（存放于 `~/.kapibala/hooks-state.json`，绝不污染项目仓库）。 */
export const HOOKS_STATE_FILE = 'hooks-state.json';

/** 单条钩子默认执行超时（10s）。 */
export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;

/** 单条钩子允许配置的最大执行超时硬上限（60s）。 */
export const MAX_HOOK_TIMEOUT_MS = 60_000;

/** 构造 `HooksConfigService` 的配置选项。 */
export interface HooksConfigServiceOptions {
  /** 用户主目录（测试与隔离环境须显式传入，避免误读宿主机真实 HOME）。 */
  readonly homeDir?: string;
  /** 当前关联项目的物理根路径；缺失时仅加载用户全局钩子。 */
  readonly projectRoot?: string;
  /** 可选外部信任判定覆写（默认实时查询全局 `settings.json` 中的 `trustedProjects`）。 */
  readonly isProjectTrusted?: (projectRoot: string) => boolean;
  /** 结构化运行日志与安全审计入口（摘要确认、退出码 2 阻断与启停变更均写入 `host.hook` 审计通道）。 */
  readonly eventLogger?: EventLogger;
  /** 审计与运行日志关联会话 ID（默认 `'host'`）。 */
  readonly sessionId?: string;
  /** 非阻塞诊断回调（如 JSON 解析失败或条目不合法时通知上层）。 */
  readonly onDiagnostic?: (message: string) => void;
}

/** 经配置解析与启停合并后的单条可执行钩子条目。 */
export interface ResolvedHookEntry {
  readonly id: string;
  readonly scope: ViewHookScope;
  readonly event: HookConfigEvent;
  readonly command: string;
  readonly matcher?: string;
  readonly timeoutMs: number;
  readonly enabled: boolean;
  readonly description?: string;
}

interface LoadedHooksFile {
  readonly exists: boolean;
  readonly sha256?: string;
  readonly entries: ResolvedHookEntry[];
  readonly invalidCount: number;
}

interface HooksStateFileShape {
  version: 1;
  /** 键为 `global:<id>` 或 `project:<normalizedProjectRoot>:<id>`，值为用户显式启停覆盖。 */
  overrides: Record<string, boolean>;
}

/** 获取用户全局钩子配置文件绝对路径：`~/.kapibala/hooks.json`。 */
export function getGlobalHooksPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.kapibala', HOOKS_CONFIG_FILE);
}

/** 获取项目级钩子配置文件绝对路径：`<projectRoot>/.kapibala/hooks.json`。 */
export function getProjectHooksPath(projectRoot: string): string {
  return path.join(normalizeTrustProjectRoot(projectRoot), '.kapibala', HOOKS_CONFIG_FILE);
}

/** 获取用户级钩子启停状态文件绝对路径：`~/.kapibala/hooks-state.json`。 */
export function getHooksStatePath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.kapibala', HOOKS_STATE_FILE);
}

/** 规范化单条钩子超时至 `[100, MAX_HOOK_TIMEOUT_MS]` 合法区间，未指定时取默认 `10_000ms`。 */
export function clampHookTimeoutMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_HOOK_TIMEOUT_MS;
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(100, Math.round(raw)));
}

/**
 * 宿主级声明式生命周期钩子配置与信任门禁服务（019 §7.1）。
 *
 * 安全不变量：
 * 1. 项目级 `<projectRoot>/.kapibala/hooks.json` 必须同时满足：① 项目目录已获用户信任；② 文件原始字节 SHA-256
 *    与 `~/.kapibala/trust-digests.json`（`kind: 'hooks'`）中已确认记录完全一致。未确认或事后被篡改时跳过 100% 项目钩子；
 * 2. 单条钩子启停状态持久化在用户全局 `~/.kapibala/hooks-state.json`，绝不修改项目仓库文件或自动批准未经核验的摘要；
 * 3. 项目摘要确认与启停变更均强制写入 `host.hook` 审计通道（`fsync`）。
 */
export class HooksConfigService {
  readonly homeDir: string;
  readonly projectRoot?: string;
  readonly digests: TrustDigestsStore;
  private readonly checkProjectTrusted: (projectRoot: string) => boolean;
  private readonly eventLogger?: EventLogger;
  private readonly sessionId: string;
  private readonly onDiagnostic?: (message: string) => void;

  constructor(options: HooksConfigServiceOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.projectRoot = options.projectRoot
      ? normalizeTrustProjectRoot(options.projectRoot)
      : undefined;
    this.digests = new TrustDigestsStore({ homeDir: this.homeDir });
    this.checkProjectTrusted =
      options.isProjectTrusted ??
      ((root) => {
        try {
          return isProjectTrusted(
            loadSettings({ cwd: root, homeDir: this.homeDir, includeProject: false }).settings,
            root,
          );
        } catch {
          return false;
        }
      });
    this.eventLogger = options.eventLogger;
    this.sessionId = options.sessionId ?? 'host';
    this.onDiagnostic = options.onDiagnostic;
  }

  /**
   * 实时读取当前生效的可执行钩子列表（全局已启用 + 已通过信任与 SHA-256 门禁且已启用的项目钩子），
   * 支持零缓存热重载：审批摘要或切换开关后下一次事件触发立即生效。
   */
  getEffectiveHooks(event?: HookConfigEvent): ResolvedHookEntry[] {
    const overrides = this.readStateOverrides();
    const globalLoaded = this.loadHooksFile(getGlobalHooksPath(this.homeDir), 'global', overrides);
    const active: ResolvedHookEntry[] = globalLoaded.entries.filter((entry) => entry.enabled);

    if (this.projectRoot && this.checkProjectTrusted(this.projectRoot)) {
      const projectLoaded = this.loadHooksFile(
        getProjectHooksPath(this.projectRoot),
        'project',
        overrides,
      );
      if (
        projectLoaded.exists &&
        projectLoaded.sha256 &&
        this.digests.isApproved(this.projectRoot, 'hooks', projectLoaded.sha256)
      ) {
        for (const entry of projectLoaded.entries) {
          if (entry.enabled) active.push(entry);
        }
      }
    }

    return event ? active.filter((entry) => entry.event === event) : active;
  }

  /** 生成面向 CLI `/hooks`、Wire v2 `hooks/list` 与桌面 `HooksSection` 的聚合只读快照。 */
  getSnapshot(): ViewHooksSnapshot {
    const overrides = this.readStateOverrides();
    const globalLoaded = this.loadHooksFile(getGlobalHooksPath(this.homeDir), 'global', overrides);
    const globalHooks: ViewHookEntry[] = globalLoaded.entries.map((entry) =>
      this.toViewHook(entry, entry.enabled),
    );

    let projectStatus: ViewHooksProjectStatus = {
      exists: false,
      trusted: false,
      approved: true,
      pendingApproval: false,
      invalidCount: 0,
      hooks: [],
    };
    let projectHooks: ViewHookEntry[] = [];

    if (this.projectRoot) {
      const trusted = this.checkProjectTrusted(this.projectRoot);
      const projectLoaded = this.loadHooksFile(
        getProjectHooksPath(this.projectRoot),
        'project',
        overrides,
      );
      const approvedRecord = this.digests.get(this.projectRoot, 'hooks');
      const approved =
        !projectLoaded.exists ||
        Boolean(
          trusted &&
            projectLoaded.sha256 &&
            approvedRecord &&
            approvedRecord.sha256 === projectLoaded.sha256,
        );
      const pendingApproval = projectLoaded.exists && !approved;
      const parsedProjectHooks = projectLoaded.entries.map((entry) =>
        this.toViewHook(entry, trusted && approved && entry.enabled),
      );
      projectStatus = {
        exists: projectLoaded.exists,
        trusted,
        approved,
        pendingApproval,
        ...(projectLoaded.sha256 ? { currentSha256: projectLoaded.sha256 } : {}),
        ...(approvedRecord ? { approvedSha256: approvedRecord.sha256 } : {}),
        invalidCount: projectLoaded.invalidCount,
        hooks: parsedProjectHooks,
      };
      projectHooks = parsedProjectHooks;
    }

    return {
      globalHooks,
      projectHooks,
      projectStatus,
    };
  }

  /**
   * 显式批准当前项目 `.kapibala/hooks.json` 的 SHA-256 摘要，并落盘至 `~/.kapibala/trust-digests.json`。
   * 若传入 `expectedSha256` 则严格核对，拦截「用户检视期间文件被篡改」的 TOCTOU 竞态。
   */
  async approveProject(expectedSha256?: string): Promise<ViewHooksSnapshot> {
    if (!this.projectRoot) {
      throw new Error('PROJECT_ROOT_REQUIRED: 当前上下文缺少项目根目录');
    }
    if (!this.checkProjectTrusted(this.projectRoot)) {
      throw new Error('PROJECT_UNTRUSTED: 请先信任该项目工作区，再批准其生命周期钩子配置');
    }
    const projectPath = getProjectHooksPath(this.projectRoot);
    const loaded = this.loadHooksFile(projectPath, 'project', this.readStateOverrides());
    if (!loaded.exists || !loaded.sha256) {
      throw new Error('PROJECT_HOOKS_NOT_FOUND: 当前项目不存在 .kapibala/hooks.json');
    }
    if (expectedSha256 && expectedSha256.toLowerCase() !== loaded.sha256.toLowerCase()) {
      throw new Error(
        'HOOKS_DIGEST_MISMATCH: 项目钩子文件内容已变化，请重新检视钩子命令后再确认批准',
      );
    }
    await this.recordAudit('hook.project_digest_approved', {
      hookSource: 'project',
      decision: 'allow',
      count: loaded.entries.length,
      pathDigest: digestLogPath(projectPath),
    });
    this.digests.approve(this.projectRoot, 'hooks', loaded.sha256);
    return this.getSnapshot();
  }

  /** 撤销当前项目 `.kapibala/hooks.json` 的摘要批准，使项目钩子立即停用。 */
  async revokeProjectApproval(): Promise<boolean> {
    if (!this.projectRoot) return false;
    if (!this.digests.get(this.projectRoot, 'hooks')) return false;
    await this.recordAudit('hook.project_digest_approved', {
      hookSource: 'project',
      decision: 'deny',
      pathDigest: digestLogPath(getProjectHooksPath(this.projectRoot)),
    });
    return this.digests.revoke(this.projectRoot, 'hooks');
  }

  /**
   * 切换指定钩子 ID 的启用/停用状态（按作用域落盘到 `~/.kapibala/hooks-state.json`），
   * 不修改项目目录内文件，并强制记录 `hook.toggled` 审计事件。
   */
  async setHookEnabled(
    hookId: string,
    enabled: boolean,
    scope?: ViewHookScope,
  ): Promise<ViewHooksSnapshot> {
    const trimmed = hookId.trim();
    if (!trimmed) {
      throw new Error('HOOK_ID_REQUIRED: 必须提供有效的钩子 ID');
    }
    const snap = this.getSnapshot();
    const matchGlobal =
      (!scope || scope === 'global') && snap.globalHooks.find((item) => item.id === trimmed);
    const matchProject =
      (!scope || scope === 'project') && snap.projectHooks.find((item) => item.id === trimmed);
    const projectActive = snap.projectStatus.trusted && snap.projectStatus.approved;
    const target =
      scope === 'project'
        ? matchProject
        : scope === 'global'
          ? matchGlobal
          : projectActive
            ? matchProject || matchGlobal
            : matchGlobal || matchProject;
    if (!target) {
      throw new Error(`HOOK_NOT_FOUND: 未找到钩子 ID '${trimmed}'`);
    }

    const statePath = getHooksStatePath(this.homeDir);
    await withFileLock(
      statePath,
      async () => {
        await this.recordAudit('hook.toggled', {
          hookEvent: target.event,
          hookSource: target.scope,
          status: enabled ? 'enabled' : 'disabled',
        });
        const overrides = this.readStateOverrides();
        overrides[this.overrideKey(target.scope, target.id)] = enabled;
        this.writeStateOverridesAtomic(overrides);
      },
      { busyCode: 'HOOKS_STATE_BUSY' },
    );

    return this.getSnapshot();
  }

  private overrideKey(scope: ViewHookScope, id: string): string {
    if (scope === 'global') return `global:${id}`;
    return `project:${this.projectRoot ?? ''}:${id}`;
  }

  private loadHooksFile(
    filePath: string,
    scope: ViewHookScope,
    overrides: Record<string, boolean>,
  ): LoadedHooksFile {
    const safeRead = readSafeConfigFileBytes(filePath, {
      ...(scope === 'project' && this.projectRoot ? { projectRoot: this.projectRoot } : {}),
      onDiagnostic: this.onDiagnostic,
    });
    if (!safeRead.exists || !safeRead.bytes) {
      return { exists: false, entries: [], invalidCount: 0 };
    }
    const rawBytes = safeRead.bytes;
    const sha256 = computeContentSha256(rawBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      this.onDiagnostic?.(`钩子配置文件 JSON 解析失败，已忽略（${scope}）`);
      return { exists: true, sha256, entries: [], invalidCount: 1 };
    }
    if (!parsed || typeof parsed !== 'object') {
      return { exists: true, sha256, entries: [], invalidCount: 1 };
    }
    const fileObj = parsed as Partial<HookConfigFile>;
    const rawHooks =
      fileObj.hooks && typeof fileObj.hooks === 'object' && !Array.isArray(fileObj.hooks)
        ? (fileObj.hooks as Record<string, unknown>)
        : {};

    const entries: ResolvedHookEntry[] = [];
    const seenIds = new Set<string>();
    let invalidCount = 0;

    for (const eventName of HOOK_CONFIG_EVENTS) {
      const list = rawHooks[eventName];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        invalidCount++;
        continue;
      }
      for (let index = 0; index < list.length; index++) {
        const candidate = list[index];
        if (!candidate || typeof candidate !== 'object') {
          invalidCount++;
          continue;
        }
        const entry = candidate as Partial<HookConfigEntry>;
        const command = typeof entry.command === 'string' ? entry.command.trim() : '';
        if (!command) {
          invalidCount++;
          continue;
        }
        const rawBaseId =
          typeof entry.id === 'string' && entry.id.trim().length > 0
            ? entry.id.trim()
            : `${scope}:${eventName}:${index + 1}`;
        const baseId = rawBaseId.length > 240 ? rawBaseId.slice(0, 240) : rawBaseId;
        let uniqueId = baseId;
        let suffix = 2;
        while (seenIds.has(uniqueId)) {
          uniqueId = `${baseId}#${suffix++}`;
        }
        seenIds.add(uniqueId);

        const overrideVal = overrides[this.overrideKey(scope, uniqueId)];
        const defaultEnabled = entry.enabled !== false;
        const enabled = overrideVal !== undefined ? overrideVal : defaultEnabled;

        entries.push({
          id: uniqueId,
          scope,
          event: eventName,
          command,
          ...(typeof entry.matcher === 'string' && entry.matcher.trim()
            ? { matcher: entry.matcher.trim() }
            : {}),
          timeoutMs: clampHookTimeoutMs(entry.timeoutMs),
          enabled,
          ...(typeof entry.description === 'string' && entry.description.trim()
            ? { description: entry.description.trim() }
            : {}),
        });
      }
    }

    return { exists: true, sha256, entries, invalidCount };
  }

  private readStateOverrides(): Record<string, boolean> {
    const file = getHooksStatePath(this.homeDir);
    if (!fs.existsSync(file)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HooksStateFileShape>;
      if (
        !parsed ||
        parsed.version !== 1 ||
        !parsed.overrides ||
        typeof parsed.overrides !== 'object' ||
        Array.isArray(parsed.overrides)
      ) {
        return {};
      }
      const clean: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed.overrides)) {
        if (typeof v === 'boolean') clean[k] = v;
      }
      return clean;
    } catch {
      return {};
    }
  }

  private writeStateOverridesAtomic(overrides: Record<string, boolean>): void {
    const file = getHooksStatePath(this.homeDir);
    const payload: HooksStateFileShape = { version: 1, overrides };
    writeTextFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
  }

  private toViewHook(entry: ResolvedHookEntry, active: boolean): ViewHookEntry {
    return {
      id: entry.id,
      scope: entry.scope,
      event: entry.event,
      command: entry.command,
      ...(entry.matcher ? { matcher: entry.matcher } : {}),
      timeoutMs: entry.timeoutMs,
      enabled: entry.enabled,
      active,
      ...(entry.description ? { description: entry.description } : {}),
    };
  }

  /** 写入安全审计通道（强制 fail-closed，不吞掉审计落盘异常，确保无审计不生效）。 */
  private async recordAudit(event: string, fields: Record<string, unknown>): Promise<void> {
    if (!this.eventLogger) return;
    await this.eventLogger.recordAudit({
      level: 'info',
      domain: 'host.hook',
      event,
      sessionId: this.sessionId,
      fields,
    });
  }
}
