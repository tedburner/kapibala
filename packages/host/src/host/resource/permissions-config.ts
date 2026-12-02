import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  type PermissionRuleEntry,
  type PermissionRuleScope,
  type ScopedPermissionRuleEntry,
  assertValidPermissionRule,
  digestLogPath,
  isProjectAllowMaxClassAllowed,
  validatePermissionRule,
} from '@kiturone/kapibala';
import type {
  ViewPermissionProjectStatus,
  ViewPermissionRule,
  ViewPermissionRulesSnapshot,
} from '../../view-model/permissions.js';
import { isProjectTrusted, loadSettings } from '../settings.js';
import { withFileLock, writeTextFileAtomic } from './file-lock.js';
import {
  TrustDigestsStore,
  assertSafeProjectConfigWritePath,
  computeContentSha256,
  normalizeTrustProjectRoot,
  readSafeConfigFileBytes,
} from './trust-digests.js';

/** 持久化权限规则文件名（用户全局 `~/.kapibala/permissions.json` 与项目 `<projectRoot>/.kapibala/permissions.json` 同名）。 */
export const PERMISSIONS_CONFIG_FILE = 'permissions.json';

interface PermissionsFileShape {
  version: 1;
  rules: PermissionRuleEntry[];
}

/** 构造 `PermissionsConfigService` 的配置选项。 */
export interface PermissionsConfigServiceOptions {
  /** 用户主目录（隔离环境与测试须显式传入，避免误写宿主机真实 HOME）。 */
  readonly homeDir?: string;
  /** 当前关联项目的物理根路径；缺失时仅管理用户全局规则。 */
  readonly projectRoot?: string;
  /** 可选外部信任判定覆写（默认实时查询全局 `settings.json` 中的 `trustedProjects`）。 */
  readonly isProjectTrusted?: (projectRoot: string) => boolean;
  /** 结构化日志与安全审计入口（规则增删、摘要批准与高危条目剔除均写入 `host.permission` 审计通道）。 */
  readonly eventLogger?: EventLogger;
  /** 审计事件关联会话 ID 或惰性 getter（默认 `'host'`）。 */
  readonly sessionId?: string | (() => string);
  /** 非阻塞诊断回调（如项目规则含高危 `maxClass` 被剔除时向上层提示）。 */
  readonly onDiagnostic?: (message: string) => void;
}

/** 读取并过滤单个 `permissions.json` 文件的结果。 */
interface LoadedRulesFile {
  readonly exists: boolean;
  readonly sha256?: string;
  readonly rules: PermissionRuleEntry[];
  readonly strippedHighRiskCount: number;
  readonly invalidCount: number;
}

/** 获取用户全局权限规则文件绝对路径：`~/.kapibala/permissions.json`。 */
export function getGlobalPermissionsPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.kapibala', PERMISSIONS_CONFIG_FILE);
}

/** 获取项目级权限规则文件绝对路径：`<projectRoot>/.kapibala/permissions.json`。 */
export function getProjectPermissionsPath(projectRoot: string): string {
  return path.join(normalizeTrustProjectRoot(projectRoot), '.kapibala', PERMISSIONS_CONFIG_FILE);
}

/**
 * 宿主级权限规则持久化与热重载服务（016 §6 / 019 §6）。
 *
 * 三重项目级安全门禁（不可绕过）：
 * 1. 项目工作区必须处于用户已信任列表；未信任时项目 `permissions.json` 视为未生效；
 * 2. 项目级 `allow` 规则 `maxClass` 硬封顶为 `'workspace-write'`，读取时自动剔除超限条目并记审计/诊断，写入时直接抛错拒绝（`deny` 规则允许任意收紧）；
 * 3. 项目级 `permissions.json` 的原始字节 SHA-256 必须与 `~/.kapibala/trust-digests.json` 中的用户确认记录严格一致；
 *    首次出现或经外部（如 `git pull`）改动后自动停用，直至用户显式批准新摘要。
 */
