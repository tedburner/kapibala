import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  type LogLevel,
  type SessionWorktreeBinding,
  digestLogPath,
} from '@kiturone/kapibala';
import type {
  ViewCheckpointItem,
  ViewContextInspection,
  ViewDiffSummary,
  ViewExternalApproval,
  ViewExternalConfigCategory,
  ViewExternalConfigOption,
  ViewExternalHarness,
  ViewExternalHarnessProbe,
  ViewExternalSession,
  ViewExternalSnapshot,
  ViewExternalTemplate,
  ViewFileDiff,
  ViewNotice,
  ViewOperation,
  ViewTurnMeta,
} from '../../view-model/index.js';
import type { ViewQuotaResult } from '../../view-model/quota.js';
import type {
  CheckpointRecord,
  CheckpointService,
  RestoreCheckpointResult,
} from '../checkpoint/index.js';
import { extractLastAssistantReplyText } from '../collaboration/checkpoint-locator.js';
import { inspectExternalSessionContext } from '../context/index.js';
import { loadCredentialSecrets } from '../managed-session.js';
import { redactText, sanitizeDisplayText } from '../redaction.js';
import { normalizeProjectRoot } from '../resource/mcp-approval.js';
import { isProjectTrusted, loadSettings } from '../settings.js';
import {
  type ExecutionRootCoordinator,
  type ExecutionRunHandle,
  type WorktreeService,
  verifyManagedWorktreeLink,
} from '../worktree/index.js';
import { executeExternalSessionArchive, executeExternalSessionDelete } from './archive-ops.js';
import {
  deleteHarnessConfigCache,
  mergeHarnessConfigCache,
  readHarnessConfigCache,
  saveHarnessConfigCache,
} from './config-cache.js';
import {
  type BuiltinHarnessOverride,
  type CustomExternalHarnessInput,
  computeHarnessConfigDigest,
  getExternalStateDirPath,
  listResolvedExternalHarnesses,
  removeCustomExternalHarness,
  resetBuiltinHarnessOverride,
  saveBuiltinHarnessOverride,
  toggleExternalHarness,
  upsertCustomExternalHarness,
} from './config.js';
import { AcpStdioDriver } from './drivers/acp/acp-driver.js';
import { ExternalTranscriptProjector } from './drivers/acp/projector.js';
import { ClaudeCliDriver } from './drivers/claude-cli.js';
import { CodexAppServerDriver } from './drivers/codex-app-server.js';
import { PiRpcDriver } from './drivers/pi-rpc.js';
import { resolveForwardedEnvSecrets } from './env.js';
import {
  HarnessResolutionCache,
  buildArchivedExternalSnapshot,
  buildViewExternalSession,
  pickCachedHarnessConfigOptions,
} from './harness-cache.js';
import {
  type ExternalIncrementalDelta,
  makeTurnSettledDelta,
  mapExternalEventToDelta,
  sanitizeExternalDelta,
} from './incremental.js';
import { ACP_REGISTRY_TEMPLATES } from './presets.js';
import { findExternalQuotaAdapter } from './quota.js';
import { type ExternalSessionRecord, ExternalSessionRegistry } from './registry.js';
import {
  type ExternalActiveTurnBaseline,
  type ExternalPromptInput,
  type ExternalPromptReferenceInput,
  type ExternalSessionOpsContext,
  describeHarnessRestrictedReview,
  diffExternalSessionCheckpoints,
  executeExternalSessionRename,
  listExternalSessionCheckpoints,
  reclaimIdleExternalSlot,
  resolveExternalPromptReferences,
} from './session-ops.js';
export type { ExternalActiveTurnBaseline, ExternalPromptInput, ExternalPromptReferenceInput };
import {
  type ExternalApprovalDecision,
  type ExternalConfigSelection,
  type ExternalDriverSessionHandle,
  type ExternalEvent,
  type ExternalHarnessDefinition,
  type ExternalHarnessDriver,
  ExternalHarnessError,
  type ExternalTransportKind,
  isReservedObjectPropertyName,
} from './types.js';

/** 宿主全局并发活跃外部子进程硬上限。 */
export const MAX_ACTIVE_EXTERNAL_PROCESSES = 4;
/** 流式文本/思考 chunk 合并推送窗口（50ms），避免高频单字符增量淹没 IPC。 */
import { prepareAndLaunchPrompt } from './prompt-launcher.js';
import {
  type LiveSessionSlot,
  type OpeningReservation,
  armIdleTimer,
  buildLiveSnapshot,
  cancelAllSlotApprovals,
  clearIdleTimer,
  clearSlotTimers,
  emitSnapshotImmediate,
  finishSlot,
  flushSlotImmediate,
  notifyListChanged,
  persistSlotArchive,
  pushSlotNotice,
  spawnAndBindSlot,
  updateSlotRecord,
  updateSlotRecordSafe,
} from './slot-runtime.js';
import {
  canContinueRecord,
  computeRecordDiffSummary,
  ensureProcessCapacity,
  ensureWorkspaceNotRunning,
  inspectContext,
  recordExecutionRootOf,
  recordProjectRootOf,
  requireDriver,
  requireEnabledHarnessDefinition,
  requireHarnessDefinition,
  requireTrustedRecord,
  requireTrustedWorkspace,
  resolveTrustedOpenTarget,
  toViewSession,
  verifyExpectedWorkspace,
} from './trust-projection.js';

/** 外部审批请求默认到期时间（120 秒；到期自动按取消拒绝，绝不自动放行）。 */
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
/** 空闲外部子进程自动回收时间（30 分钟；回收后保留会话记录与只读展示快照）。 */
const DEFAULT_IDLE_REAP_MS = 30 * 60_000;

/**
 * `ExternalSessionService` 构造参数。
 *
 * 所有目录与环境注入均保持可显式覆写，供桌面主进程、本地守护进程与隔离单测共享同一套编排状态机。
 */
export interface ExternalSessionServiceOptions {
  /** 归档并释放活动槽位后，宿主按会话回收增量缓冲。 */
  readonly onSessionClosed?: (id: string) => void;
  /** 仅传输展示增量。没有注册消费者时保留原有命令行快照流程。 */
  readonly onDelta?: (delta: ExternalIncrementalDelta) => void;
  /** 用户状态根目录（缺省取 `os.homedir()`，外部配置与快照落于其下 `.kapibala/external`）。 */
  readonly homeDir?: string;
  /** 注入给可执行文件查找与 `envFrom` 转发的宿主环境变量快照（缺省读 `process.env`）。 */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  /** 可选自定义传输驱动覆盖表（未指定的传输类型默认挂载四套内置驱动）。 */
  readonly drivers?: Partial<Record<ExternalTransportKind, ExternalHarnessDriver>>;
  /** 自定义工作区物理路径信任判定钩子；缺省读取用户级 `settings.json` 中的信任列表。 */
  readonly isWorkspaceTrusted?: (workspaceRoot: string) => boolean;
  /** 人工审批卡片超时毫秒数（默认 120 秒，到期自动按取消拒绝）。 */
  readonly approvalTimeoutMs?: number;
  /** 空闲外部子进程保活毫秒数（默认 30 分钟，`<= 0` 时禁用自动空闲回收）。 */
  readonly idleTimeoutMs?: number;
  /** 全局并发外部子进程上限（默认 4 个）。 */
  readonly maxActiveProcesses?: number;
  /** 宿主级 Shadow Git 工作区检查点服务；注入后在外部代理每轮首尾自动捕获真实文件 Diff。 */
  readonly checkpoints?: CheckpointService;
  /** 宿主级受管 Git Worktree 服务；注入后复用其目录根与协调器做回链验真与并发协调。 */
  readonly worktrees?: WorktreeService;
  /** 横跨本地会话与外部代理会话的物理执行根互斥与移除门闩协调器；缺省取 `worktrees?.coordinator`。 */
  readonly executionCoordinator?: ExecutionRootCoordinator;
  /** 后台外部任务完成、失败或待审批时的事件钩子（供桌面宿主触发失焦通知或 Toast）。 */
  readonly onAttentionEvent?: (event: {
    readonly kind: 'approval_requested' | 'turn_completed' | 'turn_failed';
    readonly session: ViewExternalSession;
  }) => void;
  /** 可选宿主日志与审计记录器；在 `'host.external'` 域记录外部会话生命周期，并将人工审批决断写入 `audit` 通道。 */
  readonly eventLogger?: EventLogger;
}

