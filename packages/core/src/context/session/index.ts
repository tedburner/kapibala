import fs from 'node:fs';
import path from 'node:path';
import {
  type InstructionSnapshot,
  type InstructionSource,
  PROJECT_INSTRUCTION_FILENAMES,
  discoverNestedInstructions,
  formatNestedInstructionsBlock,
  loadInstructions,
  normalizeInstructionPathKey,
} from '../../capabilities/instructions/index.js';
import {
  MAX_IMAGES_PER_MESSAGE,
  estimateImageTokens,
  isValidImageBlock,
} from '../../capabilities/media/image.js';
import { PromptAssembler } from '../../capabilities/prompt/index.js';
import {
  type ApprovalChannel,
  type ApprovalRequest,
  SessionApprovalCache,
} from '../../capabilities/security/approval.js';
import { extractFileWriteTargetPaths } from '../../capabilities/security/escape-paths.js';
import { WorkspaceLeaseCoordinator } from '../../capabilities/security/lease.js';
import {
  type PermissionRule,
  type SessionMode,
  validatePermissionRules,
  visibleTools,
} from '../../capabilities/security/permissions.js';
import type {
  PermissionRuleEntry,
  ScopedPermissionRuleEntry,
} from '../../capabilities/security/rules.js';
import { PathSandbox } from '../../capabilities/security/sandbox.js';
import { estimateSkillTokens } from '../../capabilities/skills/catalog.js';
import { inspectSkillContent } from '../../capabilities/skills/content.js';
import {
  type PreparedSkill,
  type SkillForkContext,
  type SkillForkLauncher,
  SkillRuntime,
} from '../../capabilities/skills/loader.js';
import { SkillRegistry } from '../../capabilities/skills/registry.js';
import { skillFailure } from '../../capabilities/skills/scanner.js';
import type { SkillDefinition, SkillOptions } from '../../capabilities/skills/types.js';
import type {
  ForkContextSnapshot,
  PostEditDiagnosticsHook,
  Tool,
} from '../../capabilities/tools/index.js';
import { filterToolsForModel } from '../../capabilities/tools/model-visibility.js';
import { ToolRegistry, type ToolRegistrySnapshot } from '../../capabilities/tools/registry.js';
import {
  AbortError,
  ContextOverflowError,
  KapibalaError,
  ModelError,
  type ModelErrorInfo,
  SessionBusyError,
  describeModelError,
} from '../../errors/index.js';
import { clampHookAdditionalContext } from '../../extensibility/hooks/index.js';
import { HookRegistry } from '../../extensibility/hooks/registry.js';
import {
  createDefaultLogSinks,
  recoverIncompleteAudit,
} from '../../extensibility/logging/file-sink.js';
import {
  type EventLogger,
  StructuredLogger,
  createLogId,
  digestLogPath,
} from '../../extensibility/logging/index.js';
import type { AgentPlugin } from '../../extensibility/plugin/index.js';
import type {
  ModelPricing,
  ModelProfile,
  ModelProvider,
  ModelRole,
  PricingCurrency,
  PrimaryModelRole,
} from '../../models/index.js';
import { projectProtocolHistory } from '../../models/protocol-state.js';
import { SimpleModelRouter, resolveContextWindow } from '../../models/router.js';
import { ToolExecutor } from '../../runtime/executor/index.js';
import { AgentLoop } from '../../runtime/loop/index.js';
import { ChildProcessRegistry } from '../../runtime/process/index.js';
import { cancellableGenerator } from '../../types/cancellation.js';
import {
  type CanonicalMessage,
  type ContentBlock,
  type ContextUsage,
  type ImageBlobResolver,
  type ImageBlobStager,
  type ImageBlock,
  type ModelRequest,
  type ModelRetryOptions,
  type QuestionHandler,
  type RunMetrics,
  type SessionEvent,
  type ToolDefinition,
  type ToolResultBlock,
  type TurnMetrics,
  type Usage,
  isTextBlock,
} from '../../types/index.js';
import { type TokenEstimator, UnicodeTokenEstimator, createContextBudget } from '../budget.js';
import { createMessageId, identifyHistory } from '../history.js';
import { recordManagedResult, sessionToolResultsDirectory } from '../managed-results.js';
import { ContextManager, type ContextSnapshot } from '../manager.js';
import { resolveSessionProject } from '../session-manager.js';
import {
  type BranchSummaryPayload,
  type SessionRecord,
  type StatefulMessageStore,
  assertClosedToolTransaction,
  isGlobalControlRecordType,
  supportsSessionState,
} from '../session-store.js';
import type { MessageStore } from '../store/index.js';
import { SummaryService, formatContextSummaryAsText, truncateToolOutput } from '../summary.js';
import { isPathInside, resolveWorkspaceContext } from '../workspace.js';
import {
  buildInterruptedToolMessage,
  findClosedToolMessages,
  persistAssistantMessage,
  persistToolMessages,
} from './persistence.js';
import { assertSignedContinuationStable, verifyPrivateBlockIntegrity } from './request-prepare.js';
import { authorizeExplicitSkill, commitSkillEvents, createSkillResourceAuditor } from './skills.js';
import type {
  CreateBranchWithSummaryOptions,
  PreparedTaskContext,
  PreparedTaskResult,
  SessionConfig,
  SessionContextAnatomy,
  SessionStats,
} from './types.js';
import {
  calculateUsageCost,
  computeContextUsage,
  recordSummaryUsage,
  recordUsage,
} from './usage.js';

/**
 * 会话公共类型（SessionOptions/SessionConfig/SessionStats 等）定义在 ./types.js，
 * 此处原样转发以保持包根导出面稳定。
 */
export * from './types.js';

/** 具备会话分支能力的 Store 子集；分支原语只存在于 v2 会话实现，旧 SDK Store 不满足。 */
interface BranchingMessageStore extends StatefulMessageStore {
  createBranch(branchId: string, baseRecordId: string): Promise<SessionRecord>;
  selectBranch(branchId: string): Promise<SessionRecord>;
  appendBranchSummary?(payload: BranchSummaryPayload): Promise<SessionRecord>;
  buildProjection?(options?: {
    branchId?: string;
    leafRecordId?: string;
  }): Promise<CanonicalMessage[]>;
  readRecords?(): Promise<SessionRecord[]>;
  getActiveBranchId?(): string;
  isReadOnly?(): boolean;
}

/** 判断 Store 是否同时支持状态读取与分支切换；缺任一项时重试必须显式失败而不是降级。 */
function hasBranchingStore(store: StatefulMessageStore): store is BranchingMessageStore {
  return (
    typeof (store as Partial<BranchingMessageStore>).createBranch === 'function' &&
    typeof (store as Partial<BranchingMessageStore>).selectBranch === 'function'
  );
}

/** 校验持久化的单条消息消耗形状；字段缺失或非法时整条丢弃，不用估算值补零。 */
function isPersistedUsage(value: unknown): value is Usage {
  if (!value || typeof value !== 'object') return false;
  const usage = value as Usage;
  return [usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
    (token) => typeof token === 'number' && Number.isFinite(token) && token >= 0,
  );
}

/**
 * 宿主无关的 Agent 会话门面：统一模型路由、工具执行、权限与上下文压缩。
 * 每次用户输入产生一个 run；历史与状态经 MessageStore 持久化，恢复后语义连续。
 * 运行或清理进行中，改变状态的公开方法一律被拒绝；Core 不承担任何界面职责。
 */
/** 把本地词法建议追加到最近一条含文本的 user 投影消息；不改系统提示词前缀。 */
function appendSkillSuggestion(
  messages: readonly CanonicalMessage[],
  text: string,
): CanonicalMessage[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    if (!message.content.some((block) => block.type === 'text')) continue;
    return messages.map((item, position) =>
      position === index
        ? {
            ...item,
            content: [...item.content, { type: 'text', text }],
          }
        : item,
    );
  }
  return [...messages];
}

/** 渲染紧凑技能建议块；正文不加载，只提示模型可按需调用 load_skill。 */
function renderSkillSuggestionBlock(
  skills: ReadonlyArray<{ name: string; description: string }>,
): string {
  const lines = skills.map((skill) => `- ${skill.name}: ${skill.description}`);
  return `<suggested-skills>\nPotentially relevant skills (local lexical match; not loaded):\n${lines.join('\n')}\nCall load_skill(name) only when the current task actually needs one of them.\n</suggested-skills>`;
}

/** 在隔离副本中闭合父工具调用；保留请求前缀，不带入父轮在途或已提交的真实结果。 */
function forkHistory(
  prefix: readonly CanonicalMessage[],
  assistant: CanonicalMessage,
): CanonicalMessage[] {
  const results: ToolResultBlock[] = assistant.content
    .filter((block) => block.type === 'tool_use')
    .map((block) => ({
      type: 'tool_result',
      toolUseId: block.id,
      content: 'Fork started — processing in background',
      isError: false,
    }));
  return [
    ...structuredClone([...prefix, assistant]),
    {
      id: createMessageId(),
      role: 'tool',
      content: results,
      timestamp: Date.now(),
      state: 'completed',
    },
  ];
}

export class AgentSession {
  private readonly skillRegistry?: SkillRegistry;
  private readonly skillRuntime?: SkillRuntime;
  /** 用户 `/skill` 入口复用与工具调用相同的 Fork 启动器，避免两套事务语义漂移。 */
  private readonly forkSkillLauncher?: SkillForkLauncher;
  private persistentId: string;
  private readonly configuredConversationId?: string;
  private readonly estimator?: TokenEstimator;
  private readonly onDiagnostic?: (message: string) => void;
  private readonly gitBranch?: string;
  private context: ContextManager;
  private usageKnown = true;
  private summaryUsageKnown = true;
  private summaryUsage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  private readonly summaryAttempts = new Set<string>();
  private readonly accountedAttempts = new Set<string>();
  /** 文件访问与沙箱隔离的物理根绝对路径，经 native realpath 规范化。 */
  readonly workspaceRoot: string;
  /** 默认命令执行目录绝对路径，必须位于 workspaceRoot 内部。 */
  readonly executionCwd: string;
  /** 规范化项目身份哈希。 */
  readonly projectKey: string;
  /** 工具执行与会话基目录兼容别名；语义等同于 workspaceRoot。 */
  readonly rootDir: string;
  readonly tools: ToolRegistry;
  readonly hooks: HookRegistry;
  /** 会话级后台子进程登记表；销毁会话时自动回收全部存活进程树。 */
  readonly processRegistry: ChildProcessRegistry;
  /** 会话持有的独占路径沙箱实例。 */
  readonly sandbox: PathSandbox;
  private readonly leaseCoordinator: WorkspaceLeaseCoordinator;
  private readonly router: SimpleModelRouter;
  private readonly store?: MessageStore;
  private readonly customSystemPrompt?: string;
  private readonly maxSteps: number;
  private readonly logger?: (msg: string) => void;
  private readonly eventLogger: EventLogger;
  private readonly sessionId = createLogId();
  private mode: SessionMode;
  private readonly permissionRules: readonly PermissionRule[];
  private readonly resolvePermissionRuleEntries?: () => readonly ScopedPermissionRuleEntry[];
  private readonly onPersistApprovalRule?: (
    scope: 'project' | 'global',
    rule: PermissionRuleEntry,
    request: ApprovalRequest,
  ) => Promise<void> | void;
  private readonly approvalChannel?: ApprovalChannel;
  private questionHandler?: QuestionHandler;
  private readonly approvalCache = new SessionApprovalCache();
  private readonly projectRoot: string;
  private readonly cwd: string;
  private readonly userInstructionsPath?: string;
  private readonly userInstructionsPaths?: readonly string[];
  /** 项目持久记忆注入块；由宿主在创建会话前读取并完成双上限截断。 */
  private readonly projectMemory?: string;
  private instructionSnapshot?: InstructionSnapshot;
  private readonly dynamicInstructionPaths = new Map<string, string>();
  private readonly auditRecoveryDirectory?: string;
  private readonly rootTaskId?: string;
  private readonly depth: number;
  private readonly agentId?: string;
  private readonly managedResultsRoot?: string;
  private retryOptions?: ModelRetryOptions;
  private readonly resolveModelPricing?: (modelId: string) => ModelPricing | undefined;
  private readonly resolveImageBlob?: ImageBlobResolver;
  private readonly stageImageBlob?: ImageBlobStager;
  /** 宿主注入的写后诊断回调；缺省时编辑工具不产生额外文件读取。 */
  private readonly onFilesMutated?: PostEditDiagnosticsHook;
  /** Fork 固定提示词；非 Fork 会话缺省，系统提示词仍按分层装配。 */
  private readonly fixedPrompt?: ForkContextSnapshot;
  /** 是否省略用户/项目指令注入；Fork 恒为 false。 */
  private readonly omitProjectInstructions: boolean;
  /** 最近一次实际渲染的系统提示词；供父会话捕获 Fork 快照。 */
  private lastRenderedSystemPrompt?: string;
  /** 最近一次实际请求的工具定义；供父会话捕获 Fork 快照。 */
  private lastRequestTools?: readonly ToolDefinition[];
  /** 最近一次主请求的路由角色；同一 Profile 可以按角色有不同端点。 */
  private lastPrimaryRole?: PrimaryModelRole;

  /** 本会话专属的受管结果目录；conversationId 在恢复中可能被改写，因此按当前值即时计算。 */
  private get managedResultsDir(): string | undefined {
    if (!this.managedResultsRoot) return undefined;
    return sessionToolResultsDirectory({
      resultsRoot: this.managedResultsRoot,
      projectKey: this.projectKey,
      sessionId: this.persistentId,
    });
  }

  /**
   * 指令文件目录链上界：链接工作树会话的 `projectRoot` 锚定主仓库以共享会话分桶，
   * 但 `cwd` 位于独立 `workspaceRoot` 内；此时以 `workspaceRoot` 作为指令链上界，避免越界报错并读取工作树内 `AGENTS.md`。
   */
  private get instructionProjectRoot(): string {
    return isPathInside(this.projectRoot, this.cwd) ? this.projectRoot : this.workspaceRoot;
  }