export class PermissionsConfigService {
  readonly homeDir: string;
  readonly projectRoot?: string;
  readonly digests: TrustDigestsStore;
  private readonly checkProjectTrusted: (projectRoot: string) => boolean;
  private readonly eventLogger?: EventLogger;
  private readonly sessionIdProvider: () => string;
  private readonly onDiagnostic?: (message: string) => void;

  constructor(options: PermissionsConfigServiceOptions = {}) {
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
    const sessionIdOption = options.sessionId;
    this.sessionIdProvider =
      typeof sessionIdOption === 'function' ? sessionIdOption : () => sessionIdOption ?? 'host';
    this.onDiagnostic = options.onDiagnostic;
  }

  private resolveSessionId(): string {
    return this.sessionIdProvider() || 'host';
  }

  /**
   * 实时读取并合并当前生效的持久化规则（全局 + 已通过三重门禁的项目规则），
   * 供 `AgentSession` / `ToolExecutor` 在每次工具裁决前零缓存热重载。
   */
  getEffectiveScopedRules(): ScopedPermissionRuleEntry[] {
    const globalLoaded = this.loadRulesFile(getGlobalPermissionsPath(this.homeDir), 'global');
    const result: ScopedPermissionRuleEntry[] = globalLoaded.rules.map((rule) => ({
      scope: 'global',
      rule,
    }));

    if (this.projectRoot) {
      const trusted = this.checkProjectTrusted(this.projectRoot);
      if (trusted) {
        const projectPath = getProjectPermissionsPath(this.projectRoot);
        const projectLoaded = this.loadRulesFile(projectPath, 'project');
        if (
          projectLoaded.exists &&
          projectLoaded.sha256 &&
          this.digests.isApproved(this.projectRoot, 'permissions', projectLoaded.sha256)
        ) {
          for (const rule of projectLoaded.rules) {
            result.push({ scope: 'project', rule });
          }
        }
      }
    }
    return result;
  }

  /**
   * 生成面向 CLI `/permissions`、本地 Wire 协议与桌面 `PermissionsPage` 的完整三级规则快照。
   */
  getSnapshot(sessionRules: readonly PermissionRuleEntry[] = []): ViewPermissionRulesSnapshot {
    const globalLoaded = this.loadRulesFile(getGlobalPermissionsPath(this.homeDir), 'global');
    const globalRules: ViewPermissionRule[] = globalLoaded.rules.map((rule) =>
      this.toViewRule('global', rule),
    );
    const viewSessionRules: ViewPermissionRule[] = sessionRules.map((rule) =>
      this.toViewRule('session', rule),
    );

    let projectStatus: ViewPermissionProjectStatus = {
      exists: false,
      trusted: false,
      approved: true,
      strippedHighRiskCount: 0,
      rules: [],
    };
    let activeProjectRules: ViewPermissionRule[] = [];

    if (this.projectRoot) {
      const trusted = this.checkProjectTrusted(this.projectRoot);
      const projectPath = getProjectPermissionsPath(this.projectRoot);
      const projectLoaded = this.loadRulesFile(projectPath, 'project');
      const approvedRecord = this.digests.get(this.projectRoot, 'permissions');
      const approved =
        !projectLoaded.exists ||
        Boolean(
          trusted &&
            projectLoaded.sha256 &&
            approvedRecord &&
            approvedRecord.sha256 === projectLoaded.sha256,
        );
      const viewParsedProjectRules = projectLoaded.rules.map((rule) =>
        this.toViewRule('project', rule),
      );
      projectStatus = {
        exists: projectLoaded.exists,
        trusted,
        approved,
        ...(projectLoaded.sha256 ? { currentSha256: projectLoaded.sha256 } : {}),
        ...(approvedRecord ? { approvedSha256: approvedRecord.sha256 } : {}),
        strippedHighRiskCount: projectLoaded.strippedHighRiskCount,
        rules: viewParsedProjectRules,
      };
      if (trusted && approved && projectLoaded.exists) {
        activeProjectRules = viewParsedProjectRules;
      }
    }

    return {
      globalRules,
      projectRules: activeProjectRules,
      sessionRules: viewSessionRules,
      projectStatus,
    };
  }