/**
 * 外部代理工作台核心编排服务（CLI、本地 Daemon 与桌面 `DesktopHost` 共用真源）。
 *
 * 承担职责：
 * 1. 管理内置预设覆写、官方模板查询、自定义 `Local ACP Command` CRUD 与连接探测缓存；
 * 2. 强制执行 `isProjectTrusted`、全局 4 进程容量预占与同工作区单运行态外部会话互斥；
 * 3. 50ms 流式文本合并、120s 审批到期自动取消、30 分钟空闲子进程回收；
 * 4. 解耦「有界只读展示快照归档」与「`resumable` + `configDigest` 连续性恢复门禁」。
 */
export class ExternalSessionService {
  readonly homeDir: string;
  readonly registry: ExternalSessionRegistry;
  readonly drivers: Partial<Record<ExternalTransportKind, ExternalHarnessDriver>>;
  private readonly probeCache = new Map<string, ViewExternalHarnessProbe>();
  private readonly quotaQueries = new Map<string, Promise<ViewQuotaResult>>();
  readonly liveSlots = new Map<string, LiveSessionSlot>();
  readonly openingSessions = new Map<string, OpeningReservation>();
  private readonly activeProbes = new Set<{
    readonly abort: AbortController;
    readonly promise: Promise<unknown>;
  }>();
  readonly listSubscribers = new Set<(workspaceRoot?: string) => void>();
  readonly sessionSubscribers = new Map<string, Set<(snapshot: ViewExternalSnapshot) => void>>();
  readonly approvalTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly maxActiveProcesses: number;
  readonly checkpoints?: CheckpointService;
  readonly coordinator?: ExecutionRootCoordinator;
  readonly worktreesRoot: string;
  readonly harnessCache: HarnessResolutionCache;
  disposed = false;

  constructor(readonly options: ExternalSessionServiceOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.registry = new ExternalSessionRegistry({ homeDir: this.homeDir });
    this.harnessCache = new HarnessResolutionCache(this.homeDir, options.hostEnv);
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_REAP_MS;
    this.maxActiveProcesses = options.maxActiveProcesses ?? MAX_ACTIVE_EXTERNAL_PROCESSES;
    this.checkpoints = options.checkpoints;
    this.coordinator = options.executionCoordinator ?? options.worktrees?.coordinator;
    this.worktreesRoot =
      options.worktrees?.worktreesRoot ?? path.join(this.homeDir, '.kapibala', 'worktrees');
    this.drivers = {
      acp: new AcpStdioDriver({
        homeDir: this.homeDir,
        hostEnv: options.hostEnv,
      }),
      'claude-cli': new ClaudeCliDriver({
        homeDir: this.homeDir,
        hostEnv: options.hostEnv,
      }),
      'codex-app-server': new CodexAppServerDriver({
        homeDir: this.homeDir,
        hostEnv: options.hostEnv,
      }),
      'pi-rpc': new PiRpcDriver({
        homeDir: this.homeDir,
        hostEnv: options.hostEnv,
      }),
      ...options.drivers,
    };
  }

  /** 返回当前所有存活外部会话子进程的 PID 列表（供诊断与零孤儿进程校验）。 */
  getActiveSessionPids(): number[] {
    const pids: number[] = [];
    for (const slot of this.liveSlots.values()) {
      if (typeof slot.handle.pid === 'number' && slot.handle.pid > 0) {
        pids.push(slot.handle.pid);
      }
    }
    return pids;
  }

  async logExternal(
    level: LogLevel,
    event: string,
    sessionId: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    if (!this.options.eventLogger) return;
    try {
      await this.options.eventLogger.record({
        level,
        domain: 'host.external',
        event,
        sessionId,
        fields,
      });
    } catch {
      /* 运行日志异常不中断外部代理会话。 */
    }
  }

  async auditExternal(
    event: string,
    sessionId: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    if (!this.options.eventLogger) return;
    await this.options.eventLogger.recordAudit({
      level: 'info',
      domain: 'host.external',
      event,
      sessionId,
      fields,
    });
  }

  /** 注册或替换指定传输类型的驱动（供注入自定义驱动或单测替身）。 */
  registerDriver(driver: ExternalHarnessDriver): void {
    this.drivers[driver.transport] = driver;
  }

  /** 列出合并后的全部外部代理定义（按宿主环境自动评估未覆写内置预设的本机安装默认启用态）及官方 ACP Registry 模板。 */
  listHarnesses(): {
    readonly harnesses: (ViewExternalHarness & { readonly quotaSupported?: boolean })[];
    readonly templates: readonly ViewExternalTemplate[];
  } {
    const resolved = this.harnessCache.get().entries;
    const configCache = readHarnessConfigCache(this.homeDir);
    const harnesses = resolved.map(({ definition, hasOverride }) => {
      const probe = this.probeCache.get(definition.id);
      const cached = pickCachedHarnessConfigOptions(
        configCache,
        definition.id,
        computeHarnessConfigDigest(definition),
      );
      return {
        id: definition.id,
        name: definition.name,
        transport: definition.transport,
        command: definition.command,
        args: definition.args,
        envFrom: definition.envFrom ?? [],
        builtin: Boolean(definition.builtin),
        ...(definition.registryId ? { registryId: definition.registryId } : {}),
        hasOverride,
        enabled: definition.enabled,
        allowProgrammaticDispatch: definition.allowProgrammaticDispatch !== false,
        ...describeHarnessRestrictedReview(definition, probe),
        ...(findExternalQuotaAdapter(definition) ? { quotaSupported: true } : {}),
        ...(probe ? { probe } : {}),
        ...(cached
          ? { cachedConfigOptions: cached.options, cachedConfigUpdatedAt: cached.updatedAt }
          : {}),
      };
    });
    return {
      harnesses,
      templates: ACP_REGISTRY_TEMPLATES,
    };
  }