  private history: CanonicalMessage[] = [];
  /** 助手消息 ID → 该次模型响应的真实消耗；仅用于宿主展示，不参与预算或权限。 */
  private readonly messageUsages = new Map<string, Usage>();
  /** 当前 run 内已落盘助手消息的消耗；run_finished 时持久化，供重开会话恢复。 */
  private readonly activeRunUsages = new Map<string, Usage>();
  private totalTurns = 0;
  private usageStats: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  private costMicrosByCurrency: Partial<Record<PricingCurrency, number>> = {};
  private costAvailable = false;
  private unpricedUsageSeen = false;
  private lastMetrics?: TurnMetrics;
  private lastRunMetrics?: RunMetrics;
  private initialized = false;
  private pendingResume = false;
  private destroyed = false;
  private cleanupStarted = false;
  private cleanupPromise?: Promise<void>;
  private sessionEndFinished = false;
  private activeRun = false;
  private primaryRole: PrimaryModelRole = 'default';
  private lastPrimaryProfile?: ModelProfile;
  private lastPrimaryProvider?: ModelProvider;
  private readonly plugins: AgentPlugin[] = [];

  constructor(config: SessionConfig) {
    this.persistentId = config.conversationId ?? createMessageId();
    this.configuredConversationId = config.conversationId;
    this.estimator = config.tokenEstimator;
    this.onDiagnostic = config.onDiagnostic;
    this.gitBranch = config.gitBranch;
    resolveContextWindow(config.defaultProfile.contextWindow);
    const resolvedWorkspace = resolveWorkspaceContext({
      workspaceRoot: config.workspaceRoot,
      rootDir: config.rootDir,
      executionCwd: config.executionCwd,
      cwd: config.cwd,
      projectRoot: config.projectRoot,
    });
    this.workspaceRoot = resolvedWorkspace.workspaceRoot;
    this.executionCwd = resolvedWorkspace.executionCwd;
    this.rootDir = resolvedWorkspace.workspaceRoot;
    this.projectRoot = resolvedWorkspace.projectRoot;
    this.cwd = resolvedWorkspace.executionCwd;
    this.projectKey = resolvedWorkspace.projectKey;
    // 受管结果根目录注入后：run_command 大输出按 <根>/<项目哈希>/<会话>/ 分桶落盘，
    // 沙箱对该桶开放只读豁免（每次校验重取当前 conversationId，兼容恢复改名）。
    this.managedResultsRoot = config.toolResultsDirectory;
    this.sandbox =
      config.sandbox ??
      new PathSandbox({
        workspaceRoot: this.workspaceRoot,
        ...(this.managedResultsRoot
          ? {
              readOnlyExemptions: () => {
                const dir = this.managedResultsDir;
                return dir ? [dir] : [];
              },
            }
          : {}),
      });
    this.leaseCoordinator = config.leaseCoordinator ?? new WorkspaceLeaseCoordinator();
    this.userInstructionsPath = config.userInstructionsPath;
    this.userInstructionsPaths = config.userInstructionsPaths;
    this.projectMemory = config.projectMemory;
    // 事件日志先于技能运行时创建：SkillRuntime 的资源读取审计回调在构造期注入，
    // 依赖已包装的 eventLogger（自动附带 conversationId）。
    // 未显式注入 eventLogger 且未指定 loggingDirectory 时使用内存静默 Sink，防止 SDK/单元测试污染宿主机 ~/.kapibala。
    const sinks =
      config.eventLogger || !config.loggingDirectory
        ? undefined
        : createDefaultLogSinks(config.loggingDirectory);
    const noopSink = { async write(): Promise<void> {} };
    const eventLogger =
      config.eventLogger ??
      new StructuredLogger({
        operationSink: sinks?.operationSink ?? noopSink,
        auditSink: sinks?.auditSink ?? noopSink,
        debug: config.logger !== undefined,
        process: 'sdk',
        onDiagnostic: config.onDiagnostic ?? config.logger,
      });
    this.eventLogger = {
      record: (input) => eventLogger.record({ ...input, conversationId: this.persistentId }),
      recordAudit: (input) =>
        eventLogger.recordAudit({ ...input, conversationId: this.persistentId }),
    };
    this.auditRecoveryDirectory = config.auditRecoveryDirectory ?? sinks?.auditSink.directory;
    this.tools = new ToolRegistry();
    this.forkSkillLauncher = config.forkSkillLauncher;
    if (config.skills) {
      this.skillRegistry = new SkillRegistry(config.skills);
      this.skillRuntime = new SkillRuntime(
        this.skillRegistry,
        this.tools,
        createSkillResourceAuditor(this.eventLogger, this.sessionId),
        config.forkSkillLauncher,
        (message) => this.onDiagnostic?.(message),
      );
    }
    this.hooks = new HookRegistry();
    this.processRegistry = new ChildProcessRegistry({
      logDir: () => this.managedResultsDir,
      eventLogger: this.eventLogger,
      sessionId: this.sessionId,
      onLogFileCreated: (dir, file, fd) => recordManagedResult(dir, file, fd),
    });
    this.router = new SimpleModelRouter(config.defaultProfile, config.defaultProvider);
    this.store = config.store;
    this.customSystemPrompt = config.systemPrompt;
    this.fixedPrompt = config.fixedPrompt;
    this.omitProjectInstructions = config.omitProjectInstructions === true;
    this.maxSteps = config.maxSteps ?? 60;
    this.resolveImageBlob = config.resolveImageBlob;
    this.stageImageBlob = config.stageImageBlob;
    this.onFilesMutated = config.onFilesMutated;
    this.logger = config.logger;
    validatePermissionRules(config.permissionRules ?? []);
    this.mode = config.mode ?? 'Approval';
    this.permissionRules = config.permissionRules ?? [];
    this.resolvePermissionRuleEntries = config.resolvePermissionRuleEntries;
    this.onPersistApprovalRule = config.onPersistApprovalRule;
    this.approvalChannel = config.approvalChannel;
    this.questionHandler = config.questionHandler;
    this.rootTaskId = config.rootTaskId;
    this.depth = config.depth ?? 0;
    this.agentId = config.agentId;
    this.retryOptions = config.retry;
    this.resolveModelPricing = config.resolveModelPricing;
    this.context = this.createContextManager();
  }

  /** 幂等初始化：恢复审计残留、指令快照与持久历史，校验会话身份并回放 usage。 */
  async init(): Promise<void> {
    if (this.initialized) return;
    // 审计恢复与历史读取互不依赖：并行执行可省掉一次全量审计扫描的墙钟等待。
    // 先挂 catch 防止 await 之前出现 unhandledRejection，真正的异常仍在下方 await 处上抛。
    const recovery = this.auditRecoveryDirectory
      ? recoverIncompleteAudit(this.auditRecoveryDirectory)
      : Promise.resolve(0);
    recovery.catch(() => {});
    this.instructionSnapshot = this.loadStartupInstructions();
    if (this.store) {
      this.history = identifyHistory(await this.store.load(), 'legacy-sdk');
      if (supportsSessionState(this.store)) {
        const state = await this.store.loadState();
        if (
          this.configuredConversationId &&
          this.configuredConversationId !== state.header.conversationId
        )
          throw new Error('Session conversation identity mismatch');
        this.persistentId = state.header.conversationId;
        this.totalTurns = state.records.filter((r) => r.type === 'run_started').length;
        // 主任务消耗与逐消息消耗共用同一恢复口径：旧记录缺 assistantUsages 时只是没有展示值。
        this.restoreUsageFromRecords(state.records);
        for (const record of state.records.filter(
          (r) => r.type === 'usage' && r.payload.role === 'summary' && !r.payload.importedFromFork,
        )) {
          this.accountSummaryUsage(
            String(record.payload.attemptId),
            record.payload.usage as unknown as Usage | undefined,
          );
        }
      } else this.usageKnown = this.history.length === 0;
    }
    const recovered = await recovery;
    if (recovered > 0)
      await this.eventLogger.record({
        level: 'warn',
        domain: 'core.session',
        event: 'audit.recovered_unknown',
        sessionId: this.sessionId,
        fields: { count: recovered },
      });
    this.context = this.createContextManager();
    // Fork 前缀仅作为内存投影种子；ephemeral 子会话不把它写入自己的 JSONL。
    if (this.fixedPrompt?.messages.length && this.history.length === 0) {
      this.history = structuredClone([...this.fixedPrompt.messages]);
    }
    await this.context.restore(this.history);
    await this.skillRegistry?.refresh();
    this.skillRuntime?.syncTools();
    this.pendingResume = this.history.length > 0;
    await this.hooks.emit('session:start', { logger: this.logger });
    await this.eventLogger.record({
      level: 'info',
      domain: 'core.session',
      event: 'session.started',
      sessionId: this.sessionId,
      fields: { modelId: this.router.getProfile('default').id },
    });
    this.initialized = true;
  }

  /** 挂载插件并执行 setup；销毁后或运行中拒绝，setup 失败的插件不进入已装列表。 */
  async use(plugin: AgentPlugin): Promise<void> {
    if (this.destroyed) {
      throw new Error(`Cannot mount plugin '${plugin.name}': session already destroyed`);
    }
    this.assertIdle(`mount plugin '${plugin.name}'`);
    await plugin.setup({
      tools: this.tools,
      hooks: this.hooks,
      rootDir: this.rootDir,
      logger: this.logger,
    });
    this.plugins.push(plugin);
  }

  /**
   * 获取当前会话已成功挂载的扩展插件只读列表。
   *
   * 保证返回当前状态的独立切片，外部修改不污染内部挂载表。
   */
  getPlugins(): readonly AgentPlugin[] {
    return [...this.plugins];
  }

  /**
   * 获取当前会话绑定的路径沙箱实例。
   *
   * 保证：
   * - 返回由当前会话独立持有的 PathSandbox 实例，其根目录严格绑定到当前会话的 workspaceRoot；
   * - 外部通过此沙箱执行路径规范化与逃逸校验时，遵循 native realpath 解析语义。
   */
  getSandbox(): PathSandbox {
    return this.sandbox;
  }

  /**
   * 获取当前会话持有的工作区写租约协调器。
   *
   * 约束：宿主在会话外发起子代理派发（如 CLI `/delegate`）时必须传入同一实例，
   * 子会话据此与父会话共享写互斥；另建协调器会绕过互斥，导致并发写同一工作区。
   */
  getLeaseCoordinator(): WorkspaceLeaseCoordinator {
    return this.leaseCoordinator;
  }

  /**
   * 绑定或更新结构化提问挂起通道；传入 `undefined` 时回退为非交互即时响应。
   */
  setQuestionHandler(handler: QuestionHandler | undefined): void {
    this.questionHandler = handler;
  }

  /**
   * 空闲时原子替换角色的模型绑定；本方法不改变当前角色或工具权限。
   * @param profile 模型协议、请求目标和输出预算。
   * @param role 被配置的主任务或摘要角色。
   * @param provider 与目标匹配的适配器；省略时只允许复用相同目标。
   * @throws {ModelError} 协议、模型、端点或 workspace 与适配器错配，旧绑定保留。
   * @throws {SessionBusyError} 正在执行或清理当前任务。
   */
  switchModel(profile: ModelProfile, role: ModelRole = 'default', provider?: ModelProvider): void {
    this.assertIdle('switch models');
    resolveContextWindow(profile.contextWindow);
    createContextBudget(profile.contextWindow, profile.maxOutputTokens);
    if (!provider) {
      const current = this.router.getProfile(role);
      if (
        current.provider !== profile.provider ||
        current.modelName !== profile.modelName ||
        current.baseURL.replace(/\/+$/, '') !== profile.baseURL.replace(/\/+$/, '') ||
        current.anthropicWorkspaceId !== profile.anthropicWorkspaceId
      )
        throw new ModelError('Changing a model binding requires a matching provider', {
          stage: 'request',
          retryable: false,
        });
      provider = this.router.resolve(role);
    }
    this.router.setRole(role, profile, provider);
    this.lastPrimaryProfile = undefined;
    this.lastPrimaryProvider = undefined;
    this.lastPrimaryRole = undefined;
    this.context.invalidate();
    this.logger?.(`Switched model for role [${role}] to ${profile.name} (${profile.modelName})`);
  }

  /** 查询指定绑定或当前明确选择的主任务模型，返回独立配置副本。 */
  getActiveProfile(role: ModelRole = this.primaryRole): ModelProfile {
    return this.router.getProfile(role);
  }