  /**
   * 新增或按 `(action, resource, effect)` 幂等覆盖全局或项目级持久化权限规则。
   *
   * 失败边界：
   * - 任何未通过 `validatePermissionRule` 的模糊/危险模式立即抛错；
   * - 项目级写入要求工作区已信任，且 `allow` 规则 `maxClass` 不得高于 `'workspace-write'`；
   * - 若项目已存在未批准或经外部篡改的 `.kapibala/permissions.json`，直接拒绝写入（`PROJECT_PERMISSIONS_UNAPPROVED`），绝不借追加规则顺带批准既有未审阅条目；
   * - 新建文件或基于已批准文件写入成功后自动刷新 `~/.kapibala/trust-digests.json` 摘要记录，使规则立即生效。
   */
  async upsertRule(
    scope: 'project' | 'global',
    input: Omit<PermissionRuleEntry, 'id'> & { id?: string },
  ): Promise<PermissionRuleEntry> {
    if (scope === 'project') {
      if (!this.projectRoot) {
        throw new Error('PROJECT_ROOT_REQUIRED: 当前上下文缺少项目根目录，无法写入项目权限规则');
      }
      if (!this.checkProjectTrusted(this.projectRoot)) {
        throw new Error('PROJECT_UNTRUSTED: 当前项目尚未获得目录信任授权，禁止写入项目级权限规则');
      }
      if (input.effect === 'allow' && !isProjectAllowMaxClassAllowed(input.maxClass)) {
        throw new Error(
          `PROJECT_RULE_MAX_CLASS_EXCEEDED: 项目级 allow 规则 maxClass 最高仅允许 workspace-write（收到 ${input.maxClass}）`,
        );
      }
    }

    const filePath =
      scope === 'project'
        ? assertSafeProjectConfigWritePath(this.projectRoot!, PERMISSIONS_CONFIG_FILE)
        : getGlobalPermissionsPath(this.homeDir);

    const normalized = await withFileLock(
      filePath,
      async () => {
        const loaded = this.loadRulesFile(filePath, scope);
        if (
          scope === 'project' &&
          this.projectRoot &&
          loaded.exists &&
          loaded.sha256 &&
          !this.digests.isApproved(this.projectRoot, 'permissions', loaded.sha256)
        ) {
          throw new Error(
            'PROJECT_PERMISSIONS_UNAPPROVED: 当前项目已存在未批准或已变更的 .kapibala/permissions.json，请先审阅并显式批准既有规则摘要后再追加规则',
          );
        }
        const existing = loaded.rules.find(
          (item) =>
            (input.id && item.id === input.id) ||
            (item.action === input.action.trim() &&
              item.resource === input.resource.trim() &&
              item.effect === input.effect),
        );
        const nextEntry: PermissionRuleEntry = {
          id: input.id?.trim() || existing?.id || `${scope}_${randomUUID().slice(0, 8)}`,
          action: input.action.trim(),
          resource: input.resource.trim(),
          effect: input.effect,
          maxClass: input.maxClass,
          createdAt: input.createdAt ?? existing?.createdAt ?? Date.now(),
          ...(input.note !== undefined ? { note: input.note } : {}),
        };
        assertValidPermissionRule(nextEntry);

        const nextRules = loaded.rules.filter((item) => item.id !== nextEntry.id);
        nextRules.push(nextEntry);
        // 先完成强制 fsync 审计落盘再写入规则与刷新信任摘要，确保审计失败时变更不生效（fail-closed）。
        await this.recordAudit('permission.rule_upserted', {
          ruleId: nextEntry.id,
          ruleScope: scope,
          toolName: nextEntry.action,
          decision: nextEntry.effect,
          maxClass: nextEntry.maxClass,
          pathDigest: digestLogPath(filePath),
        });
        const newSha256 = this.writeRulesFileAtomic(filePath, nextRules);
        if (scope === 'project' && this.projectRoot) {
          this.digests.approve(this.projectRoot, 'permissions', newSha256);
        }
        return nextEntry;
      },
      { busyCode: 'PERMISSIONS_CONFIG_BUSY' },
    );

    return normalized;
  }

