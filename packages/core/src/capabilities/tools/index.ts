import type { EventLogger } from '../../extensibility/logging/index.js';
import type { PrimaryModelRole } from '../../models/router.js';
import type { ChildProcessRegistry } from '../../runtime/process/index.js';
import type {
  CanonicalMessage,
  ImageBlobStager,
  ImageBlock,
  QuestionRequest,
  QuestionResolution,
  ToolDefinition,
  ToolResultExecution,
} from '../../types/index.js';
import type { WorkspaceLeaseCoordinator } from '../security/lease.js';
import type { PermissionRule, ShellScope } from '../security/permissions.js';
import type { ScopedPermissionRuleEntry } from '../security/rules.js';
import type { PathSandbox } from '../security/sandbox.js';
import type { ParentPolicySnapshot } from '../security/subagent-policy.js';
export type { ToolDefinition, ToolResultExecution, ParentPolicySnapshot };

/** 执行能力的最小分类；权限规则、模式裁决与工具元数据声明共用这一词汇表。 */
export type Capability =
  | 'fs:read'
  | 'fs:write'
  | 'exec'
  | 'net:outbound'
  | 'env:read'
  | 'agent:spawn'
  | 'external:call';

/**
 * 外部调用的精确执行身份；供审批缓存、发送前复核与审计消费。
 * 包含服务端物理身份、连接代次、目录 epoch 与定义摘要等不可伪造字段。
 */
export interface ToolExecutionIdentity {
  serverIdentity?: string;
  connectionGeneration?: number;
  catalogEpoch?: number;
  toolDigest?: string;
  [key: string]: unknown;
}

/**
 * 显式 opt-in 规范化执行结果；普通对象返回值保持兼容不强制包装。
 */
export interface ToolExecutionResult {
  content: string;
  isError?: boolean;
  errorCode?: string;
  retryPolicy?: 'never' | 'after_user_action';
  execution?: ToolResultExecution;
  /** 可选由只读工具（如 `read_file` 读图）附带的轻量图片块列表。 */
  attachments?: readonly ImageBlock[];
}

export interface ToolMetadata {
  /** 注册来源标记（如 'builtin'）；注册表据此执行冲突策略并支持按源注销。 */
  source?: string;
  /** 标记危险工具；未命中 allow 规则时，非 FullAccess 模式一律降级为 ask 而非按模式默认放行。 */
  dangerous?: boolean;
  /** 所需能力的声明；v0.0.1 不据此授权，v0.0.2 的执行前权限决策才会消费。 */
  permissions?: Capability[];
  /** 工具自身等待进程资源回收，执行器不可再使用通用 Promise.race 超时。 */
  managesTimeout?: boolean;
  /** 只读提示；工具声明自身无副作用，供 UI 展示与只读过滤参考。 */
  readOnlyHint?: boolean;
}

/**
 * 缓存复用 Fork 的父轮快照；由父会话在执行 spawn_agent 时按需捕获。
 *
 * 约束：
 * - `systemPrompt` 与 `tools` 必须来自父轮实际请求，禁止重新拼装；
 * - `messages` 仅保留父截断前缀与最后一条含全部 `tool_use` 的 assistant 消息，
 *   对应 `tool_result` 由宿主填入静态占位，不复制父工具真实结果。
 */
export interface ForkContextSnapshot {
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly messages: readonly CanonicalMessage[];
  readonly modelId: string;
  /** 实际请求使用的场景角色；相同 Profile 绑定到不同端点时用它匹配父模型。 */
  readonly modelRole?: PrimaryModelRole;
}

/**
 * 写盘成功事件；由编辑类工具在持久化完成后发出，供宿主触发写后诊断。
 *
 * 约束：`path` 为宿主归一后的绝对路径；`content` 为写后完整文本；`contentSha256`
 * 是 UTF-8 内容的 SHA-256 十六进制摘要，用于诊断新鲜度比对。
 */
export interface FileMutationEvent {
  readonly path: string;
  readonly content: string;
  readonly contentSha256: string;
}

/** 可选写后诊断回调；宿主可注入 LSP 等被动诊断，返回值不改变工具结果。 */
export type PostEditDiagnosticsHook = (event: FileMutationEvent) => void | Promise<void>;