  /**
   * 在宿主管理的探测目录查询当前登录范围的额度。同一配置只合并在途查询，账户切换后的数据不从持久缓存回放。
   */
  async queryQuota(harnessId: string): Promise<ViewQuotaResult> {
    if (this.disposed) return { status: 'failed' };
    const definition = requireHarnessDefinition(this, harnessId);
    const adapter = findExternalQuotaAdapter(definition);
    if (!definition.enabled || !adapter) return { status: 'unsupported' };

    const key = computeHarnessConfigDigest(definition);
    const pending = this.quotaQueries.get(key);
    if (pending) return pending;

    const abort = new AbortController();
    const startedAt = Date.now();
    const promise = (async (): Promise<ViewQuotaResult> => {
      const cwd = path.join(getExternalStateDirPath(this.homeDir), 'probe-cwd');
      let result: ViewQuotaResult;
      try {
        fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
        result = await adapter.query({
          definition,
          cwd,
          homeDir: this.homeDir,
          hostEnv: this.options.hostEnv,
          signal: abort.signal,
        });
      } catch {
        result = { status: 'failed' };
      }
      await this.logExternal(
        result.status === 'failed' ? 'warn' : 'info',
        'external.quota_query',
        `quota:${definition.id}`,
        {
          harnessId: definition.id,
          quotaStatus: result.status,
          durationMs: Date.now() - startedAt,
        },
      );
      return result;
    })();
    const tracker = { abort, promise };
    this.quotaQueries.set(key, promise);
    this.activeProbes.add(tracker);
    try {
      return await promise;
    } finally {
      this.quotaQueries.delete(key);
      this.activeProbes.delete(tracker);
    }
  }

  /** 保存内置代理的增量覆写并使旧探测缓存失效；配置指纹变更后自动回收不匹配的存量会话并降级为只读归档。 */
  saveBuiltinOverride(id: string, override: BuiltinHarnessOverride): ViewExternalHarness[] {
    saveBuiltinHarnessOverride(id, override, { homeDir: this.homeDir });
    this.invalidateHarnessMapCache();
    this.probeCache.delete(id);
    deleteHarnessConfigCache(this.homeDir, id);
    this.reconcileLiveSlotsForHarness(id);
    notifyListChanged(this);
    return this.listHarnesses().harnesses;
  }

  /** 移除指定内置代理的全部磁盘增量覆写，恢复内置命令参数并回到按本机安装态决定默认启停。 */
  resetBuiltinOverride(id: string): ViewExternalHarness[] {
    resetBuiltinHarnessOverride(id, { homeDir: this.homeDir });
    this.invalidateHarnessMapCache();
    this.probeCache.delete(id);
    deleteHarnessConfigCache(this.homeDir, id);
    this.reconcileLiveSlotsForHarness(id);
    notifyListChanged(this);
    return this.listHarnesses().harnesses;
  }

  /** 显式持久化内置或自定义外部代理的启用状态；停用后同步关闭存活会话并拒绝新建或继续发送。 */
  toggleHarness(id: string, enabled: boolean): ViewExternalHarness[] {
    toggleExternalHarness(id, enabled, { homeDir: this.homeDir });
    this.invalidateHarnessMapCache();
    this.reconcileLiveSlotsForHarness(id);
    notifyListChanged(this);
    return this.listHarnesses().harnesses;
  }

  /** 新增或覆盖自定义 `Local ACP Command` 代理（校验阻断原型保留键、内置 ID 碰撞与敏感凭据误填）。 */
  saveCustomHarness(entry: CustomExternalHarnessInput): ViewExternalHarness[] {
    const trimmedId = entry.id.trim();
    upsertCustomExternalHarness(entry, { homeDir: this.homeDir });
    this.invalidateHarnessMapCache();
    this.probeCache.delete(trimmedId);
    deleteHarnessConfigCache(this.homeDir, trimmedId);
    this.reconcileLiveSlotsForHarness(trimmedId);
    notifyListChanged(this);
    return this.listHarnesses().harnesses;
  }

  /** 从磁盘配置移除指定自定义外部代理并回收其存活进程（历史归档仍保留只读可查）。 */
  deleteCustomHarness(id: string): ViewExternalHarness[] {
    removeCustomExternalHarness(id, { homeDir: this.homeDir });
    this.invalidateHarnessMapCache();
    this.probeCache.delete(id);
    deleteHarnessConfigCache(this.homeDir, id);
    this.reconcileLiveSlotsForHarness(id);
    notifyListChanged(this);
    return this.listHarnesses().harnesses;
  }

  /**
   * 对已保存代理或草稿配置执行真实非破坏性握手探测（按驱动默认 15s–20s 超时）。
   *
   * 信任门禁：当指定具体 `workspaceRoot` 时强制核验 `isProjectTrusted`；未指定时在受管 `probe-cwd` 空目录安全执行握手探测。
   */
  async testHarness(
    target: string | ExternalHarnessDefinition,
    workspaceRoot?: string,
    signal?: AbortSignal,
  ): Promise<ViewExternalHarnessProbe> {
    if (this.disposed) {
      throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话服务已关闭');
    }
    let probeCwd: string;
    if (workspaceRoot) {
      probeCwd = requireTrustedWorkspace(this, workspaceRoot);
    } else {
      // 未指定工作区时使用受管空目录而非系统根临时目录，防外部代理全盘扫描海量临时文件拖慢探测。
      probeCwd = path.join(getExternalStateDirPath(this.homeDir), 'probe-cwd');
      fs.mkdirSync(probeCwd, { recursive: true, mode: 0o700 });
    }

    const def = typeof target === 'string' ? requireHarnessDefinition(this, target) : target;
    const driver = this.drivers[def.transport];
    if (!driver) {
      const unsupported: ViewExternalHarnessProbe = {
        available: false,
        status: 'handshake_failed',
        loadSupported: false,
        reason: `传输驱动 '${def.transport}' 尚未在当前宿主实例注册`,
      };
      if (typeof target === 'string') this.probeCache.set(def.id, unsupported);
      return unsupported;
    }

    const probeAbort = new AbortController();
    const onParentAbort = (): void => {
      probeAbort.abort();
    };
    if (signal?.aborted) {
      probeAbort.abort();
    } else {
      signal?.addEventListener('abort', onParentAbort, { once: true });
    }

    const secrets = this.collectSecrets(probeCwd, def);
    const runPromise = driver.inspect(def, probeCwd, probeAbort.signal);
    const tracker = { abort: probeAbort, promise: runPromise };
    this.activeProbes.add(tracker);
    try {
      const result = await runPromise;
      const safeReason = result.reason ? redactText(result.reason, secrets) : undefined;
      const probe: ViewExternalHarnessProbe = {
        available: result.available,
        status: result.status,
        loadSupported: result.loadSupported,
        ...(result.agentName ? { agentName: result.agentName } : {}),
        ...(result.version ? { version: result.version } : {}),
        ...(safeReason ? { reason: safeReason } : {}),
        ...(result.loginHint ? { loginHint: result.loginHint } : {}),
        ...(result.installHint ? { installHint: result.installHint } : {}),
        ...(result.configOptions && result.configOptions.length > 0
          ? { configOptions: result.configOptions }
          : {}),
      };
      if (typeof target === 'string' && !this.disposed) {
        this.probeCache.set(def.id, probe);
        if (result.configOptions && result.configOptions.length > 0) {
          saveHarnessConfigCache(
            this.homeDir,
            def.id,
            computeHarnessConfigDigest(def),
            result.configOptions,
          );
        }
      }
      await this.logExternal('info', 'external.connection_probed', `probe:${def.id}`, {
        harnessId: def.id,
        driverKind: def.transport,
        probeStatus: result.status,
      });
      return probe;
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
      this.activeProbes.delete(tracker);
    }
  }

