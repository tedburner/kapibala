import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentRuntime,
  AgentSession,
  type ApprovalChannel,
  type CreateBranchWithSummaryOptions,
  type EventLogger,
  type ImageBlock,
  KapibalaError,
  type LogProcess,
  type ManagedSession,
  type PreparedTaskResult,
  type PrimaryModelRole,
  type QuestionHandler,
  type ScopedPermissionRuleEntry,
  SessionBusyError,
  type SessionEvent,
  SessionManager,
  type SessionMode,
  SessionReferenceReader,
  type SessionWorktreeBinding,
  WatchInbox,
  type WorkspaceLeaseCoordinator,
  builtinTools,
  defaultUserInstructionFiles,
  formatCurrencyLedger,
  sanitizeSessionTitle,
} from '@kiturone/kapibala';
import {
  McpOAuthCredentialStore,
  type McpPluginInstance,
  createMcpPlugin,
} from '@kiturone/kapibala-mcp';
import { toWireErrorCode } from '../protocol/index.js';
import type { BotSessionBinding } from './bots/binding.js';
import {
  type CapturePreTurnResult,
  CheckpointError,
  type CheckpointService,
  type RestoreCheckpointResult,
} from './checkpoint/index.js';
import { ContextInspector } from './context/index.js';
import { listDelegationSessions, readDelegationRequestEntries } from './delegations.js';
import { buildSessionEvidence } from './evidence.js';
import { createForkSkillLauncher } from './fork-skill-launcher.js';
import { publicHistory, resolveLocalTurnMeta } from './managed-history.js';
import { resolveCliMcpOptions } from './mcp.js';
import { BlobStore } from './media/index.js';
import { ProjectMemoryStore } from './memory/store.js';
import {
  CliModelBindings,
  ROUTABLE_MODEL_ROLES,
  collectConfiguredSecrets,
} from './model-bindings.js';
import { HostObservabilityHub } from './observability.js';
import { StreamingRedactor, redactText, sanitizeDisplayText } from './redaction.js';
import { McpServerApprovalStore, createApprovedStartAuthorizer } from './resource/mcp-approval.js';
import { PermissionsConfigService } from './resource/permissions-config.js';
import {
  type TurnModelBinding,
  handoffPrepareFrom,
  readTurnModelBinding,
  withTurnModelBinding,
} from './run-options.js';
import {
  applyManagedSessionSettings,
  attachManagedSessionCapabilities,
} from './session-capabilities.js';
import { readPersistedSessionRecords } from './session-records.js';
import { BUILTIN_PROFILES, type UserSettings, isProjectTrusted, loadSettings } from './settings.js';
import { getCliSkillOptions, hasProjectSkills } from './skills.js';
import { createCliSubagentResumer, createCliSubagentRunner } from './subagent-runner.js';

import type {
  PresentationEvent,
  PresentationState,
  ViewCheckpointItem,
  ViewContextInspection,
  ViewDiffSummary,
  ViewEvidence,
  ViewFileDiff,
  ViewPermissionRulesSnapshot,
  ViewTurnMeta,
  ViewWorktreeSummary,
} from '../view-model/index.js';
import type { StatusFacts } from '../view-model/status.js';
import { buildTodoState, projectHistory } from './history-projection.js';
import { type ManagedInspection, projectInspection } from './inspection.js';
import { PresentationStore } from './presentation-store.js';
import { createArtifactPolicy } from './preview-policy.js';
import { createRedactedSnapshotReader, redactPresentationChange } from './public-projection.js';
import { type ReferenceSelection, readReferenceBlocks } from './reference-blocks.js';
import { SessionPresentation, presentationScope } from './session-presentation.js';
import { projectStatusFacts } from './status-facts.js';
import { SessionApprovalHub } from './subagent-approval.js';
import { TaskObservation } from './task-observation.js';
import { WatchService, type WatchView } from './watch/service.js';
import { createWatchTools } from './watch/tools.js';
import {
  type ExecutionRootCoordinator,
  type ExecutionRunHandle,
  WorktreeError,
  type WorktreeService,
  verifyManagedWorktreeLink,
} from './worktree/index.js';

/** 只读加载工作区生效的凭证供标题等非会话出口脱敏；配置不可读时退化为空集。 */
import {
  ManagedHostError,
  type ManagedHostSession,
  type ManagedSessionConfiguration,
  type ManagedSessionOptions,
  hasProjectMcpConfig,
  loadCredentialSecrets,
} from './managed-session-types.js';
export {
  type ManagedHostSession,
  type ManagedSessionConfiguration,
  type ManagedSessionOptions,
  loadCredentialSecrets,
};

export async function createManagedSession(
  options: ManagedSessionOptions,
): Promise<ManagedHostSession> {
  return (await createManagedSessionResources(options)).managed;
}