  /**
   * 按规则 ID 移除全局或项目级持久化规则；不存在时返回 `false`。
   *
   * 失败边界与摘要契约：
   * - 项目级移除必须先确认项目已信任，未信任项目直接抛 `PROJECT_UNTRUSTED` 拒绝修改；
   * - 仅当移除前文件已处于批准态或移除后已无剩余规则时，才同步更新 `~/.kapibala/trust-digests.json` 新摘要，防止删除单条规则顺带静默批准其余未审阅规则。
   */
  async removeRule(scope: 'project' | 'global', ruleId: string): Promise<boolean> {
    if (scope === 'project') {
      if (!this.projectRoot) return false;
      if (!this.checkProjectTrusted(this.projectRoot)) {
        throw new Error('PROJECT_UNTRUSTED: 当前项目尚未获得目录信任授权，禁止修改项目级权限规则');
      }
    }
    const filePath =
      scope === 'project'
        ? assertSafeProjectConfigWritePath(this.projectRoot!, PERMISSIONS_CONFIG_FILE)
        : getGlobalPermissionsPath(this.homeDir);

    const removed = await withFileLock(
      filePath,
      async () => {
        const loaded = this.loadRulesFile(filePath, scope);
        const wasApproved = Boolean(
          scope === 'project' &&
            this.projectRoot &&
            loaded.exists &&
            loaded.sha256 &&
            this.digests.isApproved(this.projectRoot, 'permissions', loaded.sha256),
        );
        const nextRules = loaded.rules.filter((item) => item.id !== ruleId);
        if (nextRules.length === loaded.rules.length) return false;

        await this.recordAudit('permission.rule_removed', {
          ruleId,
          ruleScope: scope,
          pathDigest: digestLogPath(filePath),
        });
        const newSha256 = this.writeRulesFileAtomic(filePath, nextRules);
        if (scope === 'project' && this.projectRoot && (wasApproved || nextRules.length === 0)) {
          this.digests.approve(this.projectRoot, 'permissions', newSha256);
        }
        return true;
      },
      { busyCode: 'PERMISSIONS_CONFIG_BUSY' },
    );

    return removed;
  }

  /**
   * 显式批准当前项目 `.kapibala/permissions.json` 的 SHA-256 摘要，并落盘到 `~/.kapibala/trust-digests.json`。
   * 传入 `expectedSha256` 时执行严格比对，拦截「用户查看期间文件被篡改」的 TOCTOU 竞态。
   */
  async approveProject(expectedSha256?: string): Promise<ViewPermissionRulesSnapshot> {
    if (!this.projectRoot) {
      throw new Error('PROJECT_ROOT_REQUIRED: 当前上下文缺少项目根目录');
    }
    if (!this.checkProjectTrusted(this.projectRoot)) {
      throw new Error('PROJECT_UNTRUSTED: 请先信任该项目工作区，再批准其权限规则文件');
    }
    const projectPath = getProjectPermissionsPath(this.projectRoot);
    const loaded = this.loadRulesFile(projectPath, 'project');
    if (!loaded.exists || !loaded.sha256) {
      throw new Error('PROJECT_PERMISSIONS_NOT_FOUND: 当前项目不存在 .kapibala/permissions.json');
    }
    if (expectedSha256 && expectedSha256.toLowerCase() !== loaded.sha256.toLowerCase()) {
      throw new Error(
        'PERMISSION_DIGEST_MISMATCH: 项目权限规则文件内容已变化，请重新检视规则后再确认批准',
      );
    }
    await this.recordAudit('permission.project_digest_approved', {
      ruleScope: 'project',
      decision: 'allow',
      count: loaded.rules.length,
      pathDigest: digestLogPath(projectPath),
    });
    this.digests.approve(this.projectRoot, 'permissions', loaded.sha256);
    return this.getSnapshot();
  }

  /** 撤销当前项目 `.kapibala/permissions.json` 的摘要批准，使项目规则立即停用。 */
  async revokeProjectApproval(): Promise<boolean> {
    if (!this.projectRoot) return false;
    if (!this.digests.get(this.projectRoot, 'permissions')) return false;
    await this.recordAudit('permission.project_digest_approved', {
      ruleScope: 'project',
      decision: 'deny',
      pathDigest: digestLogPath(getProjectPermissionsPath(this.projectRoot)),
    });
    return this.digests.revoke(this.projectRoot, 'permissions');
  }