  /** 列出指定已信任工作区（或全部）外部会话摘要；默认排除已归档。 */
  listSessions(
    workspaceRoot?: string,
    options?: { readonly includeArchived?: boolean; readonly onlyArchived?: boolean },
  ): ViewExternalSession[] {
    const harnessMap = this.buildResolvedHarnessMap();
    const trustedCache = new Map<string, string | null>();
    const checkTrusted = (root: string): string | null => {
      if (trustedCache.has(root)) return trustedCache.get(root)!;
      try {
        const native = requireTrustedWorkspace(this, root);
        trustedCache.set(root, native);
        return native;
      } catch {
        trustedCache.set(root, null);
        return null;
      }
    };
    const isRecordAllowed = (rec: ExternalSessionRecord): boolean => {
      const projectRoot = recordProjectRootOf(this, rec);
      const trustedProject = checkTrusted(projectRoot);
      if (!trustedProject) return false;
      if (!rec.worktree) {
        return checkTrusted(rec.workspaceRoot) !== null;
      }
      try {
        requireTrustedRecord(this, rec, {
          allowRemovedWorktreeForReadOnly: true,
          trustedProjectRoot: trustedProject,
        });
        return true;
      } catch {
        return false;
      }
    };
    if (workspaceRoot) {
      const nativeRoot = requireTrustedWorkspace(this, workspaceRoot);
      trustedCache.set(workspaceRoot, nativeRoot);
      trustedCache.set(nativeRoot, nativeRoot);
      const records = this.registry.listRecords(nativeRoot, options);
      return records.filter(isRecordAllowed).map((rec) => toViewSession(this, rec, harnessMap));
    }
    const records = this.registry.listRecords(undefined, options);
    return records.filter(isRecordAllowed).map((rec) => toViewSession(this, rec, harnessMap));
  }

  /** 支持精确会话 ID 或唯一前缀解析（方便 CLI `/external show <前缀>` 交互）。 */
  resolveSessionId(idOrPrefix: string, workspaceRoot?: string): string {
    const trimmed = idOrPrefix.trim();
    if (!trimmed || isReservedObjectPropertyName(trimmed)) {
      throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', '外部会话 ID 非法');
    }
    const exact = this.registry.getRecord(trimmed);
    if (exact) {
      verifyExpectedWorkspace(this, recordProjectRootOf(this, exact), workspaceRoot);
      return trimmed;
    }
    const candidates = this.registry
      .listRecords(workspaceRoot)
      .filter((r) => r.id.startsWith(trimmed));
    if (candidates.length === 1) return candidates[0]!.id;
    if (candidates.length > 1) {
      throw new ExternalHarnessError(
        'EXTERNAL_CONFIG_INVALID',
        `外部会话前缀 '${trimmed}' 匹配到多个会话，请提供更长前缀`,
      );
    }
    throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', `未找到外部会话 '${trimmed}'`);
  }

  /** 读取外部会话实时或历史归档只读快照（已回收或已结束会话直接读 `snapshots/`，绝不白屏）。 */
  getSnapshot(sessionId: string, expectedWorkspaceRoot?: string): ViewExternalSnapshot {
    const resolvedId = this.resolveSessionId(sessionId, expectedWorkspaceRoot);
    const live = this.liveSlots.get(resolvedId);
    if (live) {
      requireTrustedRecord(this, live.record);
      verifyExpectedWorkspace(this, recordProjectRootOf(this, live.record), expectedWorkspaceRoot);
      return buildLiveSnapshot(this, live);
    }
    const record = this.registry.getRecord(resolvedId);
    if (!record) {
      throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', `未找到外部会话 '${sessionId}'`);
    }
    const { projectRoot: nativeRoot } = requireTrustedRecord(this, record, {
      allowRemovedWorktreeForReadOnly: true,
    });
    verifyExpectedWorkspace(this, nativeRoot, expectedWorkspaceRoot);
    const archive = this.registry.readArchive(resolvedId);
    const harnessMap = this.buildResolvedHarnessMap();
    const currentDef = harnessMap.get(record.harnessId);
    const secrets = this.collectSecrets(nativeRoot, currentDef);
    const viewSession = toViewSession(this, record, harnessMap);
    const configCache = viewSession.canContinue ? readHarnessConfigCache(this.homeDir) : undefined;
    const cached = pickCachedHarnessConfigOptions(
      configCache,
      record.harnessId,
      record.configDigest,
    );
    return buildArchivedExternalSnapshot({
      viewSession,
      archive,
      redact: (text: string) => redactText(text, secrets),
      cachedOptions: cached?.options,
    });
  }