/** 工具执行期由宿主注入的运行环境；信号取消后工具应尽快清理在途资源再返回。 */
export interface ToolContext {
  /** 父会话实际协调器的内存引用；spawn 必须显式传递，禁止放入模型输入或持久记录。 */
  readonly leaseCoordinator?: WorkspaceLeaseCoordinator;
  /** 显式工作区物理根路径，经 native realpath 规范化。 */
  workspaceRoot?: string;
  /** 显式命令执行工作目录绝对路径（位于 workspaceRoot 内部）。 */
  executionCwd?: string;
  /** 会话持有的 PathSandbox 独占实例；文件类工具优先使用此沙箱。 */
  sandbox?: PathSandbox;
  /** 兼容别名：本次执行的沙箱根目录；等同于 workspaceRoot。 */
  rootDir: string;
  signal?: AbortSignal;
  logger?: (message: string) => void;
  /** 结构化运行与安全审计日志入口；供 `web_fetch` SSRF 拦截等工具内部直接写入强制审计。 */
  eventLogger?: EventLogger;
  /** 当前会话生效的权限规则表快照；供多跳重定向等二次校验复核 `deny` 规则。 */
  permissionRules?: readonly PermissionRule[];
  /** 当前会话生效的三级结构化权限规则快照（会话/项目/全局）；供重定向等二次校验复核 `deny` 规则。 */
  scopedPermissionRules?: readonly ScopedPermissionRuleEntry[];
  /** 结构化交互提问入口；缺省时 `ask_question` 立即返回 `unavailable` 回退而不挂起等待。 */
  askQuestion?: (request: QuestionRequest, signal?: AbortSignal) => Promise<QuestionResolution>;
  /** 当前绑定模型是否支持视觉输入；`read_file` 读图据此决定是否附加图像块。 */
  supportsVision?: boolean;
  /** 宿主提供的图片 Blob 暂存回调；缺省时纯 SDK 路径允许 `<= 5 MiB` 内联 Base64。 */
  stageImageBlob?: ImageBlobStager;
  /** 命令工具在真实进程创建后调用；审计失败时须先回收进程再报告结果未知。 */
  onProcessSpawned?: () => Promise<void>;
  /** 编辑类工具写盘成功后的可选写后诊断回调；回调异常绝不影响写盘结果。 */
  onFilesMutated?: PostEditDiagnosticsHook;
  /** 会话级后台子进程登记表；供 `run_command(run_in_background)`、`process_output` 与 `process_kill` 共用。 */
  processRegistry?: ChildProcessRegistry;
  onProgress?: (progress: { elapsedMs: number; outputBytes: number }) => void;
  /** 子代理调度与后台执行上下文字段。 */
  sessionId?: string;
  /** 本会话专属的受管工具结果目录（全局 ~/.kapibala/tool-results/<项目哈希>/<会话>/）；
   *  run_command 的大输出落这里，PathSandbox 对其开放只读豁免。缺省时工具退回系统临时目录。 */
  managedResultsDir?: string;
  branchId?: string;
  runId?: string;
  toolCallId?: string;
  depth?: number;
  agentId?: string;
  rootTaskId?: string;
  /** 父事务提交成功后的回调注册器；仅当整批工具消息持久化落盘后才调用。 */
  onCommitted?: (action: () => void | Promise<void>) => void;
  /** 任务准备失败或父事务未持久化时的回滚清理动作注册器。 */
  onRollback?: (action: () => void | Promise<void>) => void;
  /** 父级会话有效安全策略快照（用于派生子代理时的真实基线求交）。 */
  parentPolicy?: ParentPolicySnapshot;
  /** Fork 派生的父轮快照提供器；仅会话运行时注入，模型不可见。 */
  forkSnapshot?: () => ForkContextSnapshot | undefined;
}

/**
 * 工具输入参数校验结果；valid 为 false 或抛出异常均阻止审批和发送。
 */
export interface ToolInputValidation {
  valid: boolean;
  message?: string;
}

/** 工具契约；parameters 是 JSON Schema，模型只能看到经 toToolDefinition 投影后的三个字段。 */
export interface Tool<TInput = Record<string, unknown>, TOutput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>; // JSON Schema
  readonly metadata?: ToolMetadata;
  /** 声明本次输入的精确执行目标，供审批展示与执行前指纹复核；无固定执行目标的工具不实现。 */
  approvalScope?(input: TInput, rootDir: string, executionCwd?: string): ShellScope;
  /** 本次执行身份；审批缓存与执行前复核消费，缺省保持旧工具规则。 */
  executionIdentity?(input: TInput, rootDir: string): ToolExecutionIdentity;
  /** 无副作用地校验最终参数，不修改参数、不访问远端；异常与拒绝均阻止审批和发送。 */
  validateInput?(input: TInput): ToolInputValidation | undefined;
  /** 显式 opt-in 转换为标准执行结果；未提供时普通返回值继续作为常规输出。 */
  toExecutionResult?(raw: TOutput): ToolExecutionResult;
  execute(input: TInput, ctx: ToolContext): Promise<TOutput>;
}

/** 恒等构造器：只为工具实现提供类型推断与统一书写形式，不产生任何运行时包装。 */
export function defineTool<TInput = Record<string, unknown>, TOutput = unknown>(
  tool: Tool<TInput, TOutput>,
): Tool<TInput, TOutput> {
  return tool;
}

/** 投影为模型可见的工具描述；刻意丢弃 metadata 与 approvalScope，执行侧信息不进入协议。 */
export function toToolDefinition(tool: Tool): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}