/** 内部业务错误只暴露固定 code；cause 不属于公共展示或跨进程 DTO。 */
export async function createManagedSessionResources(
  options: ManagedSessionOptions,
  bot?: BotSessionBinding,
) {
  if (
    !path.isAbsolute(options.workspaceRoot) ||
    !path.isAbsolute(options.homeDirectory) ||
    (options.projectRoot !== undefined && !path.isAbsolute(options.projectRoot))
  )
    throw new ManagedHostError('ABSOLUTE_PATH_REQUIRED');
  if (!options.leaseCoordinator) throw new ManagedHostError('LEASE_COORDINATOR_REQUIRED');
  const homeDirectory = fs.realpathSync.native(options.homeDirectory);
  if (!fs.statSync(homeDirectory).isDirectory()) throw new ManagedHostError('HOME_UNAVAILABLE');
  const workspaceRoot = options.workspaceRoot;
  const conversationId = options.conversationId;
  const approval = options.approvalChannel;
  const leases = options.leaseCoordinator;
  const checkpoints = options.checkpoints;
  const worktrees = options.worktrees;
  const coordinator = options.executionCoordinator ?? worktrees?.coordinator;
  const observability =
    options.observability ??
    new HostObservabilityHub({
      homeDir: homeDirectory,
      process: options.process ?? 'cli',
    });
  const worktreesRoot =
    worktrees?.worktreesRoot ?? path.join(homeDirectory, '.kapibala', 'worktrees');
  const projectRoot = fs.realpathSync.native(options.projectRoot ?? workspaceRoot);
  if (!fs.statSync(projectRoot).isDirectory()) throw new ManagedHostError('WORKSPACE_UNAVAILABLE');
  const loaded = loadSettings({ cwd: projectRoot, homeDir: homeDirectory });
  const settings = applyManagedSessionSettings(
    loaded.settings,
    options.initialProfileId,
    options.forcedDenyTools,
  );
  const trusted = isProjectTrusted(settings, projectRoot);
  if (
    loaded.pendingProject ||
    (!trusted && (hasProjectSkills(projectRoot) || hasProjectMcpConfig(projectRoot)))
  )
    throw new ManagedHostError('TRUST_REQUIRED');
  const profile =
    settings.profiles.find((item) => item.id === settings.defaultModel) ??
    BUILTIN_PROFILES.find((item) => item.id === settings.defaultModel);
  if (!profile) throw new ManagedHostError('CONFIG_REQUIRED');
  let models: CliModelBindings;
  const sessionBindingOpts = { homeDir: homeDirectory, logger: observability.logger };
  try {
    models = CliModelBindings.forSession(
      settings,
      profile,
      conversationId ? { ...sessionBindingOpts, sessionId: conversationId } : sessionBindingOpts,
    );
  } catch {
    throw new ManagedHostError('CONFIG_REQUIRED');
  }
  if (!conversationId && options.worktree) {
    if (!fs.existsSync(options.worktree.worktreePath)) {
      throw new ManagedHostError('WORKSPACE_UNAVAILABLE');
    }
    if (
      !verifyManagedWorktreeLink({
        worktreesRoot,
        projectRoot,
        worktreePath: options.worktree.worktreePath,
      })
    ) {
      throw new WorktreeError(
        'WORKTREE_LINK_INVALID',
        `Managed worktree link verification failed for '${options.worktree.worktreePath}'`,
      );
    }
  }
  // 会话历史与跨会话引用桶始终锚定在 `projectRoot`，避免受管工作树会话分裂成孤立空间。
  const manager = new SessionManager({
    botId: bot?.meta.botId,
    workspaceRoot: projectRoot,
    homeDirectory,
    projectRootMode: 'exact',
    maxReadBytes: options.maxReadBytes,
    // 受管结果根目录：删除会话时联动清理对应结果子树。
    toolResultsDirectory: path.join(homeDirectory, '.kapibala', 'tool-results'),
  });
  let handle: ManagedSession | undefined;
  let session: AgentSession | undefined;
  let runtime: AgentRuntime | undefined;
  let currentSessionId = conversationId ?? 'host';
  const resolveSessionId = () => currentSessionId;
  const permissionLogger = observability.forDomain('host.permission', resolveSessionId);
  const permissionsConfig = new PermissionsConfigService({
    homeDir: homeDirectory,
    projectRoot,
    eventLogger: permissionLogger,
    sessionId: resolveSessionId,
  });
  const approvalHub = new SessionApprovalHub(approval, {
    eventLogger: permissionLogger,
    sessionId: resolveSessionId,
  });
  const rootApproval = approvalHub.createRootChannel();
  // 监视服务先于装配完成进入 liveServices；创建失败时也要停掉它，避免泄漏进全局并发统计。
  let watches: WatchService | undefined;
  try {
    try {
      handle = conversationId
        ? await manager.open(conversationId, { autoUpgradeLegacy: true })
        : await manager.create({ worktree: options.worktree, botMeta: bot?.meta });
    } catch (error) {
      const code = toWireErrorCode(error);
      if (code === 'SESSION_BUSY' || code === 'SESSION_NOT_FOUND')
        throw new ManagedHostError(code, error);
      throw error;
    }
    currentSessionId = handle.conversationId;
    if (
      bot &&
      (handle.header.botMeta?.role !== bot.meta.role ||
        handle.header.botMeta.botId !== bot.meta.botId ||
        (bot.meta.role === 'home' && handle.header.worktree))
    )
      throw new ManagedHostError('BOT_SESSION_MISMATCH');
    const persistedWorktree: SessionWorktreeBinding | undefined =
      typeof handle.store.getWorktreeBinding === 'function'
        ? handle.store.getWorktreeBinding()
        : handle.header.worktree;
    const sessionWorktree: SessionWorktreeBinding | undefined = conversationId
      ? persistedWorktree
      : (persistedWorktree ?? options.worktree);
    let executionRoot: string;
    let worktreeMissing = false;
    if (bot?.meta.role === 'home' && sessionWorktree)
      throw new ManagedHostError('BOT_SESSION_MISMATCH');
    if (sessionWorktree) {
      if (fs.existsSync(sessionWorktree.worktreePath)) {
        if (
          !verifyManagedWorktreeLink({
            worktreesRoot,
            projectRoot,
            worktreePath: sessionWorktree.worktreePath,
          })
        ) {
          throw new WorktreeError(
            'WORKTREE_LINK_INVALID',
            `Managed worktree link verification failed for '${sessionWorktree.worktreePath}'`,
          );
        }
        executionRoot = fs.realpathSync.native(sessionWorktree.worktreePath);
      } else if (!conversationId) {
        throw new ManagedHostError('WORKSPACE_UNAVAILABLE');
      } else {
        // 既有会话绑定的受管工作树已被删除：仅以只读方式打开历史，禁止落到主仓执行任何工具或写盘。
        worktreeMissing = true;
        executionRoot = projectRoot;
      }
    } else {
      executionRoot = fs.realpathSync.native(workspaceRoot);
      if (!fs.statSync(executionRoot).isDirectory())
        throw new ManagedHostError('WORKSPACE_UNAVAILABLE');
    }
    const root = executionRoot;
    const viewWorktree: ViewWorktreeSummary | undefined = sessionWorktree
      ? {
          id: sessionWorktree.id,
          projectRoot: sessionWorktree.projectRoot,
          worktreePath: sessionWorktree.worktreePath,
          branch: sessionWorktree.branch,
          baseRef: sessionWorktree.baseRef,
          baseCommit: sessionWorktree.baseCommit,
          createdAt: sessionWorktree.createdAt,
          ...(worktreeMissing ? { missing: true } : {}),
        }
      : undefined;
    const preference = settings.shell?.preference ?? 'auto';
    // 会话级记忆优先：同一会话重开后沿用上次显式切换的档位；
    // 同时从历史 `run_started` 记录恢复每一轮实际使用的模型与角色，不被后续切换覆盖。
    const { persistedMode, turnRecords } = await readPersistedSessionRecords(handle.store);
    const blobStore =
      options.blobStore ??
      new BlobStore({
        homeDir: homeDirectory,
        eventLogger: observability.forDomain('core.media', handle.conversationId),
        sessionId: handle.conversationId,
      });
    const resolveImageBlob = blobStore.createBlobResolver();
    const stageImageBlob = blobStore.createBlobStager(handle.conversationId);
    const resolveSubagentScopedRules = (): ScopedPermissionRuleEntry[] => {
      const sessionRules: ScopedPermissionRuleEntry[] = (
        session?.getSessionPermissionRules() ?? []
      ).map((rule) => ({ scope: 'session', rule }));
      return [...sessionRules, ...permissionsConfig.getEffectiveScopedRules()];
    };
    const subagentDeps = () => ({
      homeDirectory,
      manager,
      models,
      settings,
      preference,
      isTrusted: trusted,
      approvalChannel: approval,
      approvalHub,
      runtime,
      leaseCoordinator: leases,
      eventLogger: observability.logger,
      resolvePermissionRuleEntries: resolveSubagentScopedRules,
      resolveImageBlob,
      stageImageBlob,
      ...(coordinator ? { executionCoordinator: coordinator } : {}),
    });
    runtime = new AgentRuntime({
      runner: (...args) => createCliSubagentRunner(subagentDeps())(...args),
      // 续聊与首次派发共享同一租约、审批中枢、权限规则源、图片库与模型装配，避免独立入口绕过父宿主安全边界。
      resumer: (...args) => createCliSubagentResumer(subagentDeps())(...args),
      ...(worktrees ? { worktreeProvider: worktrees.asSubagentWorktreeProvider() } : {}),
      // 进程重启后从委派头重建幂等索引，同一 requestId 不重复派发。
      restoredRequests: readDelegationRequestEntries(manager),
      validateModelOverride: (id) => settings.profiles.some((item) => item.id === id),
      outboxPath: path.join(projectRoot, '.kapibala/outbox.jsonl'),
    });
    // 项目记忆按逻辑项目根共享；损坏或不可读时仍允许创建会话。
    const memoryStore = new ProjectMemoryStore({
      homeDirectory,
      workspaceRoot: projectRoot,
      projectRootMode: 'exact',
      eventLogger: observability.logger,
    });
    let memoryInjection: string | undefined;
    try {
      memoryInjection = bot?.omitProject ? undefined : memoryStore.readInjectionSync();
    } catch {
      memoryInjection = undefined;
    }
    if (bot) memoryInjection = [memoryInjection, bot.instructions].filter(Boolean).join('\n');
    session = new AgentSession({
      omitProjectInstructions: bot?.omitProject,
      planOrigin: options.planOrigin,
      nonInteractiveReadOnly: options.nonInteractiveReadOnly,
      userInstructionsPaths: bot ? [] : defaultUserInstructionFiles(homeDirectory),
      ...(memoryInjection ? { projectMemory: memoryInjection } : {}),
      loggingDirectory: path.join(homeDirectory, '.kapibala'),
      auditRecoveryDirectory: path.join(homeDirectory, '.kapibala/audit'),
      eventLogger: observability.logger,
      toolResultsDirectory: path.join(homeDirectory, '.kapibala', 'tool-results'),
      workspaceRoot: root,
      executionCwd: root,
      projectRoot,
      store: handle.store,
      conversationId: handle.conversationId,
      defaultProfile: models.defaultBinding.profile,
      defaultProvider:
        bot?.guard(models.defaultBinding.profile, models.defaultBinding.provider) ??
        models.defaultBinding.provider,
      approvalChannel: rootApproval,
      ...(options.questionHandler ? { questionHandler: options.questionHandler } : {}),
      resolveImageBlob,
      stageImageBlob,
      leaseCoordinator: leases,
      permissionRules: bot
        ? [...bot.rules, ...(settings.permissionRules ?? [])]
        : settings.permissionRules,
      resolvePermissionRuleEntries: () => permissionsConfig.getEffectiveScopedRules(),
      onPersistApprovalRule: async (scope, rule) => {
        await permissionsConfig.upsertRule(scope, rule);
      },
      retry: { maxRetries: 2, allowMidStreamRetry: true },
      resolveModelPricing: (modelId) =>
        settings.profiles.find((p) => p.id === modelId)?.pricing ??
        BUILTIN_PROFILES.find((p) => p.id === modelId)?.pricing,
      mode:
        bot?.mode ??
        persistedMode ??
        (settings.permissionMode === 'FullAccess'
          ? 'Approval'
          : (settings.permissionMode ?? 'Approval')),
      skills:
        bot || options.nonInteractiveReadOnly
          ? undefined
          : getCliSkillOptions(settings, {
              cwd: root,
              projectRoot,
              homeDir: homeDirectory,
              pluginLogger: observability.forDomain('host.plugin', handle.conversationId),
              sessionId: handle.conversationId,
            }),
      // Fork 技能与 CLI 共用两阶段事务：受理即返回，父提交后异步激活，桌面/本地宿主不再退化为不可用。
      forkSkillLauncher:
        bot || options.nonInteractiveReadOnly
          ? undefined
          : createForkSkillLauncher({
              runtime: runtime!,
              leaseCoordinator: leases,
              sessionId: handle.conversationId,
              workspaceRoot: root,
              executionCwd: root,
            }),
    });
    if (bot) {
      if (worktreeMissing) throw new ManagedHostError('WORKTREE_MISSING');
      for (const tool of bot.tools(handle.conversationId)) session.tools.register(tool);
    } else if (options.nonInteractiveReadOnly) {
      if (!worktreeMissing)
        for (const tool of builtinTools)
          if (['read_file', 'glob', 'grep'].includes(tool.name)) session.tools.register(tool);
    } else if (!worktreeMissing) {
      attachManagedSessionCapabilities({
        boardScheduler: options.boardScheduler,
        activeBranch: handle.store.getActiveBranchId.bind(handle.store),
        session,
        root,
        projectRoot,
        homeDirectory,
        conversationId: handle.conversationId,
        preference,
        disableShell: settings.shell?.enabled === false,
        trusted,
        runtime,
        memoryStore,
        observability,
        worktrees: options.worktrees,
        getExternal: options.getExternal,
        rootApproval,
      });
    }
    models.attach(session, undefined, true, bot?.guard);
    const mcp = resolveCliMcpOptions({
      noMcp: !!bot || options.nonInteractiveReadOnly,
      projectRoot,
      homeDir: homeDirectory,
      isProjectTrusted: trusted,
    });
    if (mcp.diagnostics.some((item) => item.severity === 'error'))
      throw new Error('MCP_CONFIG_INVALID');
    let mcpPlugin: McpPluginInstance | undefined;
    // 累计仅使用 Provider 明确提供的 usage；任一请求缺失时保持未知，避免把默认零当账单。
    let runUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let hasUsage = false;
    let usageComplete = true;
    let awaitingUsage = false;
    const inspectionListeners = new Set<() => void>();
    const inspectionChanged = () => {
      for (const listener of inspectionListeners) {
        try {
          listener();
        } catch {
          /* 观察者不影响执行。 */
        }
      }
    };
    let mountMcp: ((signal: AbortSignal) => Promise<void>) | undefined;
    if (mcp.enabled && mcp.servers.size) {
      const mcpSession = session;
      const mcpApprovals = new McpServerApprovalStore({
        homeDir: homeDirectory,
        projectRoot,
        eventLogger: observability.forDomain('host.mcp', mcpSession.conversationId),
        sessionId: mcpSession.conversationId,
      });
      mountMcp = async (runSignal) => {
        mcpPlugin = createMcpPlugin(mcp.servers, {
          oauthStore: new McpOAuthCredentialStore({
            homeDirectory,
            safeStorageCodec: options.mcpOAuthCodec,
          }),
          eventLogger: observability.forDomain('host.mcp', mcpSession.conversationId),
          sessionId: mcpSession.conversationId,
          authorizer: createApprovedStartAuthorizer({
            store: mcpApprovals,
            eventLogger: observability.forDomain('host.mcp', mcpSession.conversationId),
            sessionId: mcpSession.conversationId,
            entries: mcp.servers,
            fallback: async (descriptor, signal) => {
              inspectionChanged();
              const choice = await rootApproval.requestApproval(
                {
                  toolName: 'mcp_start',
                  rootDir: root,
                  capabilities: descriptor.type === 'stdio' ? ['exec'] : ['net:outbound'],
                  input: { ...descriptor },
                  sessionAllowed: true,
                },
                signal ? AbortSignal.any([signal, runSignal]) : runSignal,
              );
              if (choice === 'cancel') return 'deny_once';
              if (choice === 'allow_project' || choice === 'allow_global') return 'allow_session';
              return choice;
            },
          }),
        });
        try {
          await mcpSession.use(mcpPlugin);
        } finally {
          inspectionChanged();
        }
      };
    }
    await session.init();
    const current = session;
    const ownedHandle = handle;
    const ownedRuntime = runtime;
    const credentials = collectConfiguredSecrets(settings, homeDirectory);
    const redact = (text: string) => redactText(text, credentials);
    // 引用读取器与会话同源（同一 home 下的 sessions 目录）；无状态、可跨运行复用。
    const referenceReader = new SessionReferenceReader({ homeDirectory });
    const identity = {
      conversationId: handle.conversationId,
      branchId: handle.store.getActiveBranchId(),
      viewEpoch: 1,
    };
    // 产物识别绑定本次会话的工作区与主目录：允许根与 `~/.kapibala` 排除都在这里固定，
    // 投影层只拿到纯函数，不接触全局状态或当前进程目录。
    const artifactPolicy = createArtifactPolicy({ workspaceRoot: root, homeDirectory });
    const turnMetaByInteraction = new Map<string, ViewTurnMeta>();
    for (const entry of turnRecords) {
      turnMetaByInteraction.set(
        entry.interactionId,
        resolveLocalTurnMeta(entry.modelId, entry.modelRole, settings),
      );
    }
    const computeSessionDiffSummary = async (): Promise<ViewDiffSummary | undefined> => {
      if (!checkpoints || worktreeMissing) return undefined;
      try {
        const records = await checkpoints.listCheckpoints({
          projectRoot,
          executionRoot: root,
          sessionId: ownedHandle.conversationId,
        });
        if (records.length === 0) return undefined;
        const totalChanged = records.reduce((sum, item) => sum + item.changedFiles.length, 0);
        if (totalChanged === 0) return undefined;
        if (records.length === 1) {
          return { additions: records[0]!.additions, deletions: records[0]!.deletions };
        }
        const diffRes = await checkpoints.diff({
          projectRoot,
          executionRoot: root,
          sessionId: ownedHandle.conversationId,
        });
        if (!diffRes.available || diffRes.files.length === 0) return undefined;
        return { additions: diffRes.additions, deletions: diffRes.deletions };
      } catch {
        return undefined;
      }
    };
    const initialDiffSummary = conversationId ? await computeSessionDiffSummary() : undefined;
    const presentation = new PresentationStore(
      identity,
      projectHistory(current.getHistory(), presentationScope(identity), redact, {
        artifacts: artifactPolicy,
        usageByMessageId: current.getMessageUsages(),
        turnMetaByInteraction,
      }),
      buildTodoState(current.getHistory(), redact),
      {
        ...(viewWorktree ? { worktree: viewWorktree } : {}),
        ...(initialDiffSummary ? { diffSummary: initialDiffSummary } : {}),
      },
    );
    const tasks = new TaskObservation(
      ownedRuntime,
      {
        parentSessionId: handle.conversationId,
        branchId: identity.branchId,
      },
      inspectionChanged,
    );
    const stopInspectionEvents = presentation.subscribeEvents((event) => {
      if (event.change.type !== 'append') inspectionChanged();
    });
    let selectedDefaultId = profile.id;
    let selectedProfileId = profile.id;
    let selectedRole: PrimaryModelRole = 'default';
    let activeProjection: SessionPresentation | undefined;
    let activeController: AbortController | undefined;
    let activeDone: Promise<void> | undefined;
    let disposed = false;
    let closing = false;
    let restoringCheckpoint = false;
    const assertIdle = () => {
      if (disposed || closing) throw new ManagedHostError('SESSION_CLOSED');
      if (activeController || current.isBusy() || restoringCheckpoint)
        throw new ManagedHostError('SESSION_BUSY');
    };
    const refresh = (configuration: ManagedSessionConfiguration = {}) => {
      assertIdle();
      if (bot) {
        if (Object.keys(configuration).length)
          throw new ManagedHostError('BOT_CONFIGURATION_FROZEN');
        bot.authorize();
        return;
      }
      const latest = loadSettings({ cwd: projectRoot, homeDir: homeDirectory });
      if (
        latest.pendingProject ||
        (!isProjectTrusted(latest.settings, projectRoot) &&
          (hasProjectSkills(projectRoot) || hasProjectMcpConfig(projectRoot)))
      )
        throw new ManagedHostError('TRUST_REQUIRED');
      const role = configuration.role ?? selectedRole;
      const defaultId =
        configuration.profileId && role === 'default' ? configuration.profileId : selectedDefaultId;
      const id =
        configuration.profileId ??
        (configuration.role && role !== selectedRole
          ? role === 'default'
            ? defaultId
            : latest.settings.modelRouting?.[role]
          : selectedProfileId);
      const selected = latest.settings.profiles.find((item) => item.id === id);
      const defaultProfile = latest.settings.profiles.find((item) => item.id === defaultId);
      if (!selected || !defaultProfile) throw new ManagedHostError('PROFILE_UNAVAILABLE');
      const nextSettings = {
        ...latest.settings,
        modelRouting: {
          ...latest.settings.modelRouting,
          ...(role === 'default' ? {} : { [role]: selected.id }),
        },
      };
      const nextModels = CliModelBindings.forSession(nextSettings, defaultProfile, {
        ...sessionBindingOpts,
        sessionId: managed.conversationId,
      });
      if (!nextModels.hasRole(role)) throw new ManagedHostError('PROFILE_UNAVAILABLE');
      // 所有目标先完成校验；未配置的角色明确回到本次 default，不能留住旧凭证绑定。
      for (const route of ROUTABLE_MODEL_ROLES)
        if (nextSettings.modelRouting?.[route] && !nextModels.hasRole(route))
          throw new ManagedHostError('PROFILE_UNAVAILABLE');
      current.switchModel(
        nextModels.defaultBinding.profile,
        'default',
        nextModels.defaultBinding.provider,
      );
      for (const route of ROUTABLE_MODEL_ROLES)
        if (!nextModels.hasRole(route))
          current.switchModel(
            nextModels.defaultBinding.profile,
            route,
            nextModels.defaultBinding.provider,
          );
      nextModels.attach(current, role);
      if (configuration.mode !== undefined && configuration.mode !== 'Plan')
        current.switchMode(configuration.mode);
      // 旧值在会话生存期保留，仅供公共输出打码；不把旧凭证带回模型配置。
      for (const secret of collectConfiguredSecrets(nextSettings, homeDirectory))
        if (!credentials.includes(secret)) credentials.push(secret);
      Object.assign(settings, nextSettings);
      models = nextModels;
      selectedDefaultId = defaultId;
      selectedProfileId = selected.id;
      selectedRole = role;
      inspectionChanged();
    };
    // 独立记录运行时与会话的清理状态；全部成功后才释放存储锁，失败重试补做未完成步骤。
    let runtimeClosed = false;
    let sessionDestroyed = false;
    let handleReleased = false;
    let disposal: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
      if (disposal) return disposal;
      closing = true;
      disposal = (async () => {
        activeController?.abort();
        approvalHub.dispose();
        // 无条件优先释放监视器与后台任务句柄，避免后续 runtime/session 清理抛错导致定时器与 watcher 泄漏。
        tasks.close();
        watches?.dispose();
        const failures: unknown[] = [];
        try {
          await cancelChildren();
        } catch (error) {
          failures.push(error);
        }
        await activeDone;
        if (!runtimeClosed) {
          try {
            await ownedRuntime.close();
            runtimeClosed = true;
          } catch (error) {
            failures.push(error);
          }
        }
        if (!sessionDestroyed) {
          try {
            await current.destroy();
            sessionDestroyed = true;
          } catch (error) {
            failures.push(error);
          }
        }
        if (runtimeClosed && sessionDestroyed && !handleReleased) {
          try {
            await ownedHandle.release();
            handleReleased = true;
          } catch (error) {
            failures.push(error);
          }
        }
        if (handleReleased) {
          disposed = true;
          stopInspectionEvents();
          inspectionListeners.clear();
          presentation.close();
        }
        if (failures.length) throw new ManagedHostError('SESSION_CLEANUP_FAILED', failures[0]);
      })().catch((error) => {
        disposal = undefined;
        throw error;
      });
      return disposal;
    };
    const cancelChildren = async () => {
      await Promise.all(
        ownedRuntime
          .listTasks({ status: 'active' })
          .map((task) => ownedRuntime.cancelTask(task.agentId, 'Host cancelled')),
      );
    };
    const syncExternalPresentation = () => {
      const snap = presentation.snapshot();
      if (snap.operation && snap.operation.phase !== 'idle') return;
      const activeBranch = ownedHandle.store.getActiveBranchId();
      if (snap.identity.branchId !== activeBranch) return;
      const scope = presentationScope(snap.identity);
      const knownIds = new Set(snap.messages.map((item) => item.id));
      const projected = projectHistory(current.getHistory(), scope, redact, {
        artifacts: artifactPolicy,
        usageByMessageId: current.getMessageUsages(),
        turnMetaByInteraction,
      });
      for (const message of projected) {
        if (knownIds.has(message.id)) continue;
        presentation.dispatch({
          ...snap.identity,
          sequence: presentation.snapshot().sequence + 1,
          change: { type: 'message_committed', message },
        });
      }
    };
    const emitDiffSummary = (diffSummary: ViewDiffSummary | undefined): void => {
      presentation.dispatch({
        ...presentation.snapshot().identity,
        sequence: presentation.snapshot().sequence + 1,
        change: { type: 'diff_summary_changed', diffSummary },
      });
    };
    const run = async function* (
      input: string,
      signal?: AbortSignal,
      skillName?: string,
      prepare?: () => Promise<PreparedTaskResult>,
      runOptions?: {
        /** 重试：先预检绑定、MCP 与可选文件冲突回滚，再截断目标轮次并无损重跑。 */
        readonly regenerate?: boolean;
        readonly restoreFiles?: boolean;
        readonly forceRestore?: boolean;
        readonly targetMessageId?: string;
        readonly onBeforeModelStart?: () => void;
        readonly allowMidStreamRetry?: boolean;
        readonly attachments?: readonly ImageBlock[];
        /** 单轮主任务绑定；缺省走会话角色解析。 */
        readonly turnModelBinding?: TurnModelBinding;
      },
    ): AsyncGenerator<SessionEvent> {
      if (worktreeMissing) {
        throw new WorktreeError(
          'WORKTREE_MISSING',
          `Bound worktree directory no longer exists: '${sessionWorktree?.worktreePath ?? ''}'. Rebind execution root before continuing.`,
        );
      }
      const regenerate = runOptions?.regenerate;
      refresh();
      (
        current as AgentSession & {
          setRetryOptions?: (retry?: {
            maxRetries?: number;
            allowMidStreamRetry?: boolean;
          }) => void;
        }
      ).setRetryOptions?.({
        maxRetries: 2,
        allowMidStreamRetry: runOptions?.allowMidStreamRetry ?? true,
      });
      current.validatePrimaryBinding(selectedRole);
      coordinator?.assertNotFenced(root);
      const controller = new AbortController();
      activeController = controller;
      let complete!: () => void;
      activeDone = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const combinedSignal = signal
        ? AbortSignal.any([controller.signal, signal])
        : controller.signal;
      let execRunHandle: ExecutionRunHandle | undefined;
      let projected: SessionPresentation | undefined;
      let rewoundState:
        | {
            branchId: string;
            previousBranchId: string;
            historyLengthAfterRewind: number;
          }
        | undefined;
      let effectiveInput = input;
      let effectiveSkillName = skillName;
      let effectivePrepare = prepare;
      let effectiveAttachments = runOptions?.attachments;
      let replaceHistory = false;
      let nextBranchId: string | undefined;
      let turnOrdinal = 0;
      let preTurnPromise: Promise<CapturePreTurnResult | undefined> | undefined;
      let preTurnResult: CapturePreTurnResult | undefined;
      let preTurnResolved = false;
      runUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      hasUsage = false;
      usageComplete = true;
      awaitingUsage = false;
      let failure: unknown;
      try {
        if (coordinator) {
          execRunHandle = await coordinator.acquireMutatingLease({
            executionRoot: root,
            ownerId: ownedHandle.conversationId,
            kind: 'native',
            signal: combinedSignal,
          });
        }
        if (regenerate && mountMcp) {
          const mount = mountMcp;
          await mount(combinedSignal);
          mountMcp = undefined;
        }
        if (regenerate) {
          // 强原子性保证：按目标轮次（或末轮）在回退前历史中的 0-based 用户轮次序号定位待撤销水位，
          // 仅当检查点实际覆盖了该轮（ordinal >= rewoundOrdinal）时才回滚至 rewoundOrdinal - 1，
          // 防止某轮因超时跳过检查点后误删更早轮次成果。
          const fullHistoryBeforeRewind = current.getHistory();
          const userMessagesBeforeRewind = fullHistoryBeforeRewind.filter((m) => m.role === 'user');
          const rawTargetId = runOptions?.targetMessageId?.trim();
          let targetMessageId = rawTargetId;
          if (rawTargetId && !userMessagesBeforeRewind.some((m) => m.id === rawTargetId)) {
            // 兼容投影层 `displayMessageId` 元组格式 `[scope, 'message', canonicalId, index]`
            try {
              const parsed = JSON.parse(rawTargetId) as unknown;
              if (Array.isArray(parsed) && parsed.length === 4 && parsed[1] === 'message') {
                if (typeof parsed[2] === 'string' && parsed[2]) {
                  targetMessageId = parsed[2];
                } else if (typeof parsed[3] === 'number' && Number.isInteger(parsed[3])) {
                  targetMessageId = fullHistoryBeforeRewind[parsed[3]]?.id;
                }
              }
            } catch {
              /* 保留原始 targetMessageId 交由下方精确校验拦截。 */
            }
          }
          let rewoundOrdinal = userMessagesBeforeRewind.length - 1;
          if (targetMessageId) {
            const matchedIdx = userMessagesBeforeRewind.findIndex((m) => m.id === targetMessageId);
            if (matchedIdx < 0) {
              throw new KapibalaError(
                `Target user message not found for regenerate: ${rawTargetId ?? targetMessageId}`,
                {
                  code: 'REWIND_UNAVAILABLE',
                  retryPolicy: 'after_user_action',
                  safeMessage: '未找到待重试的历史轮次消息',
                },
              );
            }
            rewoundOrdinal = matchedIdx;
          }
          let shouldRestoreFiles = false;
          if (runOptions?.restoreFiles && checkpoints && rewoundOrdinal >= 0) {
            const existingTurns = await checkpoints.listCheckpoints({
              projectRoot,
              executionRoot: root,
              sessionId: ownedHandle.conversationId,
            });
            if (existingTurns.some((t) => t.ordinal >= rewoundOrdinal)) {
              // 两阶段预检：先 dryRun 检查手动修改冲突再回退历史，确保冲突或 rewindLastTurn 失败时磁盘与历史均不出现半截偏离。
              const preflightRes = await checkpoints.restore({
                projectRoot,
                executionRoot: root,
                sessionId: ownedHandle.conversationId,
                targetOrdinal: rewoundOrdinal - 1,
                force: runOptions.forceRestore === true,
                dryRun: true,
                signal: combinedSignal,
              });
              if (preflightRes.status === 'conflict') {
                const conflictErr = new KapibalaError(
                  `Checkpoint restore conflict on files: ${preflightRes.conflicts.join(', ')}`,
                  {
                    code: 'CHECKPOINT_RESTORE_CONFLICT',
                    retryPolicy: 'after_user_action',
                    safeMessage: `文件存在手动修改冲突，已中止回退：${preflightRes.conflicts.join(', ')}`,
                  },
                );
                (conflictErr as KapibalaError & { conflicts?: readonly string[] }).conflicts =
                  preflightRes.conflicts;
                throw conflictErr;
              }
              shouldRestoreFiles = true;
            }
          }
          const rewound = await current.rewindLastTurn(
            targetMessageId ? { targetMessageId } : undefined,
          );
          if (shouldRestoreFiles && checkpoints) {
            const restoreRes = await checkpoints.restore({
              projectRoot,
              executionRoot: root,
              sessionId: ownedHandle.conversationId,
              targetOrdinal: rewoundOrdinal - 1,
              force: runOptions?.forceRestore === true,
              signal: combinedSignal,
            });
            if (restoreRes.status === 'restored') {
              emitDiffSummary(await computeSessionDiffSummary());
              inspectionChanged();
            }
          }
          rewoundState = {
            branchId: rewound.branchId,
            previousBranchId: rewound.previousBranchId,
            historyLengthAfterRewind: current.getHistory().length,
          };
          await watches?.onBranchRewound(
            rewound.previousBranchId,
            rewound.branchId,
            rewound.rewoundAt,
          );
          // 任务来源分支随活动分支切换；复用同一观察器，避免丢失已见过的投递事件。
          tasks.refresh({
            parentSessionId: ownedHandle.conversationId,
            branchId: rewound.branchId,
          });
          replaceHistory = true;
          nextBranchId = rewound.branchId;
          if (rewound.rewoundUserMessage) {
            const blocks = rewound.rewoundUserMessage.content;
            const primaryIndex = blocks.findIndex(
              (block) =>
                block.type === 'text' &&
                !block.skillSource &&
                !block.referenceSource &&
                !block.promptSource,
            );
            if (primaryIndex >= 0 && blocks[primaryIndex]?.type === 'text') {
              effectiveInput = blocks[primaryIndex].text;
            }
            const skillBlockIndex = blocks.findIndex(
              (block) => block.type === 'text' && block.skillSource !== undefined,
            );
            const candidateSkill =
              skillBlockIndex >= 0 && blocks[skillBlockIndex]?.type === 'text'
                ? blocks[skillBlockIndex].skillSource?.name
                : undefined;
            const skillAvailable =
              candidateSkill !== undefined &&
              current
                .getSkills()
                .skills.some(
                  (item) =>
                    item.name === candidateSkill &&
                    item.userInvocable &&
                    item.available &&
                    !item.disabled,
                );
            const nonImageExtraBlocks = blocks.filter((block, index) => {
              if (index === primaryIndex) return false;
              if (index === skillBlockIndex && skillAvailable) return false;
              if (block.type === 'image') return false;
              return true;
            });
            const rewoundImages = blocks.filter(
              (block): block is Extract<(typeof blocks)[number], { type: 'image' }> =>
                block.type === 'image',
            );
            if (rewoundImages.length > 0 && !runOptions?.attachments?.length) {
              effectiveAttachments = structuredClone(rewoundImages);
            }
            if (nonImageExtraBlocks.length > 0) {
              const frozenBlocks = structuredClone(nonImageExtraBlocks);
              effectivePrepare = async () => ({
                content: frozenBlocks,
                ...(skillAvailable && candidateSkill ? { skillName: candidateSkill } : {}),
              });
              effectiveSkillName = undefined;
            } else if (skillAvailable && candidateSkill) {
              effectiveSkillName = candidateSkill;
            }
          }
        }
        if (checkpoints) {
          const existingTurns = await checkpoints.listCheckpoints({
            projectRoot,
            executionRoot: root,
            sessionId: ownedHandle.conversationId,
          });
          const userTurnCount = current.getHistory().filter((m) => m.role === 'user').length;
          turnOrdinal = Math.max(
            userTurnCount,
            (existingTurns[existingTurns.length - 1]?.ordinal ?? -1) + 1,
          );
          preTurnPromise = checkpoints
            .capturePreTurn({
              projectRoot,
              executionRoot: root,
              sessionId: ownedHandle.conversationId,
              ordinal: turnOrdinal,
              signal: combinedSignal,
            })
            .catch(() => undefined);
        }
        const turnModelId = runOptions?.turnModelBinding?.profile.id ?? selectedProfileId;
        const activeRunTurnMeta = resolveLocalTurnMeta(turnModelId, selectedRole, settings);
        const bindCurrentRunTurnMeta = (): void => {
          const hist = current.getHistory();
          for (let idx = hist.length - 1; idx >= Math.max(0, hist.length - 6); idx--) {
            const interactionId = hist[idx]?.interactionId;
            if (interactionId && !turnMetaByInteraction.has(interactionId)) {
              turnMetaByInteraction.set(interactionId, activeRunTurnMeta);
            }
          }
        };
        projected = new SessionPresentation(
          presentation,
          randomUUID(),
          () => current.getHistory(),
          redact,
          artifactPolicy,
          {
            getUsage: () => current.getMessageUsages(),
            getTurnMeta: () => {
              bindCurrentRunTurnMeta();
              return turnMetaByInteraction;
            },
            ...(replaceHistory ? { replaceHistory: true } : {}),
            ...(nextBranchId ? { nextBranchId } : {}),
          },
        );
        activeProjection = projected;
        runOptions?.onBeforeModelStart?.();
        const stream = async function* (): AsyncGenerator<SessionEvent> {
          if (mountMcp) {
            const mount = mountMcp;
            await mount(combinedSignal);
            mountMcp = undefined;
          }
          const textRedactor = new StreamingRedactor(credentials);
          const thinkingRedactor = new StreamingRedactor(credentials);
          // 引用经 runPreparedTask 在运行锁内读取与校验，准备失败时 Core 零 append。
          const attachments = effectiveAttachments;
          const source: AsyncIterable<SessionEvent> = effectivePrepare
            ? current.runPreparedTask(effectiveInput, effectivePrepare, {
                signal: combinedSignal,
                ...(attachments?.length ? { attachments } : {}),
              })
            : effectiveSkillName
              ? current.runSkill(effectiveSkillName, effectiveInput, { signal: combinedSignal })
              : current.run(
                  effectiveInput,
                  withTurnModelBinding(
                    { signal: combinedSignal, ...(attachments?.length ? { attachments } : {}) },
                    runOptions?.turnModelBinding,
                  ),
                );
          for await (const event of source) {
            // 在首个工具落地执行前确保并发前置检查点基线（含 5s 超时熔断预算）已完成就位。
            if (event.type === 'tool_start' && preTurnPromise && !preTurnResolved) {
              preTurnResult = await preTurnPromise;
              preTurnResolved = true;
            }
            if (event.type === 'text_delta')
              yield { ...event, text: textRedactor.push(event.text) };
            else if (event.type === 'thinking_delta')
              yield { ...event, thinking: thinkingRedactor.push(event.thinking) };
            else if (event.type === 'stream_reset') {
              // 半截流式输出将被丢弃：清空脱敏滑窗残留，不向下游补吐已作废的尾部碎片。
              textRedactor.flush();
              thinkingRedactor.flush();
              yield event;
            } else {
              const text = textRedactor.flush();
              const thinking = thinkingRedactor.flush();
              if (text) yield { type: 'text_delta' as const, text };
              if (thinking) yield { type: 'thinking_delta' as const, thinking };
              yield event;
            }
          }
          const text = textRedactor.flush();
          const thinking = thinkingRedactor.flush();
          if (text) yield { type: 'text_delta' as const, text };
          if (thinking) yield { type: 'thinking_delta' as const, thinking };
        };
        for await (const event of stream()) {
          if (event.type === 'turn_start') awaitingUsage = true;
          if (event.type === 'error') usageComplete = false;
          if (event.type === 'turn_finish') {
            awaitingUsage = false;
            if (!event.usage) usageComplete = false;
            else {
              hasUsage = true;
              runUsage = {
                promptTokens: runUsage.promptTokens + event.usage.promptTokens,
                completionTokens: runUsage.completionTokens + event.usage.completionTokens,
                totalTokens: runUsage.totalTokens + event.usage.totalTokens,
              };
            }
          }
          projected.consume(event);
          yield event;
        }
      } catch (error) {
        failure = error;
        if (
          rewoundState &&
          !current.isBusy() &&
          current.getHistory().length === rewoundState.historyLengthAfterRewind
        ) {
          try {
            await current.restoreBranch(rewoundState.previousBranchId);
            await watches?.onBranchRewound(rewoundState.branchId, rewoundState.previousBranchId);
            tasks.refresh({
              parentSessionId: ownedHandle.conversationId,
              branchId: rewoundState.previousBranchId,
            });
            projected?.revertBranchTransition();
          } catch {
            /* 回滚异常不覆盖原始运行错误。 */
          }
        }
        throw error;
      } finally {
        // 轮次终态（completed / failed / cancelled）统一结算检查点并刷新会话累计 diffSummary。
        if (checkpoints && preTurnPromise) {
          try {
            if (!preTurnResolved) {
              preTurnResult = await preTurnPromise;
              preTurnResolved = true;
            }
            if (preTurnResult?.captured) {
              const turnLabel = sanitizeDisplayText(redact(effectiveInput), 80);
              await checkpoints.capturePostTurn({
                projectRoot,
                executionRoot: root,
                sessionId: ownedHandle.conversationId,
                ordinal: turnOrdinal,
                startTree: preTurnResult.startTree,
                startCommitOid: preTurnResult.commitOid,
                ...(turnLabel ? { label: turnLabel } : {}),
              });
            }
            emitDiffSummary(await computeSessionDiffSummary());
          } catch {
            /* 检查点后置采样异常不覆盖主轮次终态与错误上报。 */
          }
        }
        // 提前结束迭代也会等待 Core 的 return/finally，随后才宣告展示空闲。
        try {
          if (!current.isBusy()) {
            projected?.settle(combinedSignal.aborted ? 'aborted' : undefined, failure);
            if (!failure && !combinedSignal.aborted) {
              // 轮次正常收尾后触发 L2 空闲预摘要；失败不阻断或污染主会话状态。
              void current.prewarmContextSummary().catch(() => {});
            }
          }
        } finally {
          execRunHandle?.release();
          activeProjection = undefined;
          activeController = undefined;
          complete();
          activeDone = undefined;
        }
      }
    };
    // 监视服务与运行共用同一空闲门：只有本会话与外层宿主都没有在途运行时才投递并自动续跑，
    // 背景通知经 WatchInbox 落回登记分支并立即同步进内存历史与空闲视图，绝不与用户输入抢写。
    const watchInbox = new WatchInbox(ownedHandle.store);
    const watchService = new WatchService({
      workspaceRoot: root,
      store: ownedHandle.store,
      processRegistry: current.processRegistry,
      deliver: async (notification, branchId) => {
        const written = await watchInbox.consume(notification, branchId);
        if (written && branchId === ownedHandle.store.getActiveBranchId()) {
          await current.syncExternalHistory();
          syncExternalPresentation();
        }
        return written;
      },
      isIdle: () =>
        !worktreeMissing &&
        !activeController &&
        !current.isBusy() &&
        !closing &&
        !disposed &&
        (options.isHostIdle?.() ?? true),
      resume: async (input, signal) => {
        if (worktreeMissing) return;
        if (options.onAutoResume) {
          await options.onAutoResume(input, signal);
          return;
        }
        for await (const _ of run(input, signal)) {
          /* 投影已在内部完成。 */
        }
      },
      onChange: inspectionChanged,
      eventLogger: observability.forDomain('host.watch', ownedHandle.conversationId),
      sessionId: ownedHandle.conversationId,
      ...(options.onWatchEvent ? { onNotify: options.onWatchEvent } : {}),
    });
    watches = watchService;
    if (!bot && !worktreeMissing && !options.nonInteractiveReadOnly) {
      for (const tool of createWatchTools(watchService)) current.tools.register(tool);
    }
    // 等待持久化监视恢复完成再返回资源句柄，避免快速 dispose 与后台回读会话文件竞态。
    if (!bot && !options.nonInteractiveReadOnly)
      await watchService.start().catch((error: unknown) => {
        console.warn('[watch] failed to restore watch states for this session', error);
      });
    const managed: ManagedHostSession = {
      conversationId: ownedHandle.conversationId,
      session: current,
      async run(input, signal, runOpts) {
        const handoffPrepare = handoffPrepareFrom(runOpts);
        for await (const _ of run(input, signal, undefined, handoffPrepare, {
          regenerate: runOpts?.regenerate,
          restoreFiles: runOpts?.restoreFiles,
          forceRestore: runOpts?.forceRestore,
          targetMessageId: runOpts?.targetMessageId,
          onBeforeModelStart: runOpts?.onBeforeModelStart,
          allowMidStreamRetry: runOpts?.allowMidStreamRetry,
          attachments: runOpts?.attachments,
          turnModelBinding: readTurnModelBinding(runOpts),
        })) {
          /* 投影已在内部完成。 */
        }
      },
      async runSkill(skillName, task, signal) {
        for await (const _ of run(task, signal, skillName)) {
          /* 投影已在内部完成。 */
        }
      },
      async runWithReferences(input, references, signal, attachments) {
        if (references.length === 0) {
          for await (const _ of run(input, signal, undefined, undefined, { attachments })) {
            /* 无引用时与 run 完全同路径。 */
          }
          return;
        }
        // 冻结发生在这里：prepare 在运行锁内按 `projectRoot` 同桶读取，失败或超预算时 Core 零 append。
        const prepare = async (): Promise<PreparedTaskResult> => ({
          content: await readReferenceBlocks(referenceReader, projectRoot, references, { redact }),
        });
        for await (const _ of run(input, signal, undefined, prepare, { attachments })) {
          /* 投影已在内部完成。 */
        }
      },
      async cancel() {
        activeProjection?.cancelling();
        activeController?.abort();
        let failure: unknown;
        try {
          await cancelChildren();
        } catch (error) {
          failure = error;
        }
        await activeDone;
        if (failure || current.isBusy())
          throw new ManagedHostError('SESSION_CLEANUP_FAILED', failure);
      },
      dispose,
      isBusy: () => Boolean(activeController) || current.isBusy() || closing || restoringCheckpoint,
      configure: (configuration) => {
        // 同步部分保持原语义：忙碌/信任校验直接抛出，不等一次磁盘写入。
        refresh(configuration);
        if (configuration.mode === 'Plan') return current.setPermissionMode('plan');
        if (configuration.mode && current.getPermissionMode() === 'plan')
          return ownedHandle.store
            .setModeState(configuration.mode)
            .then(() => current.setPermissionMode('default'));
        // v1 只读历史无法落盘，切换仅在本进程内生效；其余会话追加控制记录供下次打开恢复。
        return configuration.mode === undefined || ownedHandle.store.isReadOnly()
          ? Promise.resolve()
          : ownedHandle.store.setModeState(configuration.mode).then(() => undefined);
      },
      // 标题与置顶都是全局控制记录：走已打开的 Store 追加，既不必重新取锁，
      // 也不会打断在途运行；运行中的会话同样允许改名与置顶。
      async rename(title) {
        if (disposed || closing) throw new ManagedHostError('SESSION_CLOSED');
        const value = title.trim();
        if (!value) throw new ManagedHostError('SESSION_TITLE_REQUIRED');
        await ownedHandle.store.appendRecord('title', { title: sanitizeSessionTitle(value) });
      },
      async setPinned(pinned) {
        if (disposed || closing) throw new ManagedHostError('SESSION_CLOSED');
        await ownedHandle.store.setPinnedState(pinned);
      },
      async createBranchWithSummary(branchId, branchOptions) {
        assertIdle();
        const previousBranchId = ownedHandle.store.getActiveBranchId();
        const created = await current.createBranchWithSummary(branchId, branchOptions);
        await watches?.onBranchRewound(previousBranchId, created.branchId);
        tasks.refresh({
          parentSessionId: ownedHandle.conversationId,
          branchId: created.branchId,
        });
        const snap = presentation.snapshot();
        const nextIdentity = { ...snap.identity, branchId: created.branchId };
        const history = current.getHistory();
        const projectedMessages = projectHistory(history, presentationScope(nextIdentity), redact, {
          artifacts: artifactPolicy,
          usageByMessageId: current.getMessageUsages(),
          turnMetaByInteraction,
        });
        presentation.dispatch({
          ...snap.identity,
          sequence: presentation.snapshot().sequence + 1,
          change: {
            type: 'history_replaced',
            messages: projectedMessages,
            branchId: created.branchId,
          },
        });
        const todos = buildTodoState(history, redact);
        presentation.dispatch({
          ...presentation.snapshot().identity,
          sequence: presentation.snapshot().sequence + 1,
          change: todos ? { type: 'todos_changed', todos } : { type: 'todos_changed' },
        });
        inspectionChanged();
        return { branchId: created.branchId, summary: created.summary };
      },
      forgetDelegation(sessionId) {
        ownedRuntime.forgetDelegationSession(sessionId);
      },
      configuration: () => ({
        profileId: selectedProfileId,
        role: selectedRole,
        mode: current.getPermissionMode() === 'plan' ? 'Plan' : current.getMode(),
      }),
      snapshot: createRedactedSnapshotReader(() => presentation.snapshot(), redact),
      subscribeEvents: (listener) =>
        presentation.subscribeEvents((event) =>
          listener({ ...event, change: redactPresentationChange(event.change, redact) }),
        ),
      inspection: () =>
        projectInspection(
          {
            status: managed.status(),
            branchDrift: ownedHandle.branchDrift,
            skills: current.getSkills(),
            skillsEnabled: settings.skills?.enabled !== false,
            mcpEnabled: mcp.enabled,
            servers: [...mcp.servers].map(([name, entry]) => {
              const status = mcpPlugin?.manager.getAllStatuses().find((item) => item.name === name);
              return status
                ? {
                    ...status,
                    toolCount: mcpPlugin?.manager.getServerTools(name).length,
                    promptCount: mcpPlugin?.promptRegistry.getPromptsByServer(name).length,
                  }
                : {
                    name,
                    connectionState: entry.config.enabled === false ? 'disabled' : 'deferred',
                    toolsState: 'pending' as const,
                    promptsState: 'pending' as const,
                  };
            }),
            mcpDiagnostics: mcp.diagnostics,
          },
          redact,
        ),
      subscribeInspection: (listener) => {
        inspectionListeners.add(listener);
        return () => {
          inspectionListeners.delete(listener);
        };
      },
      // 证据面板是只读聚合：每次按当前 canonical 历史重算，不缓存也不落新记录，
      // 因此历史重放与实时观察必然同一口径。
      evidence: async () => {
        const phase = presentation.snapshot().operation?.phase;
        const checkpointRecords =
          checkpoints && !worktreeMissing
            ? await checkpoints
                .listCheckpoints({
                  projectRoot,
                  executionRoot: root,
                  sessionId: ownedHandle.conversationId,
                })
                .catch(() => undefined)
            : undefined;
        return buildSessionEvidence(
          {
            conversationId: ownedHandle.conversationId,
            history: current.getHistory(),
            delegations: await listDelegationSessions(manager),
            tasks: runtime?.listTasks({ parentSessionId: ownedHandle.conversationId }) ?? [],
            parentActive: phase === 'running' || phase === 'cancelling',
            ...(checkpointRecords && checkpointRecords.length > 0
              ? { checkpoints: checkpointRecords }
              : {}),
          },
          redact,
        );
      },
      inspectContext: async () => {
        const inspector = new ContextInspector({
          eventLogger: observability.forDomain('core.context', ownedHandle.conversationId),
        });
        const delegations = await listDelegationSessions(manager).catch(() => []);
        const subagentTasks = (
          runtime?.listTasks({ parentSessionId: ownedHandle.conversationId }) ?? []
        ).map((task) => ({
          agentId: task.agentId,
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
          description: task.description,
          role: task.role,
          mode: task.mode,
          status: task.status,
          ...(task.usage ? { usage: task.usage } : {}),
          ...(task.costsByCurrency ? { costsByCurrency: task.costsByCurrency } : {}),
          ...(task.costAvailable !== undefined ? { costAvailable: task.costAvailable } : {}),
        }));
        const relFromProject = path.relative(projectRoot, root);
        const effectiveInstructionRoot =
          relFromProject &&
          (relFromProject === '..' ||
            relFromProject.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relFromProject))
            ? root
            : projectRoot;
        return inspector.inspectManagedSession({
          session: current,
          projectRoot: effectiveInstructionRoot,
          redact,
          subagentTasks,
          delegations,
          manager,
          resolvePricing: (modelId) =>
            settings.profiles.find((p) => p.id === modelId)?.pricing ??
            BUILTIN_PROFILES.find((p) => p.id === modelId)?.pricing,
        });
      },
      watches: () => watchService.list(),
      cancelWatch: (watchId) => watchService.cancel(watchId),
      subscribeWatches: (listener) => {
        inspectionListeners.add(listener);
        return () => {
          inspectionListeners.delete(listener);
        };
      },
      checkpoints: async () => {
        if (!checkpoints || worktreeMissing) return [];
        const records = await checkpoints.listCheckpoints({
          projectRoot,
          executionRoot: root,
          sessionId: ownedHandle.conversationId,
        });
        return records.map((rec) => ({
          ordinal: rec.ordinal,
          createdAt: rec.createdAt,
          startTree: rec.startTree,
          endTree: rec.endTree,
          additions: rec.additions,
          deletions: rec.deletions,
          changedFilesCount: rec.changedFiles.length,
          ...(rec.label ? { label: sanitizeDisplayText(redact(rec.label), 120) } : {}),
        }));
      },
      checkpointDiff: async (diffOptions) => {
        if (!checkpoints || worktreeMissing) {
          return { available: false, files: [], additions: 0, deletions: 0, truncated: false };
        }
        const diffRes = await checkpoints.diff({
          projectRoot,
          executionRoot: root,
          sessionId: ownedHandle.conversationId,
          ...(diffOptions?.ordinal !== undefined ? { ordinal: diffOptions.ordinal } : {}),
          ...(diffOptions?.fromOrdinal !== undefined
            ? { fromOrdinal: diffOptions.fromOrdinal }
            : {}),
          ...(diffOptions?.toOrdinal !== undefined ? { toOrdinal: diffOptions.toOrdinal } : {}),
          ...(diffOptions?.includeLiveWorktree !== undefined
            ? { includeLiveWorktree: diffOptions.includeLiveWorktree }
            : {}),
        });
        return {
          available: diffRes.available,
          additions: diffRes.additions,
          deletions: diffRes.deletions,
          truncated: diffRes.truncated,
          files: diffRes.files.map((f) => ({
            path: redact(f.path),
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            binary: f.binary,
            patch: redact(f.patch),
            truncated: f.truncated,
          })),
        };
      },
      restoreCheckpoint: async (targetOrdinal, force) => {
        assertIdle();
        if (worktreeMissing) {
          throw new WorktreeError(
            'WORKTREE_MISSING',
            `Bound worktree directory no longer exists: '${sessionWorktree?.worktreePath ?? ''}'. Rebind execution root before restoring checkpoints.`,
          );
        }
        if (!checkpoints) {
          throw new CheckpointError(
            'CHECKPOINT_GIT_UNAVAILABLE',
            'Checkpoint service is not configured for this session',
          );
        }
        coordinator?.assertNotFenced(root);
        if (coordinator?.hasActiveRuns(root)) {
          throw new SessionBusyError('restore checkpoint');
        }
        const execHandle = coordinator?.trackActiveRun({
          executionRoot: root,
          ownerId: ownedHandle.conversationId,
          kind: 'checkpoint',
        });
        restoringCheckpoint = true;
        try {
          const outcome = await checkpoints.restore({
            projectRoot,
            executionRoot: root,
            sessionId: ownedHandle.conversationId,
            targetOrdinal,
            force,
          });
          if (outcome.status === 'restored') {
            emitDiffSummary(await computeSessionDiffSummary());
            inspectionChanged();
          }
          return outcome;
        } finally {
          restoringCheckpoint = false;
          execHandle?.release();
        }
      },
      worktree: () => (viewWorktree ? { ...viewWorktree } : undefined),
      listPermissions: () => permissionsConfig.getSnapshot(current.getSessionPermissionRules()),
      upsertPermission: async (scope, rule) => {
        if (scope === 'session') {
          await permissionLogger.recordAudit({
            level: 'info',
            domain: 'host.permission',
            event: 'permission.rule_upserted',
            sessionId: resolveSessionId(),
            fields: {
              ruleId: rule.id,
              ruleScope: 'session',
              toolName: rule.action,
              maxClass: rule.maxClass,
              decision: rule.effect,
            },
          });
          current.upsertSessionPermissionRule(rule);
        } else {
          await permissionsConfig.upsertRule(scope, rule);
        }
        if (rule.effect === 'deny') {
          approvalHub.cache.clear();
          current.clearApprovalCache();
        }
        return permissionsConfig.getSnapshot(current.getSessionPermissionRules());
      },
      removePermission: async (scope, ruleId) => {
        if (scope === 'session') {
          await permissionLogger.recordAudit({
            level: 'info',
            domain: 'host.permission',
            event: 'permission.rule_removed',
            sessionId: resolveSessionId(),
            fields: {
              ruleId,
              ruleScope: 'session',
            },
          });
          current.removeSessionPermissionRule(ruleId);
        } else {
          await permissionsConfig.removeRule(scope, ruleId);
        }
        approvalHub.cache.clear();
        current.clearApprovalCache();
        return permissionsConfig.getSnapshot(current.getSessionPermissionRules());
      },
      approveProjectPermissions: async (expectedSha256) => {
        await permissionsConfig.approveProject(expectedSha256);
        return permissionsConfig.getSnapshot(current.getSessionPermissionRules());
      },
      rebindExecutionRoot: async (target) => {
        assertIdle();
        if (target.mode === 'worktree') {
          if (!fs.existsSync(target.worktree.worktreePath)) {
            throw new ManagedHostError('WORKSPACE_UNAVAILABLE');
          }
          if (
            !verifyManagedWorktreeLink({
              worktreesRoot,
              projectRoot,
              worktreePath: target.worktree.worktreePath,
            })
          ) {
            throw new WorktreeError(
              'WORKTREE_LINK_INVALID',
              `Managed worktree link verification failed for '${target.worktree.worktreePath}'`,
            );
          }
          await ownedHandle.store.setWorktreeBinding(target.worktree);
        } else {
          await ownedHandle.store.setWorktreeBinding(null);
        }
        inspectionChanged();
      },
      status: () => {
        const stats = current.getStats();
        const promptTok = stats.totalTokens.promptTokens;
        const cachedTok = stats.totalTokens.cachedPromptTokens;
        const cacheHitRatio =
          promptTok > 0 && cachedTok !== undefined ? Math.min(1, cachedTok / promptTok) : undefined;
        const throughputTokPerSec =
          stats.lastRunMetrics?.outputTokensPerSecond ?? stats.lastMetrics?.outputTokensPerSecond;
        const assistantCount = current.getHistory().filter((m) => m.role === 'assistant').length;
        const costSummary =
          stats.costAvailable || stats.costsByCurrency
            ? formatCurrencyLedger(stats.costsByCurrency, Boolean(stats.costAvailable))
            : undefined;
        return projectStatusFacts(
          {
            phase:
              closing || (!activeController && current.isBusy())
                ? 'settling'
                : (presentation.snapshot().operation?.phase ?? 'idle'),
            model: current.getActiveProfile().name,
            permissionMode: current.getPermissionMode() === 'plan' ? 'Plan' : current.getMode(),
            gitBranch: sessionWorktree?.branch ?? manager.project.gitBranch,
            contextUsage: stats.contextUsage,
            runUsage: hasUsage && usageComplete && !awaitingUsage ? runUsage : undefined,
            turnCount: stats.totalTurns,
            stepCount: Math.max(assistantCount, stats.totalTurns),
            ...(throughputTokPerSec !== undefined ? { throughputTokPerSec } : {}),
            ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
            sessionTokens: stats.totalTokens.totalTokens,
            ...(costSummary ? { costSummary } : {}),
            tasks: tasks.snapshot(),
          },
          redact,
        );
      },
    };
    return {
      managed,
      conversationId: ownedHandle.conversationId,
      history: () => publicHistory(current.getHistory(), redact),
      // 本地 wire 适配器只读证据面；复用 managed 的同一聚合，避免两套口径。
      evidence: () => managed.evidence(),
      inspectContext: () => managed.inspectContext(),
      redact,
      isBusy: managed.isBusy,
      cancelChildren,
      run: async function* (
        input: string,
        signal?: AbortSignal,
        references?: readonly ReferenceSelection[],
        runResourceOptions?: {
          readonly allowMidStreamRetry?: boolean;
          readonly attachments?: readonly ImageBlock[];
        },
      ): AsyncGenerator<SessionEvent> {
        const prepare =
          references && references.length > 0
            ? async (): Promise<PreparedTaskResult> => ({
                content: await readReferenceBlocks(referenceReader, projectRoot, references, {
                  redact,
                }),
              })
            : undefined;
        yield* run(input, signal, undefined, prepare, {
          allowMidStreamRetry: runResourceOptions?.allowMidStreamRetry,
          attachments: runResourceOptions?.attachments,
        });
      },
      dispose,
      watches: { list: () => managed.watches(), cancel: (id: string) => managed.cancelWatch(id) },
      checkpoints: () => managed.checkpoints(),
      checkpointDiff: (diffOpts?: {
        readonly ordinal?: number;
        readonly fromOrdinal?: number;
        readonly toOrdinal?: number;
        readonly includeLiveWorktree?: boolean;
      }) => managed.checkpointDiff(diffOpts),
      restoreCheckpoint: (targetOrdinal: number, force?: boolean) =>
        managed.restoreCheckpoint(targetOrdinal, force),
      worktree: () => managed.worktree(),
      permissions: {
        list: () => managed.listPermissions!(),
        upsert: (
          scope: 'session' | 'project' | 'global',
          rule: Omit<import('@kiturone/kapibala').PermissionRuleEntry, 'id'> & { id?: string },
        ) => managed.upsertPermission!(scope, rule),
        remove: (scope: 'session' | 'project' | 'global', ruleId: string) =>
          managed.removePermission!(scope, ruleId),
        approveProject: (expectedSha256?: string) =>
          managed.approveProjectPermissions!(expectedSha256),
        clearApprovalCache: () => {
          approvalHub.cache.clear();
          current.clearApprovalCache();
        },
      },
    };
  } catch (error) {
    // 创建失败时也按依赖顺序清理；上游未清理完不能释放存储锁，原始错误优先上报。
    try {
      approvalHub.dispose();
      watches?.dispose();
      await runtime?.close();
      await session?.destroy();
      await handle?.release();
    } catch {
      /* 保留未完成清理的句柄及单写者锁，不允许其它会话重叠写入。 */
    }
    throw error;
  }
}
