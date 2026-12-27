import type { PermissionRule, SessionMode } from '../../capabilities/security/permissions.js';
import type { PlanPermissionMode } from '../../capabilities/security/plan-mode.js';
import type { ToolRegistry, ToolRegistrySnapshot } from '../../capabilities/tools/registry.js';
import type { HookRegistry } from '../../extensibility/hooks/registry.js';
import type { EventLogger } from '../../extensibility/logging/index.js';
import type { ModelProfile, ModelProvider } from '../../models/index.js';
import type { ModelPricing, PrimaryModelRole } from '../../models/router.js';
import type {
  CanonicalMessage,
  ImageBlobResolver,
  ModelRequest,
  ModelRetryOptions,
  RequestPreparation,
  ToolDefinition,
  Usage,
} from '../../types/index.js';
import type { ToolExecutor } from '../executor/index.js';

export type { ModelRetryOptions } from '../../types/index.js';

/** 循环宿主配置；请求投影与在途预算只操作临时视图，历史仍按完整工具事务追加。 */
export interface AgentLoopOptions {
  /** 本次交互身份，内部步骤仍独立编号。 */
  interactionId?: string;
  /** 仅用于诊断、用量归因与脱敏说明，不参与请求构造。 */
  modelId?: string;
  modelRole?: PrimaryModelRole;
  /** 当前绑定模型配置；用于按模型族动态过滤暴露的编辑工具集合，以及向 Provider 传递视觉能力开关。 */
  modelProfile?: Pick<ModelProfile, 'provider' | 'modelName' | 'supportsVision'>;
  /** 可选按需 Blob 解析器；由宿主注入，发包前将轻量 `blobSha256` 还原为 Base64。 */
  resolveImageBlob?: ImageBlobResolver;
  /** 当前绑定模型的单价元数据；用于单步账本与结构化日志记录 `costMicros` / `currency`。 */
  pricing?: ModelPricing;
  /** 请求视图投影：只允许变换克隆出的请求消息，不得改动真实历史。 */
  projectHistory?: (history: readonly CanonicalMessage[]) => CanonicalMessage[];
  /** 请求准备契约；可在请求前产出事件，并在上下文溢出时参与一次预算重试。 */
  prepareRequest?: RequestPreparation;
  /** 溢出恢复准入计量；提供后重试必须证明估算输入 Token 严格下降，缺省只比较序列化载荷。 */
  estimateRequest?: (request: ModelRequest) => number;
  /** 投影代数读取器；提供后重试必须证明压缩投影代数递增，防止仅改写等价内容。 */
  projectionGeneration?: () => number;
  /** 每次收到 usage 后回调；attemptId 标识 run:step:attempt，便于按尝试归因。 */
  onUsage?: (request: ModelRequest, usage: Usage, attemptId: string) => Promise<void>;
  /** 在途批次预算视图；含当前 assistant 和已完成结果，不能作为落盘或授权依据，闭合后清空；回调不得抛错。 */
  onToolBatchUpdate?: (messages: readonly CanonicalMessage[]) => void;
  /** `turn:stop`（`Stop`）钩子阻断结束并向历史注入系统反馈消息后的持久化回调；缺省仅写内存历史。 */
  onFeedbackMessage?: (message: CanonicalMessage) => Promise<void> | void;
  /**
   * 消费当前回合运行期间排队的中途纠偏指令（Steer）。
   * 仅在整批工具结果回填闭合后的安全事务边界调用，绝不打断已在途的工具执行。
   */
  consumeSteerMessages?: () => readonly string[];
  provider: ModelProvider;
  executor: ToolExecutor;
  tools: ToolRegistry | ToolRegistrySnapshot;
  hooks: HookRegistry;
  systemPrompt?: string;
  /** Fork 固定工具定义；提供后请求直接使用该序列，不按可见性重新过滤。 */
  toolDefinitions?: readonly ToolDefinition[];
  /** 单次 run 的最大 turn 数，耗尽时以 error 事件收尾；缺省 20。 */
  maxSteps?: number;
  /** 连续工具失败达到该阈值即熔断终止本轮 run；缺省 3。 */
  maxConsecutiveErrors?: number;
  signal?: AbortSignal;
  eventLogger?: EventLogger;
  sessionId?: string;
  runId?: string;
  /** 每轮开始时读取；工具可见性与权限模式可随宿主状态变化。 */
  getMode?: () => SessionMode;
  /** 正交 Plan 权限轴读取器；`exit_plan_mode` 批准后同一 Turn 下一轮即时放宽。 */
  getPermissionMode?: () => PlanPermissionMode;
  /** 宿主是否注册了计划审批处理器；控制 `exit_plan_mode` 工具在 Plan 模式下的可见性。 */
  hasPlanReviewHandler?: boolean;
  permissionRules?: readonly PermissionRule[];
  /** 单步模型请求自动退避重试与断流恢复策略；缺省允许最多 2 次退避重试。 */
  retry?: ModelRetryOptions;
}
