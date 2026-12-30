import type { InstructionSource } from '../../capabilities/instructions/index.js';
import type { ApprovalChannel, ApprovalRequest } from '../../capabilities/security/approval.js';
import type { WorkspaceLeaseCoordinator } from '../../capabilities/security/lease.js';
import type { PermissionRule, SessionMode } from '../../capabilities/security/permissions.js';
import type {
  PermissionRuleEntry,
  ScopedPermissionRuleEntry,
} from '../../capabilities/security/rules.js';
import type { PathSandbox } from '../../capabilities/security/sandbox.js';
import type { SkillForkLauncher } from '../../capabilities/skills/loader.js';
import type { SkillOptions } from '../../capabilities/skills/types.js';
import type {
  ForkContextSnapshot,
  PostEditDiagnosticsHook,
} from '../../capabilities/tools/index.js';
import type { ToolRegistrySnapshot } from '../../capabilities/tools/registry.js';
import type { EventLogger } from '../../extensibility/logging/index.js';
import type {
  ModelPricing,
  ModelProfile,
  ModelProvider,
  PricingCurrency,
} from '../../models/index.js';
import type {
  CanonicalMessage,
  ContentBlock,
  ContextUsage,
  ImageBlobResolver,
  ImageBlobStager,
  ModelRetryOptions,
  PromptContentSource,
  QuestionHandler,
  RunMetrics,
  TurnMetrics,
  Usage,
} from '../../types/index.js';
import type { TokenEstimator } from '../budget.js';
import type { Checkpoint, ContextSnapshot } from '../manager.js';
import type { SessionRecord } from '../session-store.js';
import type { MessageStore } from '../store/index.js';

/**
 * 任务准备上下文；提供当前会话取消信号、runId 与不可变工具快照。
 */
export interface PreparedTaskContext {
  signal?: AbortSignal;
  runId: string;
  tools: ToolRegistrySnapshot;
}

/**
 * 任务准备产物；包含要附加到 User 消息的内容块，以及提交前的身份复核回调。
 */
export interface PreparedTaskResult {
  /** 任务附加内容块或纯文本（如 Prompt 内容或技能正文）。 */
  content: ContentBlock[] | string;
  /** 可选来源元数据；仅在 content 为 string 时由宿主自动包装为带来源的 TextBlock。 */
  promptSource?: PromptContentSource;
  /** 最终提交前核对准备身份；若在此期间目录变化或连接重置，返回 false 拒绝提交并零发送闭合。 */
  verifyIdentity?: () => boolean | Promise<boolean>;
  /** 可选技能名称；存在时按显式技能流程处理。 */
  skillName?: string;
}

/** 会话的非根选项；扩展配置时与 SessionConfig 的显式根联合组合，不能隐式推导工作区。 */
export interface SessionOptions {
  /** 宿主显式技能配置；缺省不扫描home，项目根需独立信任。 */
  skills?: SkillOptions;
  /** 持久会话身份；有版本化 Store 时须与头部一致，日志实例身份保持独立。 */
  conversationId?: string;
  tokenEstimator?: TokenEstimator;
  /** 无 Git 工作树时随 run_started 记录的分支回退值。 */
  gitBranch?: string;
  /** 主任务默认模型绑定；恢复历史及未显式选择角色时使用。 */
  defaultProfile: ModelProfile;
  /** 与 defaultProfile 匹配的协议适配器。 */
  defaultProvider: ModelProvider;
  /** 消息级落盘通道；支持状态能力的 Store 额外启用持久压缩与交互终态。 */
  store?: MessageStore;
  /** 默认命令执行目录绝对路径，必须位于 workspaceRoot 内部；缺省为 workspaceRoot。 */
  executionCwd?: string;
  systemPrompt?: string;
  maxSteps?: number;
  logger?: (msg: string) => void;
  eventLogger?: EventLogger;
  loggingDirectory?: string;
  /** 初始权限模式，缺省 Approval；仅空闲时可切换。 */
  mode?: SessionMode;
  /** 非交互来源不能主动进入 Plan 或安装交互处理器。 */
  planOrigin?: import('../../capabilities/security/plan-mode.js').PlanModeOrigin;
  /** 后台只读任务固定使用内置文件检索，切换模式和动态注册工具均不能解除。 */
  nonInteractiveReadOnly?: boolean;
  permissionRules?: readonly PermissionRule[];
  /** 动态解析宿主级结构化权限规则（全局 + 已确认项目规则），支持修改后热重载。 */
  resolvePermissionRuleEntries?: () => readonly ScopedPermissionRuleEntry[];
  /** 用户在审批卡选择 `allow_project` / `allow_global` 时的持久化回调。 */
  onPersistApprovalRule?: (
    scope: 'project' | 'global',
    rule: PermissionRuleEntry,
    request: ApprovalRequest,
  ) => Promise<void> | void;
  approvalChannel?: ApprovalChannel;
  /** 结构化交互提问挂起入口；缺省时 `ask_question` 立即回退 `unavailable`，绝不挂死非交互调用。 */
  questionHandler?: QuestionHandler;
  /** 项目根路径；缺省为 workspaceRoot。 */
  projectRoot?: string;
  /** 兼容别名：执行目录。 */
  cwd?: string;
  userInstructionsPath?: string;
  /** 用户全局指令回退候选列表（取首个存在文件）；优先于 `userInstructionsPath`，宿主传入显式 `homeDirectory` 时使用。 */
  userInstructionsPaths?: readonly string[];
  /** 项目持久记忆块（宿主已完成 200 行 / 25 KB 双上限截断）；首轮注入系统提示，变更需重建会话。 */
  projectMemory?: string;
  /** 未提供时使用默认日志 sink 的审计目录；init 时恢复不完整审计。 */
  auditRecoveryDirectory?: string;
  /** 接收普通运行日志失败的脱敏诊断；诊断失败也不得中断问答或替代审计。 */
  onDiagnostic?: (message: string) => void;
  /** 会话持有的沙箱实例；缺省基于 workspaceRoot 自动创建独占实例。 */
  sandbox?: PathSandbox;
  /** 受管工具结果根目录（宿主传 `~/.kapibala/tool-results`）；缺省时 run_command 大输出退回系统临时目录。 */
  toolResultsDirectory?: string;
  /** 宿主显式共享的写租约协调器；缺省为本会话独占实例，不隐含跨会话互斥。 */
  leaseCoordinator?: WorkspaceLeaseCoordinator;
  /** 父任务或任务树根 ID，用于多智能体任务层级限制与追踪。 */
  rootTaskId?: string;
  /** 当前子会话在代理树中的深度，根会话为 0。 */
  depth?: number;
  /** 当前子会话对应的 agentId。 */
  agentId?: string;
  /** 模型单步请求自动退避重试与断流恢复配置；缺省允许最多 2 次退避重试且禁用半截流式输出回滚。 */
  retry?: ModelRetryOptions;
  /** 可选按历史 `modelId` 回查模型单价的钩子；用于在重开旧会话时回算未固化 `costMicros` 的历史步成本。 */
  resolveModelPricing?: (modelId: string) => ModelPricing | undefined;
  /** 可选按需图片 Blob 解析器；由宿主注入以按 `blobSha256` 读取图片字节，不污染会话 JSONL。 */
  resolveImageBlob?: ImageBlobResolver;
  /** 可选图片 Blob 暂存器；由宿主注入以供 `read_file` 读图时写入内容寻址库。 */
  stageImageBlob?: ImageBlobStager;
  /** 编辑工具写盘成功后的可选写后诊断回调；由宿主注入 LSP 等被动检查。 */
  onFilesMutated?: PostEditDiagnosticsHook;
  /**
   * Fork 派生固定提示词；提供后系统提示词与模型工具定义直接复用快照，
   * `messagePrefix` 作为内存历史前缀参与投影，但不落盘子会话 JSONL。
   */
  fixedPrompt?: ForkContextSnapshot;
  /** 普通派生省略用户/项目/嵌套指令注入；Fork 路径恒为 false。 */
  omitProjectInstructions?: boolean;
  /** Fork 技能启动器；提供后 `context: fork` 技能可隔离执行，缺失时显式报错。 */
  forkSkillLauncher?: SkillForkLauncher;
}