  /** 在已信任工作区（或其受管 Git Worktree）创建并握手打开一个新的外部代理会话（处于 `'idle'` 态）。 */
  async openSession(
    input: {
      readonly workspaceRoot: string;
      /** 可选主项目物理根；传入 `worktree` 时缺省取 `worktree.projectRoot`，否则恒等于 `workspaceRoot`。 */
      readonly projectRoot?: string;
      /** 可选受管 Git Worktree 绑定；传入时子进程实际在 `worktree.worktreePath` 执行，空间归属与信任锚定 `projectRoot`。 */
      readonly worktree?: SessionWorktreeBinding;
      readonly harnessId: string;
      readonly title?: string;
      readonly customTitle?: boolean;
      readonly requireIdleWorkspace?: boolean;
      /** 可选的新建会话初始模型 ID（缺省走代理自身默认）。 */
      readonly modelId?: string;
      /** 可选的新建会话初始模式 ID（缺省走代理自身默认）。 */
      readonly modeId?: string;
      /** 可选的新建会话初始推理档位（缺省走代理自身默认）。 */
      readonly thoughtLevel?: string;
    },
    signal?: AbortSignal,
  ): Promise<ViewExternalSnapshot> {
    if (this.disposed) {
      throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话服务已关闭');
    }
    const {
      projectRoot: nativeProjectRoot,
      executionRoot: nativeExecutionRoot,
      worktree: normalizedWorktree,
    } = resolveTrustedOpenTarget(this, input.projectRoot, input.workspaceRoot, input.worktree);
    this.coordinator?.assertNotFenced(nativeExecutionRoot);
    if (input.requireIdleWorkspace) {
      ensureWorkspaceNotRunning(this, nativeExecutionRoot, '');
    }
    const def = requireEnabledHarnessDefinition(this, input.harnessId);
    ensureProcessCapacity(this);

    const driver = requireDriver(this, def.transport);
    const id = `ext_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = Date.now();
    const configDigest = computeHarnessConfigDigest(def);
    const secrets = this.collectSecrets(nativeProjectRoot, def);
    const hasExplicitTitle = Boolean(input.title?.trim());
    const customTitle = input.customTitle ?? hasExplicitTitle;
    const rawTitle = hasExplicitTitle ? input.title! : `${def.name} 任务`;
    const initialTitle =
      sanitizeDisplayText(redactText(rawTitle, secrets), 120) ?? `${def.name} 任务`;

    const initialConfig: ExternalConfigSelection[] = [];
    if (input.modelId?.trim()) {
      initialConfig.push({ category: 'model', value: input.modelId.trim() });
    }
    if (input.thoughtLevel?.trim()) {
      initialConfig.push({ category: 'thought_level', value: input.thoughtLevel.trim() });
    }
    if (input.modeId?.trim()) {
      initialConfig.push({ category: 'mode', value: input.modeId.trim() });
    }

    const initialRecord: ExternalSessionRecord = {
      id,
      harnessId: def.id,
      harnessName: def.name,
      transport: def.transport,
      workspaceRoot: nativeExecutionRoot,
      projectRoot: nativeProjectRoot,
      ...(normalizedWorktree ? { worktree: normalizedWorktree } : {}),
      configDigest,
      title: initialTitle,
      ...(customTitle ? { customTitle: true } : {}),
      status: 'starting',
      resumable: false,
      createdAt: now,
      updatedAt: now,
    };
    const warmupCheckpoint = this.checkpoints
      ? this.checkpoints
          .capturePreTurn({
            projectRoot: nativeProjectRoot,
            executionRoot: nativeExecutionRoot,
            sessionId: id,
            ordinal: 0,
            signal,
          })
          .catch(() => undefined)
      : Promise.resolve(undefined);
    const [slot] = await Promise.all([
      spawnAndBindSlot(this, {
        record: initialRecord,
        def,
        driver,
        secrets,
        ...(initialConfig.length > 0 ? { initialConfig } : {}),
        signal,
      }),
      warmupCheckpoint,
    ]);
    if (!slot.closing) armIdleTimer(this, slot);
    flushSlotImmediate(this, slot);
    await this.logExternal('info', 'external.session_opened', slot.record.id, {
      harnessId: slot.record.harnessId,
      driverKind: slot.record.transport,
      cwdDigest: digestLogPath(nativeExecutionRoot),
      pid: slot.handle.pid ?? null,
      status: slot.record.status,
    });
    return buildLiveSnapshot(this, slot);
  }

  /**
   * 在空闲态切换外部会话的模型、模式或推理档位。
   *
   * 边界与恢复语义：
   * - 运行中或待审批状态下拒绝切换（`EXTERNAL_SESSION_BUSY`），避免打乱在途请求；
   * - 若子进程已空闲回收且仍满足可恢复门禁，自动先恢复会话再下发切换命令；
   * - 切换成功后同步更新展示标签与本地配置目录缓存，并广播给所有订阅方。
   */
  async setSessionConfig(
    input: {
      readonly sessionId: string;
      readonly configId: string;
      readonly category: ViewExternalConfigCategory;
      readonly value: string;
      readonly expectedWorkspaceRoot?: string;
    },
    signal?: AbortSignal,
  ): Promise<ViewExternalSnapshot> {
    if (this.disposed) {
      throw new ExternalHarnessError('EXTERNAL_ABORTED', '外部会话服务已关闭');
    }
    const resolvedId = this.resolveSessionId(input.sessionId, input.expectedWorkspaceRoot);
    let slot = this.liveSlots.get(resolvedId);
    if (slot) {
      requireTrustedRecord(this, slot.record);
      verifyExpectedWorkspace(
        this,
        recordProjectRootOf(this, slot.record),
        input.expectedWorkspaceRoot,
      );
      if (slot.closing || slot.configuring || slot.launching || slot.record.status !== 'idle') {
        throw new ExternalHarnessError(
          'EXTERNAL_SESSION_BUSY',
          '当前外部代理正在运行或正在切换配置，请等待完成后再试',
        );
      }
      const currentDef = requireEnabledHarnessDefinition(this, slot.record.harnessId);
      if (computeHarnessConfigDigest(currentDef) !== slot.record.configDigest) {
        await this.closeSession(resolvedId).catch(() => {});
        slot = undefined;
      }
    }
    if (!slot) {
      const { record, def } = this.prepareResume(
        resolvedId,
        input.expectedWorkspaceRoot,
        '当前为外部代理只读历史归档，无法切换配置',
      );
      const driver = requireDriver(this, def.transport);
      slot = await spawnAndBindSlot(this, {
        record,
        def,
        driver,
        resume: true,
        signal,
      });
    }

    if (
      slot.closing ||
      slot.configuring ||
      slot.record.status === 'running' ||
      slot.record.status === 'waiting_approval' ||
      slot.record.status === 'cancelling' ||
      slot.record.status === 'starting'
    ) {
      throw new ExternalHarnessError(
        'EXTERNAL_SESSION_BUSY',
        '当前外部代理正在运行或正在切换配置，请等待完成后再试',
      );
    }
    const activeSlot = slot;
    const setConfigFn = activeSlot.handle.setConfigOption;
    if (!setConfigFn) {
      throw new ExternalHarnessError(
        'EXTERNAL_CONFIG_INVALID',
        `外部代理 '${activeSlot.record.harnessName}' 暂不支持会话内动态切换配置`,
      );
    }

    activeSlot.configuring = true;
    clearIdleTimer(this, activeSlot);
    try {
      const updated = await setConfigFn.call(
        activeSlot.handle,
        {
          configId: input.configId,
          category: input.category,
          value: input.value,
        },
        signal,
      );
      if (updated.configOptions && updated.configOptions.length > 0) {
        activeSlot.configOptions = updated.configOptions;
        mergeHarnessConfigCache(
          this.homeDir,
          activeSlot.record.harnessId,
          activeSlot.record.configDigest,
          updated.configOptions,
        );
      }
      const refreshedThoughtOpt = updated.configOptions?.find(
        (opt) => opt.category === 'thought_level',
      );
      const clearStaleThought =
        input.category === 'model' &&
        updated.thoughtLevelLabel === undefined &&
        (!refreshedThoughtOpt || refreshedThoughtOpt.options.length === 0);
      updateSlotRecordSafe(this, activeSlot, {
        ...(updated.modelLabel !== undefined ? { modelLabel: updated.modelLabel } : {}),
        ...(updated.modeLabel !== undefined ? { modeLabel: updated.modeLabel } : {}),
        ...(updated.thoughtLevelLabel !== undefined
          ? { thoughtLevelLabel: updated.thoughtLevelLabel }
          : clearStaleThought
            ? { thoughtLevelLabel: undefined }
            : {}),
      });
      flushSlotImmediate(this, activeSlot);
      return buildLiveSnapshot(this, activeSlot);
    } finally {
      activeSlot.configuring = false;
      if (
        !activeSlot.closing &&
        this.liveSlots.get(resolvedId) === activeSlot &&
        activeSlot.record.status === 'idle'
      ) {
        armIdleTimer(this, activeSlot);
      }
    }
  }

  /** 一步式创建外部会话；首轮发送前允许宿主绑定人工审批，轮次结算后统一解绑。 */
  async startSession(
    input: {
      readonly workspaceRoot: string;
      readonly projectRoot?: string;
      readonly worktree?: SessionWorktreeBinding;
      readonly harnessId: string;
      readonly prompt: string;
      readonly title?: string;
      readonly modelId?: string;
      readonly modeId?: string;
      readonly thoughtLevel?: string;
      readonly handoff?: { readonly fromTitle: string; readonly context: string };
      readonly references?: readonly ExternalPromptReferenceInput[];
      /** 首轮可能立即请求审批，监听必须在发送前安装；清理发生在正常、取消与失败路径。 */
      readonly beforePrompt?: (opened: ViewExternalSnapshot) => () => void | Promise<void>;
    },
    signal?: AbortSignal,
  ): Promise<ViewExternalSnapshot> {
    if (!input.prompt.trim()) {
      throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', '发送给外部代理的任务内容不能为空');
    }
    const opened = await this.openSession(
      {
        workspaceRoot: input.workspaceRoot,
        ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
        ...(input.worktree ? { worktree: input.worktree } : {}),
        harnessId: input.harnessId,
        title: input.title?.trim() || input.prompt,
        customTitle: Boolean(input.title?.trim()),
        requireIdleWorkspace: true,
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.modeId ? { modeId: input.modeId } : {}),
        ...(input.thoughtLevel ? { thoughtLevel: input.thoughtLevel } : {}),
      },
      signal,
    );
    let afterPrompt: (() => void | Promise<void>) | undefined;
    try {
      afterPrompt = input.beforePrompt?.(opened);
      return await this.promptSession(
        {
          sessionId: opened.session.id,
          text: input.prompt,
          ...(input.handoff ? { handoff: input.handoff } : {}),
          ...(input.references ? { references: input.references } : {}),
        },
        signal,
      );
    } catch (err) {
      const live = this.liveSlots.get(opened.session.id);
      if (
        live &&
        live.projector.getMessages().length === 0 &&
        !this.registry.hasArchive(opened.session.id)
      ) {
        await this.deleteSession(opened.session.id).catch(() => {});
      }
      throw err;
    } finally {
      await afterPrompt?.();
    }
  }

  /**
   * 同步完成信任/并发校验、离线恢复握手与用户消息入列，立即返回 `'running'` 快照并在后台推进该轮执行。
   *
   * 供桌面端非阻塞 RPC 使用，避免长耗时外部轮次或待审批挂起触发桌面 30s RPC 请求超时。
   */
  async dispatchPrompt(
    input: ExternalPromptInput,
    signal?: AbortSignal,
  ): Promise<ViewExternalSnapshot> {
    const { initialSnapshot, completion } = await this.prepareAndLaunchPrompt(input, signal);
    void completion.catch(() => {});
    return initialSnapshot;
  }

  /** 向外部会话发送一轮输入并等待该轮结算完成（支持离线恢复与结构化跨项目引用装配）。 */
  async promptSession(
    input: ExternalPromptInput,
    signal?: AbortSignal,
  ): Promise<ViewExternalSnapshot> {
    const { completion } = await this.prepareAndLaunchPrompt(input, signal);
    return completion;
  }

  private prepareAndLaunchPrompt(input: ExternalPromptInput, signal?: AbortSignal) {
    return prepareAndLaunchPrompt(this, input, signal);
  }

  /** 为外部代理会话生成优雅降级的只读上下文探针视图。 */
  inspectContext(sessionId: string): ViewContextInspection {
    return inspectContext(this, sessionId);
  }

  async approveSession(input: {
    readonly sessionId: string;
    readonly approvalId: string;
    readonly optionId?: string;
    readonly cancel?: boolean;
    readonly expectedWorkspaceRoot?: string;
  }): Promise<void> {
    const resolvedId = this.resolveSessionId(input.sessionId, input.expectedWorkspaceRoot);
    const slot = this.liveSlots.get(resolvedId);
    if (!slot || slot.closing) {
      throw new ExternalHarnessError('EXTERNAL_PROTOCOL_ERROR', '外部会话已关闭，审批单已失效');
    }
    requireTrustedRecord(this, slot.record);
    verifyExpectedWorkspace(
      this,
      recordProjectRootOf(this, slot.record),
      input.expectedWorkspaceRoot,
    );

    const entry = slot.approvals.get(input.approvalId);
    if (!entry) {
      throw new ExternalHarnessError(
        'EXTERNAL_APPROVAL_EXPIRED',
        '该外部审批请求已处理或已超时过期',
      );
    }

    if (!input.cancel && input.optionId) {
      const validOpt = entry.view.options.some((o) => o.optionId === input.optionId);
      if (!validOpt) {
        throw new ExternalHarnessError(
          'EXTERNAL_CONFIG_INVALID',
          `未知的审批选项 '${input.optionId}'`,
        );
      }
    }

    clearTimeout(entry.timer);
    slot.approvals.delete(input.approvalId);

    const finalizeSlot = () => {
      if (slot.approvals.size === 0 && slot.record.status === 'waiting_approval') {
        const nextStatus = slot.operation?.phase === 'running' ? 'running' : 'idle';
        updateSlotRecord(this, slot, { status: nextStatus });
        if (nextStatus === 'idle') {
          armIdleTimer(this, slot);
        }
      }
      flushSlotImmediate(this, slot);
    };

    try {
      if (input.cancel || !input.optionId) {
        await this.auditExternal('external.approval_decided', slot.record.id, {
          harnessId: slot.record.harnessId,
          driverKind: slot.record.transport,
          decision: 'deny',
          decisionSource: 'human',
          approvalChoice: 'cancel',
        });
        entry.respond({ outcome: 'cancelled' });
      } else {
        const chosen = entry.view.options.find((o) => o.optionId === input.optionId);
        const isDeny =
          chosen?.kind === 'reject_once' ||
          chosen?.kind === 'reject_always' ||
          Boolean(chosen?.kind?.startsWith('reject'));
        await this.auditExternal('external.approval_decided', slot.record.id, {
          harnessId: slot.record.harnessId,
          driverKind: slot.record.transport,
          decision: isDeny ? 'deny' : 'allow',
          decisionSource: 'human',
          approvalChoice: input.optionId,
        });
        entry.respond({ outcome: 'selected', optionId: input.optionId });
      }
    } catch (error) {
      // 审计落盘异常时仍须释放底层驱动审批等待并退出 waiting_approval，维持 fail-closed 且不挂死子进程。
      entry.respond({ outcome: 'cancelled' });
      finalizeSlot();
      throw error;
    }

    finalizeSlot();
  }

  /** 取消当前外部会话正在执行的轮次或握手启动。 */
  async cancelSession(sessionId: string, expectedWorkspaceRoot?: string): Promise<void> {
    const resolvedId = this.resolveSessionId(sessionId, expectedWorkspaceRoot);
    const opening = this.openingSessions.get(resolvedId);
    if (opening) {
      verifyExpectedWorkspace(this, opening.projectRoot, expectedWorkspaceRoot);
      opening.abort.abort();
      return;
    }
    const slot = this.liveSlots.get(resolvedId);
    if (!slot) return;
    verifyExpectedWorkspace(this, recordProjectRootOf(this, slot.record), expectedWorkspaceRoot);
    if (slot.closing) return;
    if (
      slot.record.status !== 'running' &&
      slot.record.status !== 'waiting_approval' &&
      slot.record.status !== 'starting'
    ) {
      return;
    }
    cancelAllSlotApprovals(this, slot);
    if (slot.operation) {
      slot.operation = { ...slot.operation, phase: 'cancelling' };
    }
    updateSlotRecord(this, slot, { status: 'cancelling' });
    flushSlotImmediate(this, slot);
    await slot.handle.cancel();
  }

  /** 主动关闭外部会话子进程，保留会话登记与只读展示快照归档。 */
  async closeSession(sessionId: string, expectedWorkspaceRoot?: string): Promise<void> {
    const resolvedId = this.resolveSessionId(sessionId, expectedWorkspaceRoot);
    const opening = this.openingSessions.get(resolvedId);
    if (opening) {
      verifyExpectedWorkspace(this, opening.projectRoot, expectedWorkspaceRoot);
      opening.abort.abort();
      await opening.settled;
      return;
    }
    const slot = this.liveSlots.get(resolvedId);
    if (!slot) {
      const rec = this.registry.getRecord(resolvedId);
      if (rec) {
        verifyExpectedWorkspace(this, recordProjectRootOf(this, rec), expectedWorkspaceRoot);
        if (rec.owner) {
          throw new ExternalHarnessError('EXTERNAL_SESSION_BUSY', '外部会话由另一个宿主持有');
        }
      }
      return;
    }
    verifyExpectedWorkspace(this, recordProjectRootOf(this, slot.record), expectedWorkspaceRoot);

    slot.closing ??= Promise.resolve()
      .then(async () => {
        clearSlotTimers(this, slot);
        cancelAllSlotApprovals(this, slot);
        await slot.handle.close();
        slot.projector.interruptTurn();
        slot.operation = undefined;
        finishSlot(this, slot, { status: 'ended', lastError: undefined });
        await this.logExternal('info', 'external.session_closed', slot.record.id, {
          harnessId: slot.record.harnessId,
          driverKind: slot.record.transport,
          status: 'ended',
        });
      })
      .catch((err) => {
        slot.closing = undefined;
        throw err;
      });
    await slot.closing;
  }

  /** 重命名外部代理会话（活跃或归档均支持）、回收空闲槽位让路审查及读取在途基线快照。 */
  renameSession = (input: {
    readonly sessionId: string;
    readonly title: string;
    readonly expectedWorkspaceRoot?: string;
  }) => executeExternalSessionRename(this.sessionOpsCtx(), input);
  reclaimIdleSlotForReview = (excludeSessionId?: string) =>
    reclaimIdleExternalSlot(this.sessionOpsCtx(), excludeSessionId);
  getActiveTurnBaseline(
    sessionId: string,
    expectedWorkspaceRoot?: string,
  ): ExternalActiveTurnBaseline | undefined {
    const resolvedId = this.resolveSessionId(sessionId, expectedWorkspaceRoot);
    const slot = this.liveSlots.get(resolvedId);
    if (!slot) return undefined;
    verifyExpectedWorkspace(this, recordProjectRootOf(this, slot.record), expectedWorkspaceRoot);
    return slot.activeTurnBaseline;
  }
  sessionOpsCtx(): ExternalSessionOpsContext {
    return {
      homeDir: this.homeDir,
      registry: this.registry,
      liveSlots: this.liveSlots,
      openingSessions: this.openingSessions,
      maxActiveProcesses: this.maxActiveProcesses,
      logger: this.options.eventLogger,
      resolveSessionId: this.resolveSessionId.bind(this),
      verifyWorkspace: (rec, r) => verifyExpectedWorkspace(this, recordProjectRootOf(this, rec), r),
      checkpoints: this.checkpoints,
      requireTrustedRecord: (rec, opts) => requireTrustedRecord(this, rec, opts),
      collectSecrets: (root, harnessId) =>
        this.collectSecrets(
          root,
          harnessId ? this.buildResolvedHarnessMap().get(harnessId) : undefined,
        ),
      updateSlotRecord: (slot, patch) => updateSlotRecord(this, slot as LiveSessionSlot, patch),
      flushSlotImmediate: (slot) => flushSlotImmediate(this, slot as LiveSessionSlot),
      closeSession: this.closeSession.bind(this),
      notifyListChanged: (rec) =>
        notifyListChanged(this, rec ? recordProjectRootOf(this, rec) : undefined),
    };
  }

  /** 逻辑归档、取消归档与物理删除外部代理会话。 */
  archiveSession = (id: string, root?: string) =>
    executeExternalSessionArchive(this.archiveCtx(), id, true, root);
  unarchiveSession = (id: string, root?: string) =>
    executeExternalSessionArchive(this.archiveCtx(), id, false, root);
  deleteSession = (id: string, root?: string) =>
    executeExternalSessionDelete(this.archiveCtx(), id, root);
  private archiveCtx() {
    return {
      registry: this.registry,
      liveSlots: this.liveSlots,
      openingSessions: this.openingSessions,
      closeSession: this.closeSession.bind(this),
      resolveSessionId: this.resolveSessionId.bind(this),
      verifyWorkspace: (rec: ExternalSessionRecord, r?: string) =>
        verifyExpectedWorkspace(this, recordProjectRootOf(this, rec), r),
      logger: this.options.eventLogger,
      notifyChanged: (rec?: ExternalSessionRecord) =>
        notifyListChanged(this, rec ? recordProjectRootOf(this, rec) : undefined),
      clearSubscribers: (sid: string) => void this.sessionSubscribers.delete(sid),
    };
  }

  listSessionCheckpoints = (sessionId: string, expectedWorkspaceRoot?: string) =>
    listExternalSessionCheckpoints(this.sessionOpsCtx(), sessionId, expectedWorkspaceRoot);
  diffSessionCheckpoints = (input: Parameters<typeof diffExternalSessionCheckpoints>[1]) =>
    diffExternalSessionCheckpoints(this.sessionOpsCtx(), input);

  /**
   * 仅将外部会话在指定轮次之后修改的归因磁盘文件还原到 `targetOrdinal` 水位（不伪造截断外部代理私有对话历史）。
   *
   * 失败边界：当外部会话正处于运行或待审批态时抛 `EXTERNAL_SESSION_BUSY` 拒绝回滚。
   */
  async restoreSessionCheckpoint(input: {
    readonly sessionId: string;
    readonly targetOrdinal: number;
    readonly force?: boolean;
    readonly expectedWorkspaceRoot?: string;
    readonly signal?: AbortSignal;
  }): Promise<RestoreCheckpointResult> {
    const resolvedId = this.resolveSessionId(input.sessionId, input.expectedWorkspaceRoot);
    const live = this.liveSlots.get(resolvedId);
    if (
      this.openingSessions.has(resolvedId) ||
      (live &&
        (live.closing ||
          live.configuring ||
          live.launching ||
          live.record.status === 'starting' ||
          live.record.status === 'running' ||
          live.record.status === 'waiting_approval' ||
          live.record.status === 'cancelling'))
    ) {
      throw new ExternalHarnessError(
        'EXTERNAL_SESSION_BUSY',
        '当前外部代理正在执行任务，请先停止或等待完成后再回滚文件',
      );
    }
    const record = live?.record ?? this.registry.getRecord(resolvedId);
    if (!record) {
      throw new ExternalHarnessError(
        'EXTERNAL_CONFIG_INVALID',
        `未找到外部会话 '${input.sessionId}'`,
      );
    }
    const { projectRoot, executionRoot } = requireTrustedRecord(this, record);
    verifyExpectedWorkspace(this, projectRoot, input.expectedWorkspaceRoot);
    if (record.archived)
      throw new ExternalHarnessError('EXTERNAL_PROTOCOL_ERROR', '请先取消归档再回滚文件');
    this.coordinator?.assertNotFenced(executionRoot);
    if (this.coordinator?.hasActiveRuns(executionRoot)) {
      throw new ExternalHarnessError(
        'EXTERNAL_WORKSPACE_BUSY',
        '当前工作目录仍有运行中的本地或外部任务，请先停止或等待完成后再回滚文件',
      );
    }
    if (!this.checkpoints) {
      return { status: 'noop', restoredFiles: [], deletedFiles: [] };
    }
    const coordHandle = this.coordinator?.trackActiveRun({
      executionRoot,
      ownerId: record.id,
      kind: 'checkpoint',
    });
    try {
      const res = await this.checkpoints.restore({
        projectRoot,
        executionRoot,
        sessionId: record.id,
        targetOrdinal: input.targetOrdinal,
        ...(input.force !== undefined ? { force: input.force } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (res.status === 'restored') {
        const nextDiffSummary = await computeRecordDiffSummary(this, record);
        if (live) {
          updateSlotRecordSafe(this, live, { diffSummary: nextDiffSummary });
          flushSlotImmediate(this, live);
        } else {
          try {
            this.registry.upsertRecord({
              ...record,
              diffSummary: nextDiffSummary,
              updatedAt: Date.now(),
            });
          } catch {
            /* ignore */
          }
          notifyListChanged(this, projectRoot);
        }
      }
      return res;
    } finally {
      coordHandle?.release();
    }
  }

  /** 订阅外部会话列表或代理配置变更通知。 */
  subscribeList(listener: (workspaceRoot?: string) => void): () => void {
    this.listSubscribers.add(listener);
    return () => {
      this.listSubscribers.delete(listener);
    };
  }

  /** 订阅指定外部会话的展示快照流更新。 */
  subscribeSession(
    sessionId: string,
    listener: (snapshot: ViewExternalSnapshot) => void,
  ): () => void {
    const resolvedId = this.resolveSessionId(sessionId);
    let set = this.sessionSubscribers.get(resolvedId);
    if (!set) {
      set = new Set();
      this.sessionSubscribers.set(resolvedId, set);
    }
    set.add(listener);
    return () => {
      const current = this.sessionSubscribers.get(resolvedId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.sessionSubscribers.delete(resolvedId);
      }
    };
  }

  /** 宿主停机清理：中止在途探测与握手、保存所有活动会话快照并两段式回收全部外部子进程树，确保零孤儿残留。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    const probes = [...this.activeProbes];
    for (const p of probes) {
      p.abort.abort();
    }
    const opening = [...this.openingSessions.values()];
    for (const entry of opening) {
      entry.abort.abort();
    }
    const activeIds = [...this.liveSlots.keys()];
    await Promise.allSettled([
      ...probes.map((p) => p.promise),
      ...opening.map((entry) => entry.settled),
      ...activeIds.map((id) => this.closeSession(id)),
    ]);
    this.listSubscribers.clear();
    this.sessionSubscribers.clear();
  }

  /** 握手恢复前重新验证物理目录、所有权及驱动配置。全程同步，避免并发请求跨过准入检查。 */
  prepareResume(
    resolvedId: string,
    expectedWorkspaceRoot: string | undefined,
    readOnlyMessage: string,
  ) {
    if (this.openingSessions.has(resolvedId)) {
      throw new ExternalHarnessError(
        'EXTERNAL_SESSION_BUSY',
        '当前外部会话正在握手恢复，请稍候再试',
      );
    }
    const record = this.registry.getRecord(resolvedId);
    if (!record) {
      throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', `未找到外部会话 '${resolvedId}'`);
    }
    const { executionRoot: nativeResumeExec } = requireTrustedRecord(this, record);
    if (normalizeProjectRoot(nativeResumeExec) !== normalizeProjectRoot(record.workspaceRoot)) {
      throw new ExternalHarnessError(
        'EXTERNAL_UNTRUSTED_WORKSPACE',
        `工作区目录物理身份已变更，拒绝恢复外部会话 '${resolvedId}'`,
      );
    }
    verifyExpectedWorkspace(this, recordProjectRootOf(this, record), expectedWorkspaceRoot);
    if (record.owner) {
      throw new ExternalHarnessError('EXTERNAL_SESSION_BUSY', '外部会话由另一个宿主持有');
    }
    const def = requireEnabledHarnessDefinition(this, record.harnessId);
    if (!canContinueRecord(this, record)) {
      throw new ExternalHarnessError('EXTERNAL_PROTOCOL_ERROR', readOnlyMessage);
    }

    ensureProcessCapacity(this);
    return { record, def, nativeResumeExec };
  }

  redactErrorInstance(err: unknown, secrets: readonly string[]): Error {
    if (err instanceof ExternalHarnessError) {
      const safeMsg = redactText(err.message, secrets);
      const safePublic = redactText(err.safeMessage, secrets);
      if (safeMsg === err.message && safePublic === err.safeMessage) {
        return err;
      }
      return new ExternalHarnessError(err.code, safeMsg, {
        retryPolicy: err.retryPolicy,
        safeMessage: safePublic,
        loginHint: err.loginHint,
        installHint: err.installHint,
        processTerminated: err.processTerminated,
      });
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return new ExternalHarnessError('EXTERNAL_PROTOCOL_ERROR', redactText(rawMsg, secrets));
  }

  collectSecrets(workspaceRoot: string, def?: ExternalHarnessDefinition): string[] {
    const base = loadCredentialSecrets(workspaceRoot, this.homeDir);
    const forwarded = resolveForwardedEnvSecrets(
      def?.envFrom,
      this.options.hostEnv,
      process.platform,
    );
    return forwarded.length > 0 ? [...new Set([...base, ...forwarded])] : base;
  }

  private invalidateHarnessMapCache(): void {
    this.harnessCache.invalidate();
  }

  buildResolvedHarnessMap(): ReadonlyMap<string, ExternalHarnessDefinition> {
    return this.harnessCache.getMap();
  }

  private reconcileLiveSlotsForHarness(harnessId: string): void {
    const currentDef = this.buildResolvedHarnessMap().get(harnessId);
    const nextDigest = currentDef?.enabled ? computeHarnessConfigDigest(currentDef) : undefined;
    for (const [sid, opening] of this.openingSessions) {
      if (opening.slot.record.harnessId === harnessId) {
        if (!nextDigest || opening.slot.record.configDigest !== nextDigest) {
          opening.abort.abort();
        }
      }
      void sid;
    }
    for (const [sid, slot] of this.liveSlots) {
      if (slot.record.harnessId === harnessId) {
        if (!nextDigest || slot.record.configDigest !== nextDigest) {
          void this.closeSession(sid).catch(() => {});
        }
      }
    }
  }
}
