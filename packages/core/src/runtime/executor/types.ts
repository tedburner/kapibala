import type {
  ApprovalChannel,
  ApprovalRequest,
  SessionApprovalCache,
} from '../../capabilities/security/approval.js';
import type { WorkspaceLeaseCoordinator } from '../../capabilities/security/lease.js';
import type { PermissionRule, SessionMode } from '../../capabilities/security/permissions.js';
import type {
  PermissionRuleEntry,
  ScopedPermissionRuleEntry,
} from '../../capabilities/security/rules.js';
import type { PathSandbox } from '../../capabilities/security/sandbox.js';
import type {
  ForkContextSnapshot,
  PostEditDiagnosticsHook,
  Tool,
} from '../../capabilities/tools/index.js';
import type { ToolRegistry, ToolRegistrySnapshot } from '../../capabilities/tools/registry.js';
import type { HookRegistry } from '../../extensibility/hooks/registry.js';
import type { EventLogger } from '../../extensibility/logging/index.js';
import type { ImageBlobStager, QuestionHandler, ToolResultBlock } from '../../types/index.js';
import type { ChildProcessRegistry } from '../process/index.js';

/** 宿主运行级硬限制；优先于模式、审批及缓存，文案和字段不得携带凭据。 */
export interface ToolHardDenial {
  code: string;
  message: string;
  retryPolicy: ToolResultBlock['retryPolicy'];
  fields?: Record<string, unknown>;
}

/** ToolExecutor 的构造项；审计写入需要 eventLogger 与 sessionId 同时提供，否则不产生审计。 */
export interface ExecutorOptions {
  /** 在最终参数上补充硬拒绝，不能把拒绝转为授权。 */
  hardDenial?: (tool: Tool, input: Record<string, unknown>) => ToolHardDenial | undefined;
  /** 结果钩子和执行审计完成后调用；用于在同批次下一调用前安装宿主收紧状态。 */
  onToolResult?: (
    tool: Tool,
    input: Record<string, unknown>,
    result: ToolResultBlock,
  ) => void | Promise<void>;
  tools: ToolRegistry | ToolRegistrySnapshot;
  hooks: HookRegistry;
  /** 显式工作区物理根路径，经 native realpath 规范化；缺省回退到 rootDir。 */
  workspaceRoot?: string;
  /** 显式命令执行工作目录绝对路径（位于 workspaceRoot 内部）；缺省回退到 rootDir。 */
  executionCwd?: string;
  /** 会话持有的 PathSandbox 独占实例；文件类工具优先使用此沙箱。 */
  sandbox?: PathSandbox;
  /** 共享工作区写租约协调器；并发写入互斥保护。 */
  leaseCoordinator?: WorkspaceLeaseCoordinator;
  /** 工具执行的绝对根目录；路径解析与审批均以此为基准。 */
  rootDir: string;
  /** 会话级取消信号；与 cancel() 的内部信号合并生效。 */
  signal?: AbortSignal;
  logger?: (msg: string) => void;
  /** 单次工具执行超时(毫秒)。异步挂起的工具超时后返回 isError 结果，避免永久卡死会话循环 */
  toolTimeoutMs?: number;
  eventLogger?: EventLogger;
  sessionId?: string;
  /** 本会话专属的受管工具结果目录；注入后 run_command 大输出写这里且沙箱对其只读豁免。 */
  managedResultsDir?: string;
  runId?: string;
  branchId?: string;
  rootTaskId?: string;
  depth?: number;
  agentId?: string;
  /** 固定模式或每次裁决时读取的取值函数；宿主可中途切换。 */
  mode?: SessionMode | (() => SessionMode);
  permissionRules?: readonly PermissionRule[];
  /**
   * 动态解析宿主级结构化权限规则（全局与已确认项目规则）；每次工具裁决前实时读取以支持热重载。
   */
  resolvePermissionRuleEntries?: () => readonly ScopedPermissionRuleEntry[];
  /**
   * 用户在审批卡选择 `allow_project` / `allow_global` 时由宿主持久化的回调；
   * 若回调抛错则本次持久化中止且安全降级，绝不静默跳过信任或摘要校验。
   */
  onPersistApprovalRule?: (
    scope: 'project' | 'global',
    rule: PermissionRuleEntry,
    request: ApprovalRequest,
  ) => Promise<void> | void;
  /** 审批入口；缺省视为非交互环境，需要询问的调用一律拒绝。 */
  approvalChannel?: ApprovalChannel;
  /** 结构化交互提问入口；缺省视为非交互环境，`ask_question` 立即返回 `unavailable` 回退。 */
  questionHandler?: QuestionHandler;
  /** 当前绑定模型是否支持视觉输入；`read_file` 读图时据此决定是否附带图像块。 */
  supportsVision?: boolean;
  /** 宿主提供的图片 Blob 暂存回调；缺省时纯 SDK 路径允许 `<= 5 MiB` 内联 Base64。 */
  stageImageBlob?: ImageBlobStager;
  /** 会话内 allow_session / deny_session 审批缓存；缺省使用实例私有缓存。 */
  approvalCache?: SessionApprovalCache;
  /** 会话级后台子进程登记表；供 `run_command(run_in_background)` 与 `process_*` 工具消费。 */
  processRegistry?: ChildProcessRegistry;
  /** Fork 派生的父轮快照提供器；由 AgentSession 注入，模型不可见。 */
  forkSnapshot?: () => ForkContextSnapshot | undefined;
  /** 编辑工具写盘成功后的可选写后诊断回调；缺省时不产生任何额外开销。 */
  onFilesMutated?: PostEditDiagnosticsHook;
}

/** 单次工具执行默认超时（毫秒）；ExecutorOptions.toolTimeoutMs 未提供时生效。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