/** 显式工作区根至少提供其一；保留 rootDir-only 兼容输入，双字段物理冲突在构造时拒绝。 */
export type SessionConfig = SessionOptions &
  ({ workspaceRoot: string; rootDir?: string } | { workspaceRoot?: never; rootDir: string });

/**
 * 供宿主按需探针（`ContextInspector`）消费的会话上下文静态解剖快照。
 *
 * 约束：全部对象均为只读拷贝，不触发网络调用或改变会话运行态。
 */
export interface SessionContextAnatomy {
  readonly conversationId: string;
  readonly profile: ModelProfile;
  readonly rawHistory: CanonicalMessage[];
  readonly projectedHistory: CanonicalMessage[];
  readonly baseSystemPrompt: string;
  readonly skillCatalogText: string;
  readonly instructionSources: readonly InstructionSource[];
  readonly visibleTools: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly source: string;
  }>;
  readonly prunedToolCalls: ReadonlyMap<string, string>;
  readonly checkpoint?: Checkpoint;
  readonly contextSnapshot?: ContextSnapshot;
  readonly messageUsages: ReadonlyMap<string, Usage>;
  readonly records: readonly SessionRecord[];
}

/** getStats 返回的统计快照；全部字段为独立副本，宿主修改不影响会话内部状态。 */
export interface SessionStats {
  conversationId?: string;
  /** 历史存在无 usage 的模型步骤时为 false，不将旧消耗伪装为精确零。 */
  usageKnown?: boolean;
  /** 摘要 attempt 的累计消耗；独立于主任务指标。 */
  summaryUsage?: Usage;
  summaryUsageKnown?: boolean;
  contextSnapshot?: ContextSnapshot;
  /** 累计用户任务次数，含恢复自持久状态的 run_started 记录。 */
  totalTurns: number;
  /** 主任务累计消耗；摘要消耗在 summaryUsage 单独统计。 */
  totalTokens: Usage;
  /** 会话级分币种累计精确费用（元 / 美元）；跨模型切换时分别保留 CNY 与 USD。 */
  costsByCurrency?: Partial<Record<PricingCurrency, number>>;
  /** 当前会话是否存在可信的成本记录或已配置单价。 */
  costAvailable?: boolean;
  activeModel: string;
  loadedToolsCount: number;
  lastMetrics?: TurnMetrics;
  lastRunMetrics?: RunMetrics;
  /** 最近一次内部模型请求的窗口占用；无实测时仅提供窗口上限。 */
  contextUsage: ContextUsage;
}

/**
 * 创建附带背景摘要新分支的可选控制参数。
 *
 * 约束：未传 `customSummary` 时使用会话 `summary` 角色模型提炼切点前的可见对话结论；
 * 若切点处尚无用户或助手正文，则回退确定性宿主说明而不发起空摘要模型调用。
 */
export interface CreateBranchWithSummaryOptions {
  /** 分叉切点记录 ID；缺省取当前活动分支最新叶子记录。 */
  readonly baseRecordId?: string;
  /** 显式指定的分支背景摘要文本；传入后跳过模型生成并以 `generatedBy: 'host'` 落盘。 */
  readonly customSummary?: string;
  /** 控制模型生成摘要阶段的可选中止信号。 */
  readonly signal?: AbortSignal;
}