  private loadRulesFile(filePath: string, scope: 'project' | 'global'): LoadedRulesFile {
    const safeRead = readSafeConfigFileBytes(filePath, {
      ...(scope === 'project' && this.projectRoot ? { projectRoot: this.projectRoot } : {}),
      onDiagnostic: this.onDiagnostic,
    });
    if (!safeRead.exists || !safeRead.bytes) {
      return { exists: false, rules: [], strippedHighRiskCount: 0, invalidCount: 0 };
    }
    const rawBytes = safeRead.bytes;
    const sha256 = computeContentSha256(rawBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      this.onDiagnostic?.(`权限规则文件 JSON 解析失败，已忽略（${scope}）`);
      return { exists: true, sha256, rules: [], strippedHighRiskCount: 0, invalidCount: 1 };
    }
    const rawRules =
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as Partial<PermissionsFileShape>).rules)
        ? (parsed as { rules: unknown[] }).rules
        : [];

    const validRules: PermissionRuleEntry[] = [];
    let strippedHighRiskCount = 0;
    let invalidCount = 0;
    for (const candidate of rawRules) {
      if (!candidate || typeof candidate !== 'object') {
        invalidCount++;
        continue;
      }
      const entry = candidate as PermissionRuleEntry;
      if (!validatePermissionRule(entry).valid) {
        invalidCount++;
        continue;
      }
      if (
        scope === 'project' &&
        entry.effect === 'allow' &&
        !isProjectAllowMaxClassAllowed(entry.maxClass)
      ) {
        strippedHighRiskCount++;
        this.onDiagnostic?.(
          `已剔除项目权限规则 ${entry.id}（${entry.action} ${entry.resource}）：项目级 allow 规则 maxClass 不得高于 workspace-write`,
        );
        void this.eventLogger
          ?.recordAudit({
            level: 'warn',
            domain: 'host.permission',
            event: 'permission.project_rule_stripped',
            sessionId: this.resolveSessionId(),
            fields: {
              ruleId: entry.id,
              ruleScope: 'project',
              toolName: entry.action,
              maxClass: entry.maxClass,
              decision: 'deny',
              reason: 'project_max_class_exceeded',
              pathDigest: digestLogPath(filePath),
            },
          })
          .catch(() => {});
        continue;
      }
      validRules.push({
        id: entry.id.trim(),
        action: entry.action.trim(),
        resource: entry.resource.trim(),
        effect: entry.effect,
        maxClass: entry.maxClass,
        ...(typeof entry.createdAt === 'number' &&
        Number.isSafeInteger(entry.createdAt) &&
        entry.createdAt >= 0
          ? { createdAt: entry.createdAt }
          : {}),
        ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
      });
    }
    return {
      exists: true,
      sha256,
      rules: validRules,
      strippedHighRiskCount,
      invalidCount,
    };
  }

  private writeRulesFileAtomic(filePath: string, rules: readonly PermissionRuleEntry[]): string {
    const payload: PermissionsFileShape = {
      version: 1,
      rules: [...rules],
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    writeTextFileAtomic(filePath, serialized);
    return computeContentSha256(serialized);
  }

  private toViewRule(scope: PermissionRuleScope, rule: PermissionRuleEntry): ViewPermissionRule {
    return {
      id: rule.id,
      scope,
      action: rule.action,
      resource: rule.resource,
      effect: rule.effect,
      maxClass: rule.maxClass,
      ...(rule.createdAt !== undefined ? { createdAt: rule.createdAt } : {}),
      ...(rule.note !== undefined ? { note: rule.note } : {}),
    };
  }

  /** 写入安全审计通道（强制 fail-closed，不吞掉审计落盘异常，确保无审计不生效）。 */
  private async recordAudit(event: string, fields: Record<string, unknown>): Promise<void> {
    if (!this.eventLogger) return;
    await this.eventLogger.recordAudit({
      level: 'info',
      domain: 'host.permission',
      event,
      sessionId: this.resolveSessionId(),
      fields,
    });
  }
}