  /**
   * 捕获当前父轮 Fork 快照；仅在已有真实模型请求后可用。
   *
   * 保证：
   * - 系统提示词与工具定义取最近一次实际请求，不重新拼装；
   * - 消息前缀包含父截断历史与最后一条含 `tool_use` 的 assistant 消息，
   *   并在内部 `tool` 消息为每个调用填入静态占位，线协议角色由提供方转换；
   * - 找不到含工具调用的 assistant 消息时只返回空前缀，由调用方追加任务指令。
   */
  getForkSnapshot(): ForkContextSnapshot | undefined {
    // 切换角色或模型后，旧提示词和新绑定不能拼成可复用快照。
    if (!this.lastRenderedSystemPrompt || !this.lastPrimaryProfile || !this.lastPrimaryRole)
      return undefined;
    const modelId = this.lastPrimaryProfile.id;
    const modelRole = this.lastPrimaryRole;
    const tools = this.lastRequestTools ?? [];
    const messages = this.context.project(this.history);
    let anchor = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (
        message.role === 'assistant' &&
        message.content.some((block) => block.type === 'tool_use')
      ) {
        anchor = index;
        break;
      }
    }
    if (anchor < 0) {
      return {
        systemPrompt: this.lastRenderedSystemPrompt,
        tools,
        messages: [],
        modelId,
        modelRole,
      };
    }
    return {
      systemPrompt: this.lastRenderedSystemPrompt,
      tools,
      messages: forkHistory(messages.slice(0, anchor), messages[anchor]!),
      modelId,
      modelRole,
    };
  }

  /** 空闲时显式选择场景；缺少映射或凭据时拒绝，不回退默认模型、不修改权限。 */
  selectModelRole(role: PrimaryModelRole): void {
    this.assertIdle('select model role');
    this.resolvePrimaryBinding(role);
    this.primaryRole = role;
    this.lastPrimaryProfile = undefined;
    this.lastPrimaryProvider = undefined;
    this.lastPrimaryRole = undefined;
    this.context.invalidate();
  }

  /** 返回本进程明确选择的场景，历史恢复不改变此状态。 */
  getModelRole(): PrimaryModelRole {
    return this.primaryRole;
  }

  /** 严格解析主任务快照，在输入落盘与网络调用之前检查角色、凭据与预算。 */
  private resolvePrimaryBinding(role: PrimaryModelRole) {
    if (!['default', 'planning', 'execution', 'fast'].includes(role))
      throw new ModelError('Invalid primary model role', { stage: 'request', retryable: false });
    const binding = this.router.getBinding(role, true);
    createContextBudget(binding.profile.contextWindow, binding.profile.maxOutputTokens);
    if (binding.provider.credentialsReady === false)
      throw new ModelError(`Model role '${role}' requires credentials`, {
        stage: 'request',
        retryable: false,
      });
    return binding;
  }

  /** 只在空闲时切换本次会话模式；宿主负责 FullAccess 的显式选择交互。 */
  switchMode(mode: SessionMode): void {
    this.assertIdle('switch permission mode');
    this.mode = mode;
    this.context.invalidate();
  }

  getMode(): SessionMode {
    return this.mode;
  }

  /** 空闲时更新模型请求自动退避重试与断流恢复策略；运行中调用抛 SessionBusyError。 */
  setRetryOptions(retry?: ModelRetryOptions): void {
    this.assertIdle('configure retry options');
    this.retryOptions = retry;
  }

  /** 读取当前生效的模型自动重试策略配置副本。 */
  getRetryOptions(): ModelRetryOptions | undefined {
    return this.retryOptions ? { ...this.retryOptions } : undefined;
  }

  /** 获取当前会话生效的权限规则列表。 */
  getPermissionRules(): readonly PermissionRule[] {
    return this.permissionRules;
  }

  /** 读取当前会话内存中的结构化权限规则快照（含通过 `allow_session` 或设置页写入的条目）。 */
  getSessionPermissionRules(): PermissionRuleEntry[] {
    return this.approvalCache.listRules();
  }

  /** 在当前会话内存中新增或幂等更新一条结构化权限规则（不落盘，仅作用于本会话）。 */
  upsertSessionPermissionRule(
    entry: Omit<PermissionRuleEntry, 'id'> & { id?: string },
  ): PermissionRuleEntry {
    return this.approvalCache.upsertRule(entry);
  }

  /** 按 ID 移除当前会话内存中的结构化权限规则。 */
  removeSessionPermissionRule(ruleId: string): boolean {
    return this.approvalCache.removeRule(ruleId);
  }

  /** 清空当前会话的精确审批指纹缓存，供宿主在权限规则变更或撤销后统一失效旧记忆。 */
  clearApprovalCache(): void {
    this.approvalCache.clearChoices();
  }

  /** 返回当前会话已生效的全部指令来源物理路径（含启动目录链与运行期按需注入的子目录指令），不暴露指令正文。 */
  getInstructionSources(): string[] {
    const seen = new Set<string>();
    const ordered: string[] = [];
    const pushUnique = (filePath: string) => {
      const key = normalizeInstructionPathKey(filePath);
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(filePath);
      }
    };
    for (const source of this.instructionSnapshot?.sources ?? []) {
      pushUnique(source.path);
    }
    this.syncDynamicInstructionsFromProjectedHistory();
    for (const filePath of this.dynamicInstructionPaths.values()) {
      pushUnique(filePath);
    }
    return ordered;
  }

  private loadStartupInstructions(): InstructionSnapshot {
    if (this.omitProjectInstructions) return { sources: [], totalBytes: 0 };
    return loadInstructions({
      projectRoot: this.instructionProjectRoot,
      cwd: this.cwd,
      ...(this.userInstructionsPaths
        ? { userFiles: this.userInstructionsPaths }
        : this.userInstructionsPath !== undefined
          ? { userFile: this.userInstructionsPath }
          : {}),
    });
  }

  /** 从当前有效投影历史重建已注入的子目录指令集合，兼顾重开会话去重与压缩淘汰后按需重注。 */
  private syncDynamicInstructionsFromProjectedHistory(): {
    coveredDirs: Set<string>;
    activeBytes: number;
  } {
    const coveredDirs = new Set<string>();
    let activeBytes = 0;
    try {
      const root = fs.realpathSync.native(this.instructionProjectRoot);
      const cwd = fs.realpathSync.native(this.cwd);
      coveredDirs.add(normalizeInstructionPathKey(root));
      const relCwd = path.relative(root, cwd);
      if (relCwd && !relCwd.startsWith('..') && !path.isAbsolute(relCwd)) {
        let dir = root;
        for (const seg of relCwd.split(path.sep).filter(Boolean)) {
          dir = path.join(dir, seg);
          try {
            coveredDirs.add(normalizeInstructionPathKey(fs.realpathSync.native(dir)));
          } catch {
            coveredDirs.add(normalizeInstructionPathKey(dir));
          }
        }
      }

      const validFilenames = new Set<string>(PROJECT_INSTRUCTION_FILENAMES);
      const activeNestedMap = new Map<string, string>();
      const countedPaths = new Set<string>();
      for (const msg of this.context.project(this.history)) {
        if (msg.role !== 'tool') continue;
        for (const block of msg.content) {
          if (block.type !== 'tool_result' || block.isError) continue;
          // 仅信任宿主写入的结构化 nestedInstructions 元数据，不解析普通工具文本输出，防止文档内容伪造标记跳过真实指令。
          if (!block.nestedInstructions || block.nestedInstructions.length === 0) continue;
          for (const item of block.nestedInstructions) {
            const relPath = item.relativePath?.trim();
            if (!relPath || path.isAbsolute(relPath)) continue;
            const candidate = path.resolve(root, relPath);
            if (!isPathInside(root, candidate)) continue;
            let canonical = candidate;
            try {
              canonical = fs.realpathSync.native(candidate);
            } catch {
              /* 文件事后被删仍按工作区相对路径保留目录去重语义 */
            }
            if (!isPathInside(root, canonical)) continue;
            if (!validFilenames.has(path.basename(canonical))) continue;
            const dirKey = normalizeInstructionPathKey(path.dirname(canonical));
            const fileKey = normalizeInstructionPathKey(canonical);
            coveredDirs.add(dirKey);
            activeNestedMap.set(dirKey, canonical);
            if (!countedPaths.has(fileKey)) {
              countedPaths.add(fileKey);
              activeBytes += Math.max(0, item.bytes);
            }
          }
        }
      }
      this.dynamicInstructionPaths.clear();
      for (const [k, v] of activeNestedMap) {
        this.dynamicInstructionPaths.set(k, v);
      }
    } catch {
      /* 路径异常时降级为空集合，不阻断主流程 */
    }
    return { coveredDirs, activeBytes };
  }

  private async appendNestedInstructionsForToolResult(
    tool: Tool,
    input: Record<string, unknown>,
    result: ToolResultBlock,
    runId: string,
    inFlightDirs: Set<string>,
    inFlightBytes: { value: number },
  ): Promise<void> {
    if (result.isError) return;
    if (this.omitProjectInstructions) return;
    if (
      tool.name !== 'read_file' &&
      tool.name !== 'write_file' &&
      tool.name !== 'edit_file' &&
      tool.name !== 'multi_edit' &&
      tool.name !== 'apply_patch'
    ) {
      return;
    }
    try {
      const targetPaths =
        tool.name === 'read_file'
          ? typeof input.path === 'string' && input.path.trim()
            ? [input.path]
            : []
          : extractFileWriteTargetPaths(tool.name, input);
      if (targetPaths.length === 0) return;

      const { coveredDirs, activeBytes } = this.syncDynamicInstructionsFromProjectedHistory();
      for (const d of inFlightDirs) {
        coveredDirs.add(d);
      }
      const beforeDirs = new Set(coveredDirs);

      const baseBytes =
        (this.instructionSnapshot?.totalBytes ?? 0) + activeBytes + inFlightBytes.value;
      const isFullRead =
        tool.name === 'read_file' && input.startLine === undefined && input.endLine === undefined;
      const discovery = discoverNestedInstructions({
        projectRoot: this.instructionProjectRoot,
        workspaceRoot: this.workspaceRoot,
        targetPaths,
        ...(isFullRead ? { selfReadPaths: targetPaths } : {}),
        coveredDirectories: coveredDirs,
        currentTotalBytes: baseBytes,
      });
      // 仅记录本批尚未落盘的新发现目录，绝不把历史 coveredDirs 灌回 inFlightDirs，
      // 避免轮内触发 L1 剪枝或 L2 压缩后永久抑制已淘汰子目录指令的重新补注。
      for (const d of coveredDirs) {
        if (!beforeDirs.has(d)) inFlightDirs.add(d);
      }
      inFlightBytes.value += Math.max(0, discovery.nextTotalBytes - baseBytes);

      if (discovery.loaded.length > 0) {
        const blockText = formatNestedInstructionsBlock(discovery.loaded);
        result.content = result.content ? `${result.content}\n\n${blockText}` : blockText;
        result.nestedInstructions = discovery.loaded.map((item) => ({
          relativePath: item.relativePath,
          bytes: Buffer.byteLength(item.content, 'utf8'),
        }));
        for (const item of discovery.loaded) {
          this.dynamicInstructionPaths.set(
            normalizeInstructionPathKey(path.dirname(item.path)),
            item.path,
          );
          await this.eventLogger.record({
            level: 'info',
            domain: 'core.context',
            event: 'instructions.nested_loaded',
            sessionId: this.sessionId,
            runId,
            fields: {
              byteLength: Buffer.byteLength(item.content, 'utf8'),
              pathDigest: digestLogPath(item.path),
              count: discovery.loaded.length,
            },
          });
        }
      }

      for (const skipped of discovery.skipped) {
        await this.eventLogger.record({
          level: 'warn',
          domain: 'core.context',
          event: 'instructions.nested_skipped',
          sessionId: this.sessionId,
          runId,
          fields: {
            reason: skipped.reason,
            pathDigest: digestLogPath(skipped.path),
          },
        });
      }
    } catch {
      /* 子目录指令按需补充为最佳努力增强，任何异常绝不污染已成功的工具调用结果 */
    }
  }

  /** 稳定会话身份，独立于当前进程日志实例和每次用户交互。 */
  get conversationId(): string {
    return this.persistentId;
  }

  /** 返回原始历史独立快照，外部修改不会改变落盘事实或当前工具事务。 */
  getHistory(): CanonicalMessage[] {
    return structuredClone(this.history);
  }

  /** 返回当前投影视图，区别于原始历史；不执行模型或 Hook。 */
  getContextHistory(): CanonicalMessage[] {
    return this.context.project(this.history);
  }

  /** 查询技能元数据、诊断、发现环境与本轮活动状态；只读，不加载正文或改变权限。 */
  getSkills(query = '') {
    const skills = this.skillRegistry?.list('host', query) ?? [];
    const catalog = this.createPromptAssembler(
      this.lastPrimaryProfile ?? this.getActiveProfile(),
      this.context.project(this.history),
    ).getSkillCatalog();
    return {
      enabled: this.skillRegistry?.enabled ?? false,
      skills,
      diagnostics: this.skillRegistry?.diagnostics ?? [],
      roots: this.skillRegistry?.roots ?? [],
      lifecycle: this.skillRegistry?.lifecycle ?? [],
      activations: this.skillRuntime?.activations ?? [],
      content: inspectSkillContent(this.history, this.context.project(this.history)),
      catalog: { included: catalog.included, omitted: catalog.omitted },
    };
  }

  /** 查询最近最终请求的预算快照，尚未准备请求时返回 undefined。 */
  getContextSnapshot(): ContextSnapshot | undefined {
    const snapshot = this.context.getSnapshot();
    const profile = this.lastPrimaryProfile ?? this.getActiveProfile();
    if ((snapshot && !snapshot.stale && snapshot.modelId === profile.id) || !this.initialized)
      return snapshot;
    const provider = this.lastPrimaryProvider ?? this.router.resolve(this.primaryRole);
    const history = this.context.project(this.history);
    const assembler = this.createPromptAssembler(profile, history);
    return this.context.inspect(
      this.history,
      {
        systemPrompt: assembler.assemble(),
        messages: provider.binding ? projectProtocolHistory(history, provider.binding) : history,
        tools: filterToolsForModel(
          visibleTools(this.tools.list(), this.mode, this.permissionRules),
          profile,
        ).map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
      profile,
    );
  }

  /** 执行中止后的工具/摘要与存储收口期间仍返回 true。 */
  isBusy(): boolean {
    return this.activeRun;
  }

  /**
   * 空闲期后台预摘要入口：上下文达到 65% 预算线时生成待激活检查点。
   *
   * 边界：运行中、已销毁或尚无主模型画像时直接跳过；预摘要只驻留内存，
   * 失败仅写诊断，必须保留同步摘要在阈值处兜底。
   */
  async prewarmContextSummary(signal?: AbortSignal): Promise<boolean> {
    if (!this.initialized || this.destroyed || this.isBusy()) return false;
    const profile = this.lastPrimaryProfile;
    if (!profile) return false;
    const provider = this.lastPrimaryProvider ?? this.router.resolve(this.primaryRole);
    const history = this.context.project(this.history);
    const assembler = this.createPromptAssembler(profile, history);
    const request: ModelRequest = {
      systemPrompt: assembler.assemble(),
      messages: provider.binding ? projectProtocolHistory(history, provider.binding) : history,
      tools: filterToolsForModel(
        visibleTools(this.tools.list(), this.mode, this.permissionRules),
        profile,
      ).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    };
    try {
      return await this.context.precomputeSummary(this.history, request, profile, signal);
    } catch {
      this.onDiagnostic?.('Background pre-compaction skipped; synchronous summary remains active');
      return false;
    }
  }

  /** 返回独立统计快照，宿主修改嵌套指标不会改变会话状态或预算展示。 */
  getStats(): SessionStats {
    const activeProfile = this.lastPrimaryProfile ?? this.getActiveProfile();
    const costsByCurrency: Partial<Record<PricingCurrency, number>> = {};
    if (this.costMicrosByCurrency.CNY !== undefined) {
      costsByCurrency.CNY = this.costMicrosByCurrency.CNY / 1_000_000;
    }
    if (this.costMicrosByCurrency.USD !== undefined) {
      costsByCurrency.USD = this.costMicrosByCurrency.USD / 1_000_000;
    }
    const hasCosts = Object.keys(costsByCurrency).length > 0;
    // 只要会话内出现过未配置单价的用量，即视为账本不完整（costAvailable = false），防止把已知小计误当全量合计。
    const costAvailable =
      !this.unpricedUsageSeen &&
      (this.costAvailable || (this.accountedAttempts.size === 0 && Boolean(activeProfile.pricing)));
    return structuredClone({
      conversationId: this.persistentId,
      usageKnown: this.usageKnown,
      summaryUsage: { ...this.summaryUsage },
      summaryUsageKnown: this.summaryUsageKnown,
      contextSnapshot: this.getContextSnapshot(),
      totalTurns: this.totalTurns,
      totalTokens: { ...this.usageStats },
      ...(hasCosts ? { costsByCurrency } : {}),
      costAvailable,
      activeModel: activeProfile.name,
      loadedToolsCount: this.tools.list().length,
      lastMetrics: this.lastMetrics,
      lastRunMetrics: this.lastRunMetrics,
      contextUsage: this.lastPrimaryProfile
        ? (this.lastRunMetrics?.contextUsage ?? this.createContextUsage())
        : this.createContextUsage(),
    });
  }

  /**
   * 导出当前会话的只读上下文解剖快照（8 维构成、可见工具源、剪枝映射与持久化控制记录）。
   *
   * 约束：只读无副作用，可在运行中或空闲时由宿主 `ContextInspector` 调用。
   */
  async inspectContextAnatomy(): Promise<SessionContextAnatomy> {
    if (!this.initialized && !this.activeRun && !this.destroyed) {
      await this.init();
    }
    const profile = this.lastPrimaryProfile ?? this.getActiveProfile();
    const projectedHistory = this.context.project(this.history);
    const assembler = this.createPromptAssembler(profile, projectedHistory);
    const sections = assembler.inspectSections();
    const visible = filterToolsForModel(
      visibleTools(this.tools.list(), this.mode, this.permissionRules),
      profile,
    ).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: structuredClone(tool.parameters),
      source: this.tools.sourceOf(tool.name) ?? tool.metadata?.source ?? 'builtin',
    }));
    let records: readonly SessionRecord[] = [];
    if (this.store && supportsSessionState(this.store)) {
      const state = await this.store.loadState();
      records = this.filterActiveBranchRecords(state.records, state.activeLeafId);
    }
    return {
      conversationId: this.persistentId,
      profile: structuredClone(profile),
      rawHistory: structuredClone(this.history),
      projectedHistory: structuredClone(projectedHistory),
      baseSystemPrompt: sections.baseSystem,
      skillCatalogText: sections.skillCatalog,
      instructionSources: structuredClone([...sections.instructionSources]),
      visibleTools: visible,
      prunedToolCalls: this.context.getPrunedToolCalls(),
      checkpoint: this.context.getCheckpoint(),
      contextSnapshot: this.getContextSnapshot(),
      messageUsages: new Map(this.messageUsages),
      records,
    };
  }

  /** 返回最近请求指标的独立副本；尚无完成请求时返回 undefined。 */
  getLastMetrics(): TurnMetrics | undefined {
    return this.lastMetrics ? structuredClone(this.lastMetrics) : undefined;
  }

  /** 返回最近用户任务指标的独立副本；恢复的 usage 不伪造实时任务指标。 */
  getLastRunMetrics(): RunMetrics | undefined {
    return this.lastRunMetrics ? structuredClone(this.lastRunMetrics) : undefined;
  }

  /**
   * 返回助手消息 ID → 该次模型响应消耗的只读副本。
   *
   * 边界：只有模型真实回报 usage 的消息才出现在映射里；旧会话缺少逐消息记录时
   * 返回空映射，宿主据此隐藏 token 文案，不做估算或补零。映射内容仅用于展示，
   * 不参与权限、预算或落盘事实。
   */
  getMessageUsages(): ReadonlyMap<string, Usage> {
    return new Map(this.messageUsages);
  }

  /**
   * 将外部收件箱（`WatchInbox` / `SessionInbox`）直接写入会话存储的背景通知同步进当前内存历史。
   *
   * 约束：仅在会话空闲时调用；当磁盘历史存在尚未进入内存的尾部消息或分支切换时同步上下文投影，
   * 避免自动续跑或手动提问在陈旧内存历史上盲跑。
   */
  async syncExternalHistory(): Promise<boolean> {
    this.assertIdle('sync external history');
    if (!this.initialized) await this.init();
    return this.pullExternalAppends();
  }

  /**
   * 严格校验当前或指定主任务角色的绑定、凭据与上下文预算，供宿主在破坏性分支回退前预检。
   */
  validatePrimaryBinding(role: PrimaryModelRole = this.primaryRole): void {
    this.resolvePrimaryBinding(role);
  }

  /**
   * 回退最后一轮或指定历史轮次（用户输入及其全部回答），创建并切换到新分支后重载内存状态。
   *
   * 约束与边界：
   * - 必须在空闲会话调用，且异步落盘期间全程持有 `activeRun` 忙碌锁，阻止监视续跑或并发操作穿插；
   * - 依赖具备分支能力的状态化 Store（v2 会话），旧 SDK Store 或 v1 只读会话抛
   *   `REWIND_UNAVAILABLE`，不做破坏性降级；
   * - 默认切点取最后一条 `run_started` 的父记录；传入 `targetMessageId` 时按该用户消息定位对应
   *   `run_started` 的父记录，未闭合工具事务由 Store 拒绝分叉；
   * - 返回新旧分支 ID 以及被回退轮次的原始用户消息副本（完整保留 `referenceSource` / `promptSource` /
   *   `skillSource` 与未脱敏原文），供宿主无损重放或在预检失败时回滚分支。
   *
   * @param options 可选回退定位参数（`targetMessageId` 指定历史用户消息 ID）。
   * @returns 新旧分支 ID、被截断轮次的用户消息副本及起始时间戳。
   * @throws {SessionBusyError} 会话正在运行或清理时抛出。
   * @throws {KapibalaError} 没有可回退轮次、目标消息不存在或存储不支持分支时抛出（code `REWIND_UNAVAILABLE`）。
   */
  async rewindLastTurn(options?: { readonly targetMessageId?: string }): Promise<{
    branchId: string;
    previousBranchId: string;
    rewoundUserMessage?: CanonicalMessage;
    rewoundAt?: number;
  }> {
    this.assertIdle('rewind last turn');
    this.activeRun = true;
    try {
      if (!this.initialized) await this.init();
      const stateful = this.store && supportsSessionState(this.store) ? this.store : undefined;
      const branching = stateful && hasBranchingStore(stateful) ? stateful : undefined;
      if (!branching || branching.isReadOnly?.())
        throw new KapibalaError('Session store does not support rewinding the last turn', {
          code: 'REWIND_UNAVAILABLE',
          retryPolicy: 'after_user_action',
          safeMessage: '当前会话不支持重试上一轮',
        });
      await this.pullExternalAppends();
      const before = await branching.loadState();
      const previousBranchId = branching.getActiveBranchId?.() ?? before.activeBranchId;
      const runRecords = before.records.filter((record) => record.type === 'run_started');

      let targetRun = runRecords.at(-1);
      let matchedUser: CanonicalMessage | undefined;
      const targetMessageId = options?.targetMessageId?.trim();
      if (targetMessageId) {
        matchedUser = this.history.find((msg) => msg.role === 'user' && msg.id === targetMessageId);
        if (!matchedUser) {
          throw new KapibalaError(`Target user message not found for rewind: ${targetMessageId}`, {
            code: 'REWIND_UNAVAILABLE',
            retryPolicy: 'after_user_action',
            safeMessage: '未找到待重试的历史轮次消息',
          });
        }
        const targetInteractionId = matchedUser.interactionId;
        targetRun = targetInteractionId
          ? runRecords.find(
              (record) =>
                String(record.payload.runId ?? record.payload.interactionId ?? '') ===
                targetInteractionId,
            )
          : undefined;
        if (!targetRun) {
          const msgRecordIndex = before.records.findIndex(
            (record) =>
              record.type === 'message' &&
              (record.recordId === targetMessageId ||
                (record.payload as { id?: unknown }).id === targetMessageId),
          );
          if (msgRecordIndex >= 0) {
            for (let i = msgRecordIndex; i >= 0; i--) {
              if (before.records[i]?.type === 'run_started') {
                targetRun = before.records[i];
                break;
              }
            }
          }
        }
      } else {
        const lastRunId = String(
          targetRun?.payload.runId ?? targetRun?.payload.interactionId ?? '',
        );
        matchedUser =
          (lastRunId
            ? this.history.find((msg) => msg.role === 'user' && msg.interactionId === lastRunId)
            : undefined) ??
          [...this.history]
            .reverse()
            .find((msg) => msg.role === 'user' && !msg.watchSource && !msg.subagentSource);
      }

      if (!targetRun?.parentId)
        throw new KapibalaError('No turn available to rewind', {
          code: 'REWIND_UNAVAILABLE',
          retryPolicy: 'after_user_action',
          safeMessage: '没有可重试的上一轮对话',
        });
      const rewoundUserMessage = matchedUser ? structuredClone(matchedUser) : undefined;
      const rewoundAt = rewoundUserMessage?.timestamp;

      const branchId = `retry-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      await branching.createBranch(branchId, targetRun.parentId);
      await branching.selectBranch(branchId);

      const next = await branching.loadState();
      this.history = identifyHistory(await branching.load(), 'legacy-sdk');
      this.totalTurns = next.records.filter((record) => record.type === 'run_started').length;
      this.restoreUsageFromRecords(next.records);
      this.lastMetrics = undefined;
      this.lastRunMetrics = undefined;
      this.pendingResume = false;
      this.activeRunUsages.clear();
      this.context = this.createContextManager();
      await this.context.restore(this.history);
      return {
        branchId,
        previousBranchId,
        ...(rewoundUserMessage ? { rewoundUserMessage } : {}),
        ...(rewoundAt !== undefined ? { rewoundAt } : {}),
      };
    } finally {
      this.activeRun = false;
    }
  }

  /**
   * 空闲时切回指定既有分支并完整重建内存历史、投影与 usage 统计（用于重试启动前失败时的无损回滚）。
   */
  async restoreBranch(branchId: string): Promise<void> {
    this.assertIdle('restore session branch');
    this.activeRun = true;
    try {
      if (!this.initialized) await this.init();
      const stateful = this.store && supportsSessionState(this.store) ? this.store : undefined;
      const branching = stateful && hasBranchingStore(stateful) ? stateful : undefined;
      if (!branching || branching.isReadOnly?.()) return;
      await branching.selectBranch(branchId);
      const next = await branching.loadState();
      this.history = identifyHistory(await branching.load(), 'legacy-sdk');
      this.totalTurns = next.records.filter((record) => record.type === 'run_started').length;
      this.restoreUsageFromRecords(next.records);
      this.lastMetrics = undefined;
      this.lastRunMetrics = undefined;
      this.pendingResume = false;
      this.activeRunUsages.clear();
      this.context = this.createContextManager();
      await this.context.restore(this.history);
    } finally {
      this.activeRun = false;
    }
  }

  /**
   * 空闲时从当前分支（或指定切点记录）创建新分支、切换过去并写入一条跨分支背景摘要。
   *
   * 约束与失败边界：
   * - 全程持有 `activeRun` 会话互斥锁，运行中调用立即抛出 `SessionBusyError`；
   * - 在调用摘要模型之前预先校验 `branchId` 格式、分支唯一性、切点存在性与工具事务闭合性，避免无效参数白耗 token；
   * - 未提供 `customSummary` 时，缺省切点优先复用 `ContextManager` 当前投影（含已提交检查点摘要与剪裁后尾部），避免已压缩长会话超出摘要服务单次 4 调用预算；显式指定 `baseRecordId` 时按目标切点因果链投影；若切点尚无用户/助手对话正文则回退确定性宿主摘要；摘要阶段失败或中止时零落盘保持在原分支；
   * - 落盘完成后同步重载 `history`、主任务 `usage` 与 `ContextManager` 检查点状态。
   */
  async createBranchWithSummary(
    branchId: string,
    options?: CreateBranchWithSummaryOptions,
  ): Promise<{ branchId: string; summary: string }> {
    this.assertIdle('create branch with summary');
    this.activeRun = true;
    try {
      if (!this.initialized) await this.init();
      const stateful = this.store && supportsSessionState(this.store) ? this.store : undefined;
      const branching = stateful && hasBranchingStore(stateful) ? stateful : undefined;
      if (!branching || branching.isReadOnly?.()) {
        throw new KapibalaError('Session store does not support branching with summary', {
          code: 'BRANCH_UNAVAILABLE',
          retryPolicy: 'after_user_action',
          safeMessage: '当前会话不支持创建附带摘要的分支',
        });
      }
      await this.pullExternalAppends();
      if (!branchId || typeof branchId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(branchId)) {
        throw new Error(
          'Branch ID must be a non-empty string containing only alphanumeric, hyphen or underscore characters',
        );
      }
      const before = await branching.loadState();
      if (before.branchLeaves.has(branchId)) {
        throw new Error(`Branch already exists: ${branchId}`);
      }
      const sourceBranchId = branching.getActiveBranchId?.() ?? before.activeBranchId;
      const allRecords = branching.readRecords ? await branching.readRecords() : undefined;
      const fallbackRootId = allRecords?.[0]?.recordId;
      const targetBaseRecordId = options?.baseRecordId ?? before.activeLeafId ?? fallbackRootId;
      if (!targetBaseRecordId) {
        throw new KapibalaError('No base record available for branching', {
          code: 'BRANCH_UNAVAILABLE',
          retryPolicy: 'after_user_action',
          safeMessage: '当前会话缺少可用的分支切点记录',
        });
      }
      if (allRecords) {
        assertClosedToolTransaction(allRecords, targetBaseRecordId);
      }

      let summary: string;
      let generatedBy: 'model' | 'host';
      let modelId: string | undefined;

      if (options?.customSummary !== undefined) {
        const trimmed = options.customSummary.trim();
        if (!trimmed) {
          throw new KapibalaError('Branch summary text must not be empty', {
            code: 'INVALID_BRANCH_SUMMARY',
            safeMessage: '分支摘要内容不能为空',
          });
        }
        summary = truncateToolOutput(trimmed, 4000);
        generatedBy = 'host';
      } else {
        const sourceHistory =
          options?.baseRecordId && branching.buildProjection
            ? identifyHistory(
                await branching.buildProjection({
                  branchId: sourceBranchId,
                  leafRecordId: targetBaseRecordId,
                }),
                'branch-summary',
              )
            : identifyHistory(this.context.project(this.history), 'branch-summary');
        const hasConversationMessages = sourceHistory.some(
          (msg) => msg.role === 'user' || msg.role === 'assistant',
        );
        if (!hasConversationMessages) {
          summary = `源于分支 ${sourceBranchId}（切点尚无历史对话正文）。`;
          generatedBy = 'host';
        } else {
          if (options?.signal?.aborted) throw new AbortError();
          const summaryService = new SummaryService({
            router: this.router,
            projectRoot: this.projectRoot,
            estimator: this.estimator,
            onUsage: async (attemptId, usage, usedModelId) => {
              if (this.store && supportsSessionState(this.store)) {
                await this.store.appendRecord('usage', {
                  attemptId,
                  role: 'summary',
                  modelId: usedModelId,
                  usage: usage ? { ...usage } : undefined,
                  usageKnown: usage !== undefined,
                });
              }
              this.accountSummaryUsage(attemptId, usage);
            },
          });
          const candidate = await summaryService.generate(
            sourceHistory,
            undefined,
            options?.signal,
          );
          summary = formatContextSummaryAsText(candidate.summary);
          generatedBy = 'model';
          modelId = candidate.modelId;
        }
      }

      await branching.createBranch(branchId, targetBaseRecordId);
      await branching.selectBranch(branchId);
      if (branching.appendBranchSummary) {
        await branching.appendBranchSummary({
          summary,
          sourceBranchId,
          generatedBy,
          ...(modelId ? { modelId } : {}),
        });
      } else {
        await branching.appendRecord(
          'branch_summary',
          {
            branchId,
            sourceBranchId,
            summary,
            generatedBy,
            ...(modelId ? { modelId } : {}),
          },
          { branchId },
        );
      }

      const next = await branching.loadState();
      this.history = identifyHistory(await branching.load(), 'legacy-sdk');
      this.totalTurns = next.records.filter((record) => record.type === 'run_started').length;
      this.restoreUsageFromRecords(next.records);
      this.lastMetrics = undefined;
      this.lastRunMetrics = undefined;
      this.pendingResume = false;
      this.activeRunUsages.clear();
      this.context = this.createContextManager();
      await this.context.restore(this.history);
      return { branchId, summary };
    } finally {
      this.activeRun = false;
    }
  }

  /** 空闲时清空存储与全部内存状态；conversationId 不变，恢复语义等同全新会话。 */
  async reset(): Promise<void> {
    this.assertIdle('reset session');
    if (this.store) await this.store.clear();
    this.history = [];
    this.totalTurns = 0;
    this.pendingResume = false;
    this.usageStats = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    this.costMicrosByCurrency = {};
    this.costAvailable = false;
    this.unpricedUsageSeen = false;
    this.messageUsages.clear();
    this.activeRunUsages.clear();
    this.lastMetrics = undefined;
    this.lastRunMetrics = undefined;
    this.lastPrimaryProfile = undefined;
    this.lastPrimaryRole = undefined;
    this.lastPrimaryProvider = undefined;
    this.accountedAttempts.clear();
    this.usageKnown = true;
    this.summaryAttempts.clear();
    this.summaryUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    this.summaryUsageKnown = true;
    this.context.reset();
    this.logger?.('Session context cleared');
  }

  /**
   * 执行一次用户输入，并以宿主无关的语义事件流返回全过程。
   *
   * Core 不负责终端或图形界面渲染；CLI、TUI、GUI 与其它宿主应消费同一组
   * {@link SessionEvent}，分别完成展示、交互和中止控制。
   *
   * @param userInput 用户本轮输入。
   * @param options 可选中止信号与显式主任务角色；角色在整个工具任务内固定。
   * @returns 文本、思考、工具、指标和错误等结构化事件的异步流。
   * @throws {SessionBusyError} 当前会话已有正在执行的 run 时抛出。
   * @throws {ModelError} 显式角色缺少绑定或凭据时，在输入落盘和网络调用前抛出。
   */
  run(
    userInput: string,
    options?: {
      signal?: AbortSignal;
      role?: PrimaryModelRole;
      retry?: Partial<ModelRetryOptions>;
      attachments?: readonly ImageBlock[];
    },
  ): AsyncIterable<SessionEvent> {
    return cancellableGenerator(
      (signal) =>
        this.runOperation(userInput, {
          signal,
          role: options?.role,
          retry: options?.retry,
          attachments: options?.attachments,
        }),
      options?.signal,
    );
  }

  /** 显式用户技能入口；任务原文单条提交，与普通run共享互斥、取消及清理，不恢复历史授权。 */
  runSkill(
    name: string,
    task: string,
    options?: { signal?: AbortSignal; role?: PrimaryModelRole; retry?: Partial<ModelRetryOptions> },
  ): AsyncIterable<SessionEvent> {
    return cancellableGenerator(
      (signal) => this.runSkillOperation(name, task, { ...options, signal }),
      options?.signal,
    );
  }

  /**
   * 用户技能入口的前置阶段：先按技能声明解析 `model` 场景角色，再进入统一运行锁。
   * `context: fork` 技能在此直接派发隔离子会话，不把正文内联进父会话。
   */
  private async *runSkillOperation(
    name: string,
    task: string,
    options: { signal?: AbortSignal; role?: PrimaryModelRole; retry?: Partial<ModelRetryOptions> },
  ): AsyncGenerator<SessionEvent> {
    this.assertIdle('prepare skill run');
    if (!this.initialized) await this.init();
    const definition = await this.skillRegistry?.load(name, 'user', options.signal);
    if (!definition) {
      yield* this.runOperation(task, options, name);
      return;
    }
    if (definition.context === 'fork') {
      await this.authorizeSkill(name, createLogId(), options.signal);
      this.reportSkillModifierFallbacks(name, definition);
      const notice = await this.launchUserForkSkill(definition, task, createLogId());
      yield* this.runOperation(notice, options, undefined);
      return;
    }
    const role = this.resolveSkillModelRole(definition, options.role);
    this.reportSkillModifierFallbacks(name, definition, role ?? options.role ?? this.primaryRole);
    yield* this.runOperation(task, { ...options, ...(role ? { role } : {}) }, name);
  }

  /**
   * 解析技能声明的 `model`：仅接受当前已绑定的主任务场景角色。
   * 解析保持静默，降级诊断统一由 {@link reportSkillModifierFallbacks} 输出，避免重复提示。
   */
  private resolveSkillModelRole(
    definition: SkillDefinition,
    requested?: PrimaryModelRole,
  ): PrimaryModelRole | undefined {
    const model = definition.model?.trim();
    if (!model || model === 'inherit' || requested) return undefined;
    if (['default', 'planning', 'execution', 'fast'].includes(model)) {
      try {
        this.resolvePrimaryBinding(model as PrimaryModelRole);
        return model as PrimaryModelRole;
      } catch {
        // 继续走统一降级诊断，避免把凭据缺失与配置缺失混为一谈。
      }
    }
    return undefined;
  }

  /**
   * 用户显式触发的 Fork 技能派发；返回可提交给父会话的简短回执说明。
   * 技能正文只进入子会话，父会话不内联正文、不建立活动技能。
   */
  private async launchUserForkSkill(
    definition: SkillDefinition,
    task: string,
    runId: string,
  ): Promise<string> {
    if (!this.forkSkillLauncher) {
      throw skillFailure(
        'SKILL_FORK_UNAVAILABLE',
        '当前宿主未配置 Fork 技能启动器，无法隔离执行该技能',
      );
    }
    const receipt = await this.forkSkillLauncher(
      {
        skillName: definition.name,
        body: definition.body,
        ...(definition.agent ? { agent: definition.agent } : {}),
        ...(definition.allowedTools ? { allowedTools: definition.allowedTools } : {}),
        prompt: task,
      },
      this.buildSkillForkContext(runId),
    );
    return `技能 "${definition.name}" 已按 context: fork 在隔离子会话中启动（agentId: ${receipt.agentId}）。当前会话不要重复执行该任务，终态结果将经子代理通知回投。\n\n任务原文：${task}`;
  }

  /**
   * 用户入口未能应用技能 model / effort 时的统一降级诊断。
   * `appliedModel` 为本次运行实际绑定的角色：一致时不重复提示已生效的声明。
   */
  private reportSkillModifierFallbacks(
    name: string,
    definition: SkillDefinition,
    appliedModel?: PrimaryModelRole,
  ): void {
    const effort =
      definition.effort && definition.effort !== 'inherit' ? definition.effort : undefined;
    if (effort) {
      this.onDiagnostic?.(
        `SKILL_EFFORT_UNSUPPORTED: 技能 "${name}" 声明 effort "${effort}"，当前提供方无推理强度通道，已忽略`,
      );
    }
    const model = definition.model?.trim();
    if (!model || model === 'inherit' || model === appliedModel) return;
    this.onDiagnostic?.(
      `SKILL_MODEL_FALLBACK: 技能 "${name}" 声明的 model "${model}" 未能应用，已沿用当前模型`,
    );
  }

  /** 构造用户入口的最小 Fork 上下文；与工具执行期上下文保持同一字段语义。 */
  private buildSkillForkContext(runId: string): SkillForkContext {
    return {
      leaseCoordinator: this.leaseCoordinator,
      rootDir: this.rootDir,
      workspaceRoot: this.workspaceRoot,
      executionCwd: this.executionCwd,
      sessionId: this.sessionId,
      branchId: this.activeBranchId(),
      runId,
      toolCallId: `skill-user-${runId}`,
      depth: this.depth,
      agentId: this.agentId,
      rootTaskId: this.rootTaskId ?? `root-${this.sessionId}`,
      parentPolicy: {
        mode: this.mode,
        rules: this.permissionRules,
        availableTools: this.tools.list(),
        workspaceRoot: this.workspaceRoot,
        executionCwd: this.executionCwd,
        currentDepth: this.depth,
      },
      forkSnapshot: () => this.getForkSnapshot(),
    };
  }

  /** 读取持久化层当前分支；不支持分支信息的存储固定按 main 处理。 */
  private activeBranchId(): string {
    if (!this.store || !('getActiveBranchId' in this.store)) return 'main';
    const getter = (this.store as { getActiveBranchId?: unknown }).getActiveBranchId;
    return typeof getter === 'function' ? (getter as () => string).call(this.store) : 'main';
  }

  /**
   * 受控任务准备入口：在同一运行锁内异步准备文本块/来源，预算和存储成功后才进入模型。
   *
   * @param task 用户显式任务正文（或命令描述）。
   * @param prepare 异步任务准备函数；在锁内执行，若准备失败或取消则释放锁且零 append。
   * @param options 可选中止信号、显式主任务角色、单轮重试覆盖与图片附件列表。
   * @returns 结构化事件的异步流。
   * @throws {SessionBusyError} 当前会话忙碌时抛出。
   */
  runPreparedTask(
    task: string,
    prepare: (context: PreparedTaskContext) => Promise<PreparedTaskResult>,
    options?: {
      signal?: AbortSignal;
      role?: PrimaryModelRole;
      retry?: Partial<ModelRetryOptions>;
      attachments?: readonly ImageBlock[];
    },
  ): AsyncIterable<SessionEvent> {
    return cancellableGenerator(
      (signal) =>
        this.runOperation(
          task,
          {
            signal,
            role: options?.role,
            retry: options?.retry,
            attachments: options?.attachments,
          },
          undefined,
          prepare,
        ),
      options?.signal,
    );
  }

  /** 单次任务执行主体；调用方 return 的中止与 finally 清理由外层统一协调。 */
  private async *runOperation(
    userInput: string,
    options?: {
      signal?: AbortSignal;
      role?: PrimaryModelRole;
      retry?: Partial<ModelRetryOptions>;
      attachments?: readonly ImageBlock[];
    },
    skillName?: string,
    prepare?: (context: PreparedTaskContext) => Promise<PreparedTaskResult>,
  ): AsyncGenerator<SessionEvent> {
    this.assertIdle('start another run');
    const role = options?.role ?? this.primaryRole;
    const { profile, provider } = this.resolvePrimaryBinding(role);
    this.lastPrimaryProfile = profile;
    this.lastPrimaryProvider = provider;
    this.lastPrimaryRole = role;
    this.activeRun = true;
    const runId = createLogId();
    const runStartTime = Date.now();
    const aggregate = {
      modelDurationMs: 0,
      thinkingDurationMs: 0,
      generationDurationMs: 0,
      toolDurationMs: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedPromptTokens: undefined as number | undefined,
      cacheCreationTokens: undefined as number | undefined,
      reasoningTokens: undefined as number | undefined,
      turns: 0,
      toolCalls: 0,
      ttftMs: undefined as number | undefined,
    };
    const runCostMicros: Partial<Record<PricingCurrency, number>> = {};
    let runCostAvailable = false;
    let runUnpricedSeen = false;
    let lastPromptTokens: number | undefined;
    let lastEstimatedPromptTokens: number | undefined;
    let runStatus: RunMetrics['status'] = 'completed';
    let modelFailure: ModelErrorInfo | undefined;
    let runFinalized = false;
    let runStarted = false;
    let previousRequest: ModelRequest | undefined;
    let forkAssistant: CanonicalMessage | undefined;
    // 在途消息只参与预算；正式历史仍由 Loop 在全部工具结果闭合后原子追加。
    let budgetToolMessages: readonly CanonicalMessage[] = [];
    // 每轮独立收集：run_finished 只持久化本轮新产生的逐消息消耗。
    this.activeRunUsages.clear();

    const finalizeRun = (status: RunMetrics['status']): RunMetrics => {
      const endTime = Date.now();
      if (lastEstimatedPromptTokens !== undefined && lastPromptTokens === undefined)
        this.usageKnown = false;
      const activeOutputMs = aggregate.thinkingDurationMs + aggregate.generationDurationMs;
      const fallbackOutputMs = Math.max(0, aggregate.modelDurationMs - (aggregate.ttftMs ?? 0));
      const effectiveOutputMs =
        activeOutputMs > 0
          ? activeOutputMs
          : fallbackOutputMs > 0
            ? fallbackOutputMs
            : aggregate.completionTokens > 0 && aggregate.modelDurationMs > 0
              ? aggregate.modelDurationMs
              : 0;
      const outputTokensPerSecond =
        aggregate.completionTokens > 0 && effectiveOutputMs > 0
          ? Number(((aggregate.completionTokens / effectiveOutputMs) * 1000).toFixed(2))
          : undefined;
      const costsByCurrency: Partial<Record<PricingCurrency, number>> = {};
      if (runCostMicros.CNY !== undefined) costsByCurrency.CNY = runCostMicros.CNY / 1_000_000;
      if (runCostMicros.USD !== undefined) costsByCurrency.USD = runCostMicros.USD / 1_000_000;
      return {
        startTime: runStartTime,
        endTime,
        totalDurationMs: endTime - runStartTime,
        ...aggregate,
        ...(outputTokensPerSecond !== undefined ? { outputTokensPerSecond } : {}),
        ...(Object.keys(costsByCurrency).length > 0 ? { costsByCurrency } : {}),
        costAvailable: !runUnpricedSeen && (runCostAvailable || Boolean(profile.pricing)),
        status,
        ...(modelFailure ? { failure: modelFailure } : {}),
        contextUsage: this.createContextUsage(
          lastPromptTokens ?? lastEstimatedPromptTokens,
          lastPromptTokens === undefined && lastEstimatedPromptTokens !== undefined,
        ),
      };
    };

    try {
      if (!this.initialized) {
        await this.init();
      } else {
        await this.pullExternalAppends();
      }
      if (this.pendingResume) {
        this.pendingResume = false;
        yield {
          type: 'session_resumed',
          conversationId: this.conversationId,
          runtimeSessionId: this.sessionId,
          messageCount: this.history.length,
        };
      }

      await this.eventLogger.record({
        level: 'info',
        domain: 'core.session',
        event: 'run.started',
        sessionId: this.sessionId,
        runId,
        fields: { modelId: profile.id, modelRole: role },
      });

      try {
        this.instructionSnapshot = this.loadStartupInstructions();
      } catch (error: unknown) {
        await this.eventLogger.record({
          level: 'warn',
          domain: 'core.session',
          event: 'instructions.refresh_failed',
          sessionId: this.sessionId,
          runId,
          fields: { status: 'retained_previous_snapshot' },
        });
        if (!this.instructionSnapshot) throw error;
      }

      const inputBudget = createContextBudget(
        profile.contextWindow,
        profile.maxOutputTokens,
      ).inputBudget;
      const toolSnapshot = this.tools.snapshot();
      let prepared: PreparedTaskResult | undefined;
      if (prepare) {
        prepared = await prepare({ signal: options?.signal, runId, tools: toolSnapshot });
        if (options?.signal?.aborted) throw new AbortError();
        if (prepared.skillName) skillName = prepared.skillName;
      }
      await this.skillRegistry?.refresh(options?.signal);
      this.skillRuntime?.syncTools();

      // 触发 prompt:submit（UserPromptSubmit）钩子：可硬阻断本轮发送，或注入 <= 8 KiB 的附加上下文。
      const promptHookContexts: string[] = [];
      const promptHookCtx = { signal: options?.signal, logger: this.logger };
      for (const hook of this.hooks.get('prompt:submit')) {
        if (options?.signal?.aborted) throw new AbortError();
        const decision = await hook(promptHookCtx, {
          prompt: userInput,
          runId,
          sessionId: this.persistentId,
        });
        if (!decision) continue;
        if (decision.action === 'block') {
          const reason = decision.reason.trim() || 'Blocked by UserPromptSubmit hook';
          throw new KapibalaError(reason, {
            code: 'HOOK_BLOCKED',
            retryPolicy: 'after_user_action',
            safeMessage: reason,
          });
        }
        if (decision.additionalContext?.trim()) {
          promptHookContexts.push(decision.additionalContext.trim());
        }
      }
      if (options?.signal?.aborted) throw new AbortError();
      const promptHookAdditionalContext =
        promptHookContexts.length > 0
          ? clampHookAdditionalContext(promptHookContexts.join('\n\n'))
          : undefined;

      const attachmentTokens = (options?.attachments ?? []).reduce(
        (sum, img) => sum + estimateImageTokens(img),
        0,
      );
      const extraPreparedTokens =
        attachmentTokens +
        (promptHookAdditionalContext ? estimateSkillTokens(promptHookAdditionalContext) : 0) +
        (prepared?.content
          ? typeof prepared.content === 'string'
            ? estimateSkillTokens(prepared.content)
            : prepared.content
                .filter(isTextBlock)
                .reduce((sum, b) => sum + estimateSkillTokens(b.text), 0)
          : 0);

      // 在途预算与真实请求共用同一装配器：目录按实际窗口预算生成，估算不再低估目录成本。
      const promptAssembler = this.createPromptAssembler(
        profile,
        this.context.project(this.history),
        32 + estimateSkillTokens(userInput) + extraPreparedTokens,
        toolSnapshot.list(),
        toolSnapshot,
      );
      this.skillRuntime?.begin(
        runId,
        () => this.history,
        () => {
          const current: ModelRequest = {
            ...(previousRequest ?? { systemPrompt: promptAssembler.assemble() }),
            messages: [...this.context.project(this.history), ...budgetToolMessages],
            tools:
              previousRequest?.tools ??
              filterToolsForModel(
                visibleTools(toolSnapshot.list(), this.mode, this.permissionRules),
                profile,
              ).map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              })),
          };
          return Math.max(
            0,
            inputBudget -
              (this.estimator ?? new UnicodeTokenEstimator()).estimate(current).total -
              (previousRequest ? 0 : estimateSkillTokens(userInput) + extraPreparedTokens + 32),
          );
        },
        () => previousRequest?.messages ?? this.context.project(this.history),
      );
      let preparedSkill: PreparedSkill | undefined;
      let effectiveInput = userInput;
      if (skillName !== undefined) {
        if (!this.skillRuntime || !skillName.trim() || !userInput.trim())
          throw skillFailure('SKILL_INVALID_INPUT', '显式技能需要有效名称和任务，且宿主需启用技能');
        await this.authorizeSkill(skillName, runId, options?.signal);
        const definition = await this.skillRegistry!.load(skillName, 'user', options?.signal);
        if (definition.context === 'fork') {
          // 用户/宿主入口命中 fork 技能：正文只进子会话，父会话仅收到简短回执说明。
          effectiveInput = await this.launchUserForkSkill(definition, userInput, runId);
        } else {
          this.reportSkillModifierFallbacks(skillName, definition, role);
          preparedSkill = await this.skillRuntime.prepare(skillName, 'user', options?.signal);
        }
      }

      // 最终提交前复核准备身份以拒绝通知/取消竞态
      if (prepared?.verifyIdentity) {
        const valid = await prepared.verifyIdentity();
        if (!valid) {
          throw new KapibalaError('Task preparation identity changed before commit', {
            code: 'MCP_PROMPT_CHANGED',
            retryPolicy: 'never',
          });
        }
      }

      // 1. 组装并校验 User 消息
      const attachments = options?.attachments ?? [];
      if (attachments.length > MAX_IMAGES_PER_MESSAGE) {
        throw new KapibalaError(
          `At most ${MAX_IMAGES_PER_MESSAGE} image attachments are allowed per message`,
          { code: 'IMAGE_LIMIT_EXCEEDED', retryPolicy: 'never' },
        );
      }
      for (const att of attachments) {
        if (!isValidImageBlock(att)) {
          throw new KapibalaError('Invalid image attachment metadata', {
            code: 'IMAGE_INVALID',
            retryPolicy: 'never',
          });
        }
      }
      const userContent: ContentBlock[] = [];
      if (effectiveInput.length > 0 || attachments.length === 0) {
        userContent.push({ type: 'text', text: effectiveInput });
      }
      for (const att of attachments) {
        userContent.push(structuredClone(att));
      }
      if (preparedSkill)
        userContent.push({
          type: 'text',
          text: preparedSkill.text,
          skillSource: preparedSkill.source,
        });
      if (prepared?.content) {
        if (typeof prepared.content === 'string') {
          userContent.push({
            type: 'text',
            text: prepared.content,
            ...(prepared.promptSource ? { promptSource: prepared.promptSource } : {}),
          });
        } else {
          userContent.push(...prepared.content);
        }
      }
      if (promptHookAdditionalContext) {
        userContent.push({
          type: 'text',
          text: promptHookAdditionalContext,
        });
      }
      const userMessage: CanonicalMessage = {
        id: createMessageId(),
        interactionId: runId,
        state: 'completed',
        role: 'user',
        content: userContent,
        timestamp: Date.now(),
      };
      const suggestedSkills =
        this.skillRuntime?.suggest(
          userContent
            .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
            .map((block) => block.text)
            .join('\n'),
        ) ?? [];
      const skillSuggestion = suggestedSkills.length
        ? renderSkillSuggestionBlock(suggestedSkills)
        : undefined;

      // 预算预检：首先确保当前任务本身（系统提示词 + 该单条任务消息）未超出模型输入预算上限；
      // 若单条任务本身即超限，任何上下文压缩都无法容纳，立即零追加拒绝以防截断破坏语义。
      const taskBudgetCheck = (this.estimator ?? new UnicodeTokenEstimator()).estimate({
        systemPrompt: promptAssembler.assemble(),
        messages: [userMessage],
      }).total;
      if (taskBudgetCheck > inputBudget) {
        throw new ContextOverflowError(400, {
          message: 'Prepared task content exceeds context input budget',
          stage: 'request',
        });
      }

      this.totalTurns++;
      if (this.store && supportsSessionState(this.store)) {
        const currentProject = resolveSessionProject(this.cwd);
        await this.store.appendRecord('run_started', {
          interactionId: runId,
          runId,
          runtimeSessionId: this.sessionId,
          gitBranch: currentProject.gitWorktree ? currentProject.gitBranch : this.gitBranch,
          modelId: profile.id,
          modelRole: role,
        });
      }
      runStarted = true;

      if (this.store) {
        await this.store.append(userMessage);
      }
      this.history.push(userMessage);
      if (prepared?.promptSource) {
        const persistence = this.store ? 'disk' : 'memory';
        yield {
          type: 'mcp_prompt_loaded',
          server: prepared.promptSource.server,
          name: prepared.promptSource.name,
          persistence,
          promptSource: prepared.promptSource,
          runId,
        };
        try {
          await this.eventLogger.recordAudit({
            level: 'info',
            domain: 'host.mcp',
            event: 'mcp.prompt_loaded',
            sessionId: this.sessionId,
            runId,
            fields: {
              server: prepared.promptSource.server,
              promptName: prepared.promptSource.name,
              contentDigest: prepared.promptSource.contentDigest,
              persistence,
            },
          });
        } catch (auditErr: unknown) {
          // 审计写入异常不破坏已落盘的会话
          const msg = `MCP prompt audit recording failed: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`;
          this.logger?.(msg);
          this.onDiagnostic?.(msg);
        }
      }
      if (preparedSkill && this.skillRuntime) {
        this.skillRuntime.acceptUser(preparedSkill);
        for (const event of await this.commitSkills(runId)) yield event;
        this.skillRuntime.syncTools();
      }

      // 2. 组装分层 System Prompt（Fork 会话直接复用父轮字节串，不重新拼装）
      const assembledSystemPrompt = this.fixedPrompt?.systemPrompt ?? promptAssembler.assemble();
      this.lastRenderedSystemPrompt = assembledSystemPrompt;
      let environmentAnchorId = userMessage.id;

      // 3. 构建执行器与 Loop
      const inFlightNestedDirs = new Set<string>();
      const inFlightNestedBytes = { value: 0 };
      const executor = new ToolExecutor({
        hardDenial: (tool) => this.skillRuntime?.denial(tool),
        // 当前 assistant 尚未进入已闭合历史；直接从最终发送的请求和在途批次构造快照。
        forkSnapshot: () => {
          if (!previousRequest || !forkAssistant) return undefined;
          return {
            systemPrompt: previousRequest.systemPrompt ?? '',
            tools: structuredClone(previousRequest.tools ?? []),
            messages: forkHistory(previousRequest.messages, forkAssistant),
            modelId: profile.id,
            modelRole: role,
          };
        },
        onToolResult: async (tool, input, result) => {
          this.skillRuntime?.acceptResult(tool, result);
          await this.appendNestedInstructionsForToolResult(
            tool,
            input,
            result,
            runId,
            inFlightNestedDirs,
            inFlightNestedBytes,
          );
        },
        tools: toolSnapshot,
        hooks: this.hooks,
        workspaceRoot: this.workspaceRoot,
        executionCwd: this.executionCwd,
        sandbox: this.sandbox,
        leaseCoordinator: this.leaseCoordinator,
        rootDir: this.rootDir,
        signal: options?.signal,
        logger: this.logger,
        eventLogger: this.eventLogger,
        sessionId: this.sessionId,
        ...(this.managedResultsDir ? { managedResultsDir: this.managedResultsDir } : {}),
        runId,
        branchId: this.activeBranchId(),
        rootTaskId: this.rootTaskId ?? `root-${this.sessionId}`,
        depth: this.depth,
        agentId: this.agentId,
        mode: () => this.mode,
        permissionRules: this.permissionRules,
        resolvePermissionRuleEntries: this.resolvePermissionRuleEntries,
        onPersistApprovalRule: this.onPersistApprovalRule,
        approvalChannel: this.approvalChannel,
        questionHandler: this.questionHandler,
        supportsVision: profile.supportsVision === true,
        ...(this.stageImageBlob ? { stageImageBlob: this.stageImageBlob } : {}),
        ...(this.onFilesMutated ? { onFilesMutated: this.onFilesMutated } : {}),
        approvalCache: this.approvalCache,
        processRegistry: this.processRegistry,
      });

      const loop = new AgentLoop({
        onFeedbackMessage: async (message) => {
          if (this.store) {
            await this.store.append(message);
          }
          persistedHistoryLength = this.history.length;
        },
        onToolBatchUpdate: (messages) => {
          forkAssistant = messages[0];
          if (!this.skillRuntime) return;
          // 技能正文已有预留，预算只计入普通结果、加载失败和 already_present 引用。
          budgetToolMessages = messages
            .map((message) => ({
              ...message,
              content: message.content.filter(
                (block) => block.type !== 'tool_result' || block.skillSource === undefined,
              ),
            }))
            .filter((message) => message.content.length > 0);
        },
        interactionId: runId,
        modelId: profile.id,
        modelRole: role,
        modelProfile: profile,
        ...(this.resolveImageBlob ? { resolveImageBlob: this.resolveImageBlob } : {}),
        pricing: profile.pricing,
        projectHistory: (history) => this.context.project(history),
        estimateRequest: (candidate) => this.context.estimateRequest(candidate, profile),
        projectionGeneration: () => this.context.getProjectionGeneration(),
        prepareRequest: (request, history, reason) => {
          // 上一步工具批次均已落盘进入 history，清空本批在途嵌套指令暂存集合。
          inFlightNestedDirs.clear();
          inFlightNestedBytes.value = 0;
          // 首次请求固定 user 投影身份；失败历史可能合并连续 user 并保留旧 ID，
          // 此时以最后一条 user 为锚点。续答复用该身份，不随新增工具消息移到链尾。
          const dynamicId = `environment-${runId}`;
          const messages = request.messages.filter((message) => message.id !== dynamicId);
          let anchor = messages.findIndex(
            (message) =>
              message.id === environmentAnchorId ||
              (message.interactionId === runId && message.role === 'user'),
          );
          if (anchor < 0 && !previousRequest) {
            anchor = messages.map((message) => message.role).lastIndexOf('user');
            if (anchor >= 0) environmentAnchorId = messages[anchor].id;
          }
          messages.splice(anchor < 0 ? messages.length : anchor + 1, 0, {
            id: dynamicId,
            role: 'user',
            content: [
              {
                type: 'text',
                text: `[Current environment data: ${new Date(runStartTime).toISOString()}]`,
              },
            ],
            timestamp: runStartTime,
          });
          const nativeBinding = provider.binding;
          const projected = nativeBinding
            ? projectProtocolHistory(messages, nativeBinding, { runId, modelId: profile.id })
            : structuredClone(messages);
          const sourceView = nativeBinding
            ? projectProtocolHistory(this.context.project(history), nativeBinding, {
                runId,
                modelId: profile.id,
              })
            : this.context.project(history);
          verifyPrivateBlockIntegrity(projected, sourceView);
          const candidate: ModelRequest = {
            ...request,
            messages: projected,
            context: { runId, modelId: profile.id },
            signal: options?.signal,
          };
          this.lastRequestTools = structuredClone(candidate.tools ?? []);
          if (skillSuggestion)
            candidate.messages = appendSkillSuggestion(candidate.messages, skillSuggestion);
          const frozen = assertSignedContinuationStable({
            candidate,
            previousRequest,
            history,
            runId,
            nativeBinding,
            projectHistory: (projectedHistory) => this.context.project(projectedHistory),
          });
          const context = this.context;
          const skills = this.skillRuntime;
          const preparation = context.prepare(history, candidate, profile, runId, reason, !frozen);
          return (async function* () {
            const prepared = yield* preparation;
            skills?.assertProjection(prepared.messages);
            previousRequest = structuredClone({
              ...prepared,
              signal: undefined,
              resolveImageBlob: undefined,
            });
            // 每个请求独立统计；不能将前一步实测 usage 冒充失败请求的当前上下文。
            lastPromptTokens = undefined;
            lastEstimatedPromptTokens = context.getSnapshot()?.estimate.total;
            return prepared;
          })();
        },
        onUsage: async (request, usage, attemptId) => {
          lastPromptTokens = usage.promptTokens;
          if (this.accountedAttempts.has(attemptId)) return;
          const stepCost = calculateUsageCost(usage, profile.pricing);
          if (this.store && supportsSessionState(this.store))
            await this.store.appendRecord('usage', {
              attemptId,
              role: 'primary',
              modelId: profile.id,
              modelRole: role,
              usage: { ...usage },
              ...(stepCost.available
                ? { costMicros: stepCost.costMicros, currency: stepCost.currency }
                : {}),
            });
          this.accountUsage(attemptId, usage, profile.pricing);
          this.context.observe(request, usage, profile);
        },
        provider: provider,
        executor,
        tools: toolSnapshot,
        hooks: this.hooks,
        systemPrompt: assembledSystemPrompt,
        ...(this.fixedPrompt ? { toolDefinitions: this.fixedPrompt.tools } : {}),
        maxSteps: this.maxSteps,
        signal: options?.signal,
        eventLogger: this.eventLogger,
        sessionId: this.sessionId,
        ...(this.managedResultsDir ? { managedResultsDir: this.managedResultsDir } : {}),
        runId,
        getMode: () => this.mode,
        permissionRules: this.permissionRules,
        retry:
          this.retryOptions || options?.retry
            ? { ...this.retryOptions, ...options?.retry }
            : undefined,
      });

      // 4. 执行循环并落盘。含 tool_use 的完成事件先缓冲，直到 tool_result 已进入历史并落盘，
      // 外部消费者因此无法在历史半闭合时终止迭代。
      let pendingAssistant: Extract<SessionEvent, { type: 'message_stop' }> | undefined;
      let pendingEvents: SessionEvent[] = [];
      let pendingClosedInMemory = false;
      let pendingAssistantPersisted = false;
      let pendingPersistenceStarted = false;
      let pendingToolMessages: CanonicalMessage[] = [];
      let persistedHistoryLength = this.history.length;
      let loopCompleted = false;
      let loopFailed = false;
      // 消费者在挂起点注入异常（generator.throw）时置位：Loop 会在迭代器收口里闭合内存
      // 历史，但该异常与内部落盘失败在 catch 里无法区分，必须单独标记才能安全补齐落盘。
      let consumerInterrupted = false;

      try {
        for await (const event of loop.run(this.history)) {
          await this.logContextEvent(event, runId);
          if (event.type === 'step_log') {
            this.logger?.(`[Turn ${event.log.turn} | ${event.log.stage}] ${event.log.message}`);
            await this.eventLogger.record({
              level: 'debug',
              domain: 'core.session',
              event: 'diagnostic.step',
              sessionId: this.sessionId,
              runId,
              fields: {
                phase: event.log.stage,
                durationMs: event.log.durationMs ?? 0,
                attempt: event.log.turn,
              },
            });
          }
          if (event.type === 'turn_finish') {
            this.lastMetrics = event.metrics;
            aggregate.modelDurationMs += event.metrics.modelDurationMs;
            aggregate.thinkingDurationMs += event.metrics.thinkingDurationMs ?? 0;
            aggregate.generationDurationMs += event.metrics.generationDurationMs ?? 0;
            aggregate.toolDurationMs += event.metrics.toolDurationMs;
            aggregate.promptTokens += event.metrics.promptTokens;
            aggregate.completionTokens += event.metrics.completionTokens;
            aggregate.totalTokens += event.metrics.totalTokens;
            if (event.metrics.cachedPromptTokens !== undefined) {
              aggregate.cachedPromptTokens =
                (aggregate.cachedPromptTokens ?? 0) + event.metrics.cachedPromptTokens;
            }
            if (event.metrics.cacheCreationTokens !== undefined) {
              aggregate.cacheCreationTokens =
                (aggregate.cacheCreationTokens ?? 0) + event.metrics.cacheCreationTokens;
            }
            if (event.metrics.reasoningTokens !== undefined) {
              aggregate.reasoningTokens =
                (aggregate.reasoningTokens ?? 0) + event.metrics.reasoningTokens;
            }
            if (event.metrics.costMicros !== undefined && event.metrics.currency) {
              runCostMicros[event.metrics.currency] =
                (runCostMicros[event.metrics.currency] ?? 0) + event.metrics.costMicros;
              runCostAvailable = true;
            } else if (
              event.metrics.totalTokens > 0 ||
              event.metrics.promptTokens > 0 ||
              event.metrics.completionTokens > 0
            ) {
              runUnpricedSeen = true;
            }
            aggregate.turns++;
            aggregate.toolCalls += event.metrics.toolCallsCount;
            aggregate.ttftMs ??= event.metrics.ttftMs;
          }
          if (event.type === 'error') {
            runStatus = 'failed';
            modelFailure =
              event.modelError ??
              (event.error instanceof ModelError
                ? describeModelError(event.error, {
                    operation: 'primary',
                    modelId: profile.id,
                    modelRole: role,
                    provider: provider.name,
                  })
                : undefined);
          }

          if (
            event.type === 'message_stop' &&
            event.message.content.some((block) => block.type === 'tool_use')
          ) {
            pendingAssistant = event;
            pendingEvents = [event];
            pendingToolMessages = this.findClosedToolMessages(event);
            pendingClosedInMemory = pendingToolMessages.length > 0;
            pendingAssistantPersisted = false;
            pendingPersistenceStarted = false;
            continue;
          }

          if (pendingAssistant) {
            pendingEvents.push(event);
            if (event.type !== 'tool_messages') continue;

            pendingClosedInMemory = true;
            pendingToolMessages = event.messages;
            pendingPersistenceStarted = true;
            await this.persistAssistant(pendingAssistant);
            pendingAssistantPersisted = true;
            await this.persistToolMessages(event.messages);
            persistedHistoryLength = this.history.length;
            await executor.commit();
            const skillEvents = await this.commitSkills(runId);

            const releasable = pendingEvents;
            pendingAssistant = undefined;
            pendingEvents = [];
            for (const buffered of releasable) yield buffered;
            for (const skillEvent of skillEvents) yield skillEvent;
            continue;
          }

          if (event.type === 'message_stop') {
            await this.persistAssistant(event);
          } else if (event.type === 'tool_messages') {
            await this.persistToolMessages(event.messages);
            await executor.commit();
          }
          if (event.type === 'message_stop' || event.type === 'tool_messages') {
            persistedHistoryLength = this.history.length;
          }
          try {
            yield event;
          } catch (error: unknown) {
            // 只有命中 yield 挂起点的异常才是消费者注入（.throw）；内部错误都发生在
            // await 落盘路径上，落盘层可能已失败，不能据此重试写入。
            consumerInterrupted = true;
            throw error;
          }
        }
        loopCompleted = true;
      } catch (error: unknown) {
        loopFailed = true;
        await executor.rollback();
        if (pendingAssistant && !pendingPersistenceStarted) {
          const interruptedMessages = pendingClosedInMemory
            ? pendingToolMessages
            : this.closeInterruptedToolCalls(pendingAssistant, error);
          if (!pendingAssistantPersisted) {
            await this.persistAssistant(pendingAssistant);
          }
          await this.persistToolMessages(interruptedMessages);

          for (const buffered of pendingEvents) yield buffered;
          yield { type: 'tool_messages', messages: interruptedMessages };
        }
        throw error;
      } finally {
        // 早退时 Loop 的 finally 已等待工具并闭合历史，但不会再发出落盘事件。
        // 仅追加正常落盘游标之后的消息，避免重复已完成的事务或重试失败的写入。
        // 消费者 .throw() 注入的异常同样会经 Loop 收口闭合内存历史：此时落盘层是
        // 健康的（异常来自消费者而非写入），补齐 append 让磁盘与内存历史保持一致；
        // 内部落盘失败路径（loopFailed 且非消费者注入）维持跳过，不重试已失败的写入。
        if (!loopCompleted && (!loopFailed || consumerInterrupted)) {
          await executor.rollback();
          if (this.store) {
            for (const message of this.history.slice(persistedHistoryLength)) {
              await this.store.append(message);
            }
          }
        }
      }
      const metrics = finalizeRun(runStatus);
      this.lastRunMetrics = metrics;
      runFinalized = true;
      await this.eventLogger.record({
        level: 'info',
        domain: 'core.session',
        event: 'run.finished',
        sessionId: this.sessionId,
        runId,
        fields: { status: metrics.status, durationMs: metrics.totalDurationMs },
      });
      yield { type: 'run_finish', metrics };
    } catch (error: unknown) {
      if (error instanceof ModelError)
        modelFailure = describeModelError(error, {
          operation: 'primary',
          modelId: profile.id,
          modelRole: role,
          provider: provider.name,
        });
      const status: RunMetrics['status'] =
        error instanceof AbortError || options?.signal?.aborted ? 'aborted' : 'failed';
      const metrics = finalizeRun(status);
      this.lastRunMetrics = metrics;
      runFinalized = true;
      await this.eventLogger.record({
        level: 'error',
        domain: 'core.session',
        event: 'run.finished',
        sessionId: this.sessionId,
        runId,
        fields: { status: metrics.status, durationMs: metrics.totalDurationMs },
      });
      yield { type: 'run_finish', metrics };
      throw error;
    } finally {
      try {
        if (!runFinalized) this.lastRunMetrics = finalizeRun('aborted');
      } finally {
        try {
          if (runStarted) {
            const metricStatus = this.lastRunMetrics?.status;
            const terminalStatus =
              !runFinalized || metricStatus === 'aborted'
                ? 'interrupted'
                : metricStatus === 'failed'
                  ? 'failed'
                  : 'completed';
            if (this.store && supportsSessionState(this.store))
              await this.store.appendRecord('run_finished', {
                interactionId: runId,
                runId,
                status: terminalStatus,
                usageKnown: this.usageKnown,
                // 逐消息消耗随轮次记录：重开会话据此恢复每条回答的 token，无需重放 usage 记录配对。
                ...(this.activeRunUsages.size
                  ? {
                      assistantUsages: [...this.activeRunUsages].map(([messageId, usage]) => ({
                        messageId,
                        usage: { ...usage },
                      })),
                    }
                  : {}),
              });
            this.context.finishInteraction({ interactionId: runId, status: terminalStatus });
          }
        } finally {
          this.skillRuntime?.clear();
          this.skillRuntime?.syncTools();
          this.activeRun = false;
        }
      }
    }
  }

  /** 幂等销毁：卸载插件并无条件清理后台子进程后发出 session:end；运行中拒绝，teardown 或进程清理失败聚合抛出且不完成销毁。 */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    if (this.activeRun) throw new SessionBusyError('destroy session');
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupStarted = true;
    this.cleanupPromise = (async () => {
      const failures: unknown[] = [];
      for (const plugin of [...this.plugins]) {
        try {
          await plugin.teardown?.();
          this.plugins.splice(this.plugins.indexOf(plugin), 1);
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await this.processRegistry.destroyAll();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length) throw new AggregateError(failures, 'Plugin teardown failed');
      if (!this.sessionEndFinished) {
        await this.hooks.emit('session:end', { logger: this.logger });
        this.sessionEndFinished = true;
      }
      this.destroyed = true;
    })();
    try {
      await this.cleanupPromise;
    } finally {
      this.cleanupPromise = undefined;
    }
  }

  private assertIdle(operation: string): void {
    if (this.destroyed) throw new Error('Session already destroyed');
    if (this.cleanupStarted) throw new Error('Session cleanup has started');
    if (this.activeRun) throw new SessionBusyError(operation);
  }

  /** 实际请求、静态统计和手动压缩共用目录空间推导；先计正文、工具和非目录提示，再预算整段目录。 */
  private createPromptAssembler(
    profile: ModelProfile,
    messages: readonly CanonicalMessage[],
    extraTokens = 0,
    toolList?: Tool[],
    toolRegistry?: ToolRegistry | ToolRegistrySnapshot,
  ): PromptAssembler {
    const registry = toolRegistry ?? this.tools;
    const tools = filterToolsForModel(
      visibleTools(toolList ?? registry.list(), this.mode, this.permissionRules),
      profile,
    );
    const options = {
      skills: this.skillRegistry,
      tools: registry,
      rootDir: this.rootDir,
      customInstructions: this.customSystemPrompt,
      ...(this.projectMemory ? { projectMemory: this.projectMemory } : {}),
      instructionSources: this.instructionSnapshot?.sources,
      visibleTools: tools,
    };
    const budget = createContextBudget(profile.contextWindow, profile.maxOutputTokens);
    const base = new PromptAssembler(options).assemble();
    const used = (this.estimator ?? new UnicodeTokenEstimator()).estimate({
      systemPrompt: base,
      messages: [...messages],
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    }).total;
    return new PromptAssembler({
      ...options,
      skillLoader: this.skillRuntime?.loaderTool,
      contextWindow: budget.contextWindow,
      skillBudgetTokens: Math.max(0, budget.inputBudget - used - extraTokens - 4),
    });
  }

  /** 完整消息提交后完成技能审计；审计失败保留真实历史，停止本轮且不发布成功事件。 */
  private async commitSkills(runId: string): Promise<SessionEvent[]> {
    return commitSkillEvents({
      skillRuntime: this.skillRuntime,
      eventLogger: this.eventLogger,
      sessionId: this.sessionId,
      runId,
      persistence: this.store ? 'disk' : 'memory',
    });
  }

  /** 显式加载仍按同一读取策略、精确缓存与宿主审批裁决；拒绝/取消/审计失败时不追加用户任务。 */
  private authorizeSkill(name: string, runId: string, signal?: AbortSignal): Promise<void> {
    return authorizeExplicitSkill({
      name,
      runId,
      signal,
      rootDir: this.rootDir,
      mode: this.mode,
      permissionRules: this.permissionRules,
      approvalChannel: this.approvalChannel,
      approvalCache: this.approvalCache,
      eventLogger: this.eventLogger,
      sessionId: this.sessionId,
    });
  }

  /**
   * 计算最近一次内部模型请求的上下文占用；无 usage 时显式标注预算估算。
   * run 累计 promptTokens 会重复计算每一步都重发的历史，不能用于窗口占用率。
   */
  private createContextUsage(usedTokens?: number, estimatedUsage = false): ContextUsage {
    return computeContextUsage(
      this.lastPrimaryProfile ?? this.getActiveProfile(),
      usedTokens,
      estimatedUsage,
    );
  }

  private async persistAssistant(
    event: Extract<SessionEvent, { type: 'message_stop' }>,
  ): Promise<void> {
    await persistAssistantMessage(event, this.store, () => {
      this.usageKnown = false;
    });
    // 只有模型真实回报 usage 时才建立展示映射；缺 usage 的消息不补零也不估算。
    if (event.usage && event.message.id) {
      this.messageUsages.set(event.message.id, { ...event.usage });
      this.activeRunUsages.set(event.message.id, { ...event.usage });
    }
  }

  /** 创建上下文协调器并注入当前路由；摘要不经过主任务 Loop，插件结果不默认为可剪裁。 */
  private createContextManager(): ContextManager {
    return new ContextManager({
      conversationId: this.persistentId,
      store: this.store,
      estimator: this.estimator,
      onDiagnostic: this.onDiagnostic,
      router: this.router,
      projectRoot: this.projectRoot,
      builtInToolNames: () =>
        new Set(
          this.tools
            .list()
            .filter((t) => t.metadata?.source === 'builtin')
            .map((t) => t.name),
        ),
      onSummaryUsage: async (attemptId, usage) => this.accountSummaryUsage(attemptId, usage),
      backgroundWork: () =>
        this.processRegistry
          .list()
          .filter((handle) => handle.status === 'running')
          .map((handle) => ({
            kind: 'process' as const,
            id: handle.handleId,
            label: 'running background process',
          })),
    });
  }

  /** 摘要实际消耗按 attempt 身份独立累加；缺失消耗保留未知，不计入主任务指标。 */
  private accountSummaryUsage(attemptId: string, usage?: Usage): void {
    const outcome = recordSummaryUsage(attemptId, usage, this.summaryAttempts, this.summaryUsage);
    if (outcome === 'unknown') this.summaryUsageKnown = false;
  }

  /**
   * 空闲时手动摘要旧完整前缀，不创建用户任务、不执行工具，不突破当前与最近成功交互。
   * 迭代结束或取消后等候摘要与提交收口，再释放执行状态；已提交检查点保持有效。
   */
  compact(options?: { signal?: AbortSignal }): AsyncGenerator<SessionEvent> {
    return cancellableGenerator((signal) => this.compactOperation({ signal }), options?.signal);
  }

  /** 手动压缩按主任务协议投影旧历史，不复用旧 run 私有状态；原始历史与落盘内容保持不变。 */
  private async *compactOperation(options?: {
    signal?: AbortSignal;
  }): AsyncGenerator<SessionEvent> {
    this.assertIdle('compact context');
    this.activeRun = true;
    try {
      if (!this.initialized) await this.init();
      const profile = this.lastPrimaryProfile ?? this.getActiveProfile();
      const messages = projectProtocolHistory(this.context.project(this.history), {
        protocol: profile.provider,
        modelName: profile.modelName,
        baseURL: profile.baseURL,
        workspaceId: profile.anthropicWorkspaceId,
      });
      const assembler = this.createPromptAssembler(profile, messages);
      for await (const event of this.context.prepare(
        this.history,
        {
          systemPrompt: assembler.assemble(),
          messages,
          signal: options?.signal,
          tools: filterToolsForModel(
            visibleTools(this.tools.list(), this.mode, this.permissionRules),
            profile,
          ).map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
        profile,
        undefined,
        'manual',
      )) {
        await this.logContextEvent(event);
        yield event;
      }
    } finally {
      this.activeRun = false;
    }
  }

  /** 压缩与预算超限事件写入操作日志并携带 runId；其他事件不落日志。 */
  private async logContextEvent(event: SessionEvent, runId?: string): Promise<void> {
    if (
      event.type !== 'compaction_start' &&
      event.type !== 'compaction_finish' &&
      event.type !== 'compaction_failed' &&
      event.type !== 'context_budget_exceeded'
    )
      return;
    await this.eventLogger.record({
      level: event.type === 'compaction_failed' ? 'warn' : 'info',
      domain: 'core.context',
      event: event.type.replaceAll('_', '.'),
      sessionId: this.sessionId,
      runId,
      fields: {
        count: event.type === 'compaction_finish' ? event.prunedResults : undefined,
        status: event.type === 'compaction_finish' ? 'committed' : event.type,
        ...(event.type === 'compaction_failed'
          ? {
              errorCode: event.errorCode,
              providerCode: event.modelError?.providerCode,
              providerType: event.modelError?.providerType,
              transportCode: event.modelError?.transportCode,
              retryPolicy: event.modelError?.retryPolicy,
              phase: event.modelError?.stage,
              httpStatus: event.modelError?.status,
              category: event.modelError?.category,
            }
          : {}),
      },
    });
  }

  /**
   * 检查持久存储是否由外部收件箱（`WatchInbox` / `SessionInbox`）追加了新背景消息；
   * 仅当磁盘历史以前缀方式严格扩展当前内存历史时增量合入，不破坏无状态模拟 Store。
   */
  private async pullExternalAppends(): Promise<boolean> {
    if (!this.store) return false;
    const stored = identifyHistory(await this.store.load(), 'legacy-sdk');
    if (stored.length <= this.history.length) return false;
    for (let i = 0; i < this.history.length; i++) {
      if (stored[i]?.id !== this.history[i]?.id) return false;
    }
    this.history = stored;
    await this.context.restore(this.history);
    return true;
  }

  /**
   * 将持久化记录收敛到当前活动分支因果链（防御自定义 Store 返回多分支记录，并剔除已废弃分支的 `usage` 控制记录）。
   */
  private filterActiveBranchRecords(
    records: readonly SessionRecord[],
    activeLeafId: string | null,
  ): SessionRecord[] {
    let branchScoped: readonly SessionRecord[] = records;
    if (activeLeafId) {
      const recordMap = new Map<string, SessionRecord>();
      for (const r of records) {
        recordMap.set(r.recordId, r);
      }
      if (recordMap.has(activeLeafId)) {
        const chainIds = new Set<string>();
        let currId: string | null = activeLeafId;
        while (currId) {
          chainIds.add(currId);
          const rec = recordMap.get(currId);
          if (!rec) break;
          currId = rec.parentId;
        }
        branchScoped = records.filter(
          (r) =>
            r.type !== 'header' && (chainIds.has(r.recordId) || isGlobalControlRecordType(r.type)),
        );
      }
    }

    const activeRunIds = new Set(
      branchScoped
        .filter((record) => record.type === 'run_started')
        .map((record) => String(record.payload.runId ?? record.payload.interactionId ?? ''))
        .filter(Boolean),
    );
    const hasRunLineage =
      activeRunIds.size > 0 ||
      branchScoped.some((r) => r.type === 'branch_created') ||
      !branchScoped.some((r) => r.type === 'legacy_import');

    return branchScoped.filter((record) => {
      if (record.type !== 'usage' || record.payload.role !== 'primary') return true;
      const attemptId = String(record.payload.attemptId ?? '');
      if (!hasRunLineage || !attemptId.includes(':')) return true;
      const runPrefix = attemptId.split(':')[0] ?? '';
      return activeRunIds.has(runPrefix);
    });
  }

  /**
   * 按当前活动分支的会话记录重建主任务消耗与逐消息消耗。
   *
   * 约束：
   * - `usage` 是全局控制记录、在所有分支可见，而 `records` 中的 `run_started`/`run_finished`
   *   已由 `SessionStore.loadState()` 收敛到当前活动分支因果链；因此形如 `run:step:attempt` 的
   *   请求消耗只计入首段 `runId` 落在当前活动分支 `run_started` 集合内的记录，彻底避免多次回退
   *   或重开会话时复活已废弃分支的 token；
   * - 摘要消耗属于跨轮上下文成本，不随轮次回退，由调用方单独处理。
   */
  private restoreUsageFromRecords(records: readonly SessionRecord[]): void {
    const runIdOf = (record: SessionRecord): string =>
      String(record.payload.runId ?? record.payload.interactionId ?? '');
    const activeRunIds = new Set(
      records
        .filter((record) => record.type === 'run_started')
        .map(runIdOf)
        .filter(Boolean),
    );
    const hasRunLineage =
      activeRunIds.size > 0 ||
      records.some((r) => r.type === 'branch_created') ||
      !records.some((r) => r.type === 'legacy_import');
    const isUsageOnActiveBranch = (attemptId: string): boolean => {
      if (!hasRunLineage || !attemptId.includes(':')) return true;
      const runPrefix = attemptId.split(':')[0] ?? '';
      return activeRunIds.has(runPrefix);
    };

    this.usageStats = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    this.costMicrosByCurrency = {};
    this.costAvailable = false;
    this.unpricedUsageSeen = false;
    this.accountedAttempts.clear();
    this.messageUsages.clear();
    this.usageKnown = true;
    const defaultProfile = this.router.getProfile('default');
    for (const record of records) {
      if (record.type !== 'usage' || record.payload.role !== 'primary') continue;
      if (record.payload.importedFromFork) continue;
      const attemptId = String(record.payload.attemptId);
      if (!isUsageOnActiveBranch(attemptId)) continue;
      const modelId = typeof record.payload.modelId === 'string' ? record.payload.modelId : '';
      const persistedMicros = record.payload.costMicros;
      const persistedCurrency = record.payload.currency;
      const fallbackPricing =
        (modelId ? this.resolveModelPricing?.(modelId) : undefined) ??
        (modelId === defaultProfile.id ? defaultProfile.pricing : undefined);
      this.accountUsage(
        attemptId,
        record.payload.usage as unknown as Usage,
        fallbackPricing,
        typeof persistedMicros === 'number' &&
          Number.isFinite(persistedMicros) &&
          persistedMicros >= 0 &&
          (persistedCurrency === 'CNY' || persistedCurrency === 'USD')
          ? { costMicros: persistedMicros, currency: persistedCurrency }
          : undefined,
      );
    }
    for (const record of records) {
      if (record.type !== 'run_finished') continue;
      const entries = record.payload.assistantUsages;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const { messageId, usage } = entry as { messageId?: unknown; usage?: unknown };
        if (typeof messageId !== 'string' || !messageId || !isPersistedUsage(usage)) continue;
        this.messageUsages.set(messageId, { ...usage });
      }
    }
    this.usageKnown =
      !this.history.some((message) => message.role === 'assistant') ||
      (records.some(
        (r) =>
          r.type === 'usage' &&
          r.payload.role === 'primary' &&
          !r.payload.importedFromFork &&
          isUsageOnActiveBranch(String(r.payload.attemptId)),
      ) &&
        !records.some((r) => r.type === 'run_finished' && r.payload.usageKnown === false));
  }

  /** 以模型 attempt 身份幂等累加真实消耗与分币种成本；非法或缺失 usage 保持未知。 */
  private accountUsage(
    attemptId: string,
    usage: Usage,
    pricing?: ModelPricing,
    persistedCost?: { costMicros: number; currency: PricingCurrency },
  ): void {
    const outcome = recordUsage(attemptId, usage, this.accountedAttempts, this.usageStats);
    if (outcome === 'unknown') {
      this.usageKnown = false;
      return;
    }
    if (outcome !== 'recorded') return;
    if (persistedCost) {
      this.costMicrosByCurrency[persistedCost.currency] =
        (this.costMicrosByCurrency[persistedCost.currency] ?? 0) + persistedCost.costMicros;
      this.costAvailable = true;
      return;
    }
    const computed = calculateUsageCost(usage, pricing);
    if (computed.available) {
      this.costMicrosByCurrency[computed.currency] =
        (this.costMicrosByCurrency[computed.currency] ?? 0) + computed.costMicros;
      this.costAvailable = true;
    } else {
      this.unpricedUsageSeen = true;
    }
  }

  private async persistToolMessages(messages: CanonicalMessage[]): Promise<void> {
    await persistToolMessages(messages, this.store);
  }

  /** 中止时为缓冲 assistant 的每个 tool_use 生成 OUTCOME_UNKNOWN 结果并入历史，保持事务闭合。 */
  private closeInterruptedToolCalls(
    assistantEvent: Extract<SessionEvent, { type: 'message_stop' }>,
    error: unknown,
  ): CanonicalMessage[] {
    const message = buildInterruptedToolMessage(assistantEvent);
    this.history.push(message);
    return [message];
  }

  /** 收集历史中紧跟该 assistant 的连续 tool 消息；仅当覆盖全部 tool_use 时视为已闭合。 */
  private findClosedToolMessages(
    assistantEvent: Extract<SessionEvent, { type: 'message_stop' }>,
  ): CanonicalMessage[] {
    return findClosedToolMessages(this.history, assistantEvent);
  }
}
