/**
 * Canonical Message & Event Types for Kapibala
 */

import type { SkillContentSource } from '../capabilities/skills/types.js';
import type { ModelErrorCategory, ModelErrorInfo } from '../errors/index.js';

/**
 * 资源来源三维身份（技能、自定义代理、MCP、插件包统一归属描述）。
 *
 * 约束与边界：
 * - `scope` 决定是否受项目信任边界与项目摘要门禁约束；
 * - `origin` 区分自有 `.kapibala`、开放标准 `.agents` 与声明式 `plugin`；
 * - 仅当 `origin === 'plugin'` 时提供规范化插件标识 `resourceId`，确保同项目多插件来源彼此独立。
 */
export interface ResourceProvenance {
  readonly scope: 'project' | 'global';
  readonly origin: 'kapibala' | 'agents' | 'plugin';
  readonly resourceId?: string;
  readonly sourcePath?: string;
}

/** 原生协议内容的来源；仅同一次运行、同模型和端点允许回传私有状态。 */
export interface ProtocolOrigin {
  version: 1;
  protocol: 'anthropic' | 'openai-responses';
  modelName: string;
  modelId?: string;
  runId: string;
  endpointScope: string;
}

/** Responses Item 与 canonical 块的对应关系；调用 Item 身份独立于业务 call_id。 */
export interface ProtocolItemMetadata {
  origin: ProtocolOrigin;
  itemIndex: number;
  itemId?: string;
  contentIndex?: number;
  phase?: 'commentary' | 'final_answer';
  contentType?: 'output_text' | 'refusal';
  arguments?: string;
}

/** 只保存受控 reasoning Item；密文不进入展示或摘要源。 */
export interface ProviderStateBlock {
  type: 'provider_state';
  origin: ProtocolOrigin;
  item: {
    type: 'reasoning';
    id: string;
    encrypted_content?: string;
    summary: { type: 'summary_text'; text: string }[];
    status?: 'in_progress' | 'completed' | 'incomplete';
  };
}

/** 支持的四大栅格图片 MIME 白名单（零外部图像库依赖，拒绝 PDF 与 SVG 二进制直传）。 */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/** 受支持的图片 MIME 联合类型。 */
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/**
 * 协议无关的轻量图片内容块。
 *
 * 设计取舍与边界：
 * - 宿主路径仅落盘 `blobSha256`（内容寻址于 `~/.kapibala/blobs/`），保持会话 JSONL 极度轻量且不膨胀磁盘；
 * - 纯 SDK 无宿主调用允许携带 `<= 5 MiB` 内联 Base64 `data`；两者至少提供其一，否则在协议校验期拒绝；
 * - 目标模型不支持视觉时，由 Provider 在请求投影阶段自动降级为文本占位，不破坏原始历史。
 */
export interface ImageBlock {
  readonly type: 'image';
  readonly mediaType: ImageMediaType;
  readonly blobSha256?: string;
  readonly data?: string;
  readonly byteLength: number;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
  readonly sourcePath?: string;
}

/**
 * 宿主向 Core / Provider 注入的按需 Blob 解析回调；发送请求前按 `blobSha256` 读取原始字节或 Base64，
 * 避免在会话内存与 JSONL 历史中驻留大体积二进制编码。
 */
export type ImageBlobResolver = (
  sha256: string,
  mediaType: ImageMediaType,
) => Promise<Uint8Array | string | undefined> | Uint8Array | string | undefined;

/**
 * 宿主向工具执行器注入的图片暂存回调；`read_file` 读到合法栅格图时经此落盘至内容寻址库，
 * 返回仅含 `blobSha256` 的轻量 `ImageBlock`。
 */
export type ImageBlobStager = (
  bytes: Uint8Array,
  meta?: { readonly name?: string; readonly sourcePath?: string },
) => Promise<ImageBlock> | ImageBlock;

/** canonical 历史的内容块联合；provider_state 等私有块只在同 run、同模型与端点续答回传。 */
export type ContentBlock =
  | TextBlock
  | ToolUseBlock
  | ToolResultBlock
  | ThinkingBlock
  | RedactedThinkingBlock
  | ProviderStateBlock
  | ImageBlock;

/**
 * 宿主准备受控 Prompt 时的来源元数据（v1）。
 * 用于追踪 Prompt 来源、版本与内容摘要；不保存认证值或重复保存原始参数，
 * 不发送到 Provider wire，不从历史恢复授权。
 */
export interface PromptContentSource {
  version: 1;
  server: string;
  name: string;
  scope?: string;
  contentDigest?: string;
  configIdentity?: string;
}

/**
 * 跨会话引用的来源元数据（v1）。
 *
 * 保证：只追踪来源身份与内容摘要，用于审计与复现；不代表授权，不恢复源会话的
 * 工具许可、审批或信任状态；不随 Provider wire 发送（与 promptSource 同口径）。
 * 引用是注入时刻的冻结快照：源会话后续压缩、归档或删除不改变已落盘内容。
 */
export interface ReferenceContentSource {
  version: 1;
  /** 源会话 ID（同项目桶内）。 */
  sessionId: string;
  /** 源记录 ID；会话级引用时为被选中消息的 recordId。 */
  recordId: string;
  /** 源分支 ID。 */
  branchId: string;
  /** 源角色；tool / thinking 等不可见内容不会被引用。 */
  role: 'user' | 'assistant' | 'branch_summary';
  /** 源消息时间戳（毫秒）。 */
  timestamp: number;
  /** 源会话标题快照（已脱敏、已截断）。 */
  title?: string;
  /** 正文摘要（sha256 前 16 位十六进制），用于复现与去重。 */
  contentDigest: string;
  /** 正文是否被裁剪。 */
  truncated?: boolean;
}

export interface TextBlock {
  type: 'text';
  text: string;
  /** 宿主注入技能的可选来源；只追踪正文，缺失或恢复不授予权限。 */
  skillSource?: SkillContentSource;
  /** 宿主注入受控 Prompt 的可选来源；只追踪正文与审计摘要，缺失或恢复不授予权限。 */
  promptSource?: PromptContentSource;
  /** 宿主注入跨会话引用块的可选来源；只追踪来源身份与摘要，缺失或恢复不授予权限。 */
  referenceSource?: ReferenceContentSource;
  /** 源 wire Item 元数据；正文被改写后由调用方清除，不作为业务身份。 */
  protocolMeta?: ProtocolItemMetadata;
}

export interface ToolUseBlock {
  /** 工具执行语义来源；新运行记录，旧历史可缺省。未知插件不按内置只读工具剪裁。 */
  source?: string;
  /** 执行器记录的绝对工具根目录；仅作历史路径依据，不改变参数或恢复旧授权。旧历史可缺省。 */
  executionRoot?: string;
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** 源 wire Item 元数据；内容被改写后由调用方清除，不作为业务身份。 */
  protocolMeta?: ProtocolItemMetadata;
}

/**
 * canonical 工具结果的可选 v1 执行事实元数据。
 * 适配器按发送证据先记录 dispatchOutcome，执行器在发生本地钩子、校验、转换或审计失败时附加 hostError。
 * 随 canonical 结果持久化；不直接上 Provider wire，不从历史中推断不存在的事实。
 */
export interface ToolResultExecution {
  version: 1;
  dispatchOutcome: 'not_sent' | 'succeeded' | 'failed' | 'unknown';
  hostError?: {
    phase: 'validation' | 'projection' | 'hook' | 'audit';
    code: string;
  };
  /**
   * 工具执行时生成的证据事实；只随 canonical 结果落盘，不进入 Provider wire。
   * 缺省表示该调用没有可聚合的事实（历史旧记录或非文件类工具），投影层显示「未记录」，
   * 不从入参或结果正文反推。`diff` 为判别联合：要么是精确行数，要么只声明截断，
   * 不存在「截断但数字为 0」这种会误导聚合的中间态。
   */
  facts?: ToolExecutionFacts;
}

/** 单文件变更摘要事实；供 `apply_patch` 等多目标文件工具逐文件记录精确增删统计与移名溯源。 */
export interface ToolFileChangeFacts {
  path: string;
  operation?: 'add' | 'update' | 'delete' | 'move';
  previousPath?: string;
  diff: ToolDiffFacts;
}

/** 文件类工具的行数事实；只由执行时的真实内容差分生成，不做投影期重算。 */
export interface ToolExecutionFacts {
  version: 1;
  diff?: ToolDiffFacts;
  /** 多文件或原子编辑工具的逐文件变更明细；单文件工具可省略或仅含单项。 */
  files?: ToolFileChangeFacts[];
}

/** 单次写入的精确行数；`truncated` 表示差分超出预算，调用方不得把它当成 0 行变更。 */
export type ToolDiffFacts = { additions: number; deletions: number } | { truncated: true };

export interface ToolResultBlock {
  type: 'tool_result';
  /** 完整技能正文的宿主来源；不发送到Provider wire，不从历史恢复授权。 */
  skillSource?: SkillContentSource;
  toolUseId: string;
  content: string;
  isError?: boolean;
  /** 单次工具调用总耗时，包含 tool hooks 与实际执行。 */
  durationMs?: number;
  /** 稳定错误类别；旧历史中的该字段可缺省。 */
  errorCode?: string;
  /** 不代表自动重试，只描述调用方应如何处理该错误。 */
  retryPolicy?: 'never' | 'immediate' | 'backoff' | 'after_user_action';
  /**
   * 可选 v1 执行事实元数据。
   * 适配器按发送证据先记录 dispatchOutcome，执行器在发生本地钩子、校验、转换或审计失败时附加 hostError。
   * 随 canonical 结果持久化；不直接上 Provider wire，不从历史中推断不存在的事实。
   */
  execution?: ToolResultExecution;
  /** 可选随工具结果附带的轻量图片块（如 `read_file` 读图）；非视觉模型发送前自动降级为文本存根。 */
  attachments?: readonly ImageBlock[];
  /**
   * 宿主动态注入到该工具结果中的子目录指令结构化清单（不发送到 Provider wire）。
   * 用于重开会话去重与 L1/L2 淘汰后按需重注，严禁从普通工具文本输出解析标记，防止外部文档伪造干扰加载。
   */
  nestedInstructions?: readonly {
    readonly relativePath: string;
    readonly bytes: number;
  }[];
}

export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  /** 存在签名或来源时属于私有输出，改写内容会被整批拒绝。 */
  signature?: string;
  origin?: ProtocolOrigin;
}

/** Provider 提供的密文占位；仅按原样回传用于续答，不进入展示或摘要源。 */
export interface RedactedThinkingBlock {
  type: 'redacted_thinking';
  data: string;
  origin?: ProtocolOrigin;
}

/** 单次模型请求的 token 用量；由 Provider 上报，缺失的字段不能按零推断。 */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Provider 明确提供的缓存命中输入量；缺失表示未知，不能按零推断。 */
  cachedPromptTokens?: number;
  /** Provider 明确提供的缓存新建写入输入量（如 Anthropic `cache_creation_input_tokens`）；缺失表示未知。 */
  cacheCreationTokens?: number;
  /** Provider 明确拆分的推理输出 Token 量（已包含在 `completionTokens` 内，不重复计入总输出）。 */
  reasoningTokens?: number;
  /** 网关或 Provider 直接回报的当次请求实际美元费用（如 OpenRouter `usage.cost`）；存在时优先于本地单价换算。 */
  reportedCostUsd?: number;
}

/** canonical 消息角色；'tool' 仅用于工具结果消息，wire 角色转换只发生在请求投影阶段。 */
export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';

/** 子代理通知背景消息的来源元数据；仅用于去重与审计，不发送到 Provider wire。 */
export interface SubagentSourceMetadata {
  readonly eventId: string;
  readonly agentId: string;
  readonly rootTaskId: string;
  readonly role: string;
  readonly status: string;
  readonly originBranchId: string;
}

/**
 * 会话级监视背景消息的来源元数据；仅用于去重与审计，不发送到 Provider wire。
 * `eventId` 与 `watchId` 相同（一条监视至多产生一条通知），`kind` 与 `state` 保持字符串，
 * 让旧宿主读取新记录时不因未知枚举值拒绝整条历史。
 */
export interface WatchSourceMetadata {
  readonly eventId: string;
  readonly watchId: string;
  readonly kind: string;
  readonly state: string;
  readonly branchId: string;
}

/**
 * 协议无关的历史真源；wire 格式只在请求投影时出现。
 * 不变量：assistant 消息中的 tool_use 进入历史后，对应 tool_result 消息必须紧跟其后。
 */
export interface CanonicalMessage {
  /** 派生背景锚点独立于真实用户输入，避免合并后丢失受保护原消息的来源身份。 */
  contextSummary?: { checkpointId: string };
  /** 稳定消息身份；旧 SDK 消息可省略，在进入受管历史时补齐。 */
  id?: string;
  /** 用户交互身份，与内部模型步骤及进程运行实例分别记录。 */
  interactionId?: string;
  /** 未完成正文不会进入模型请求视图。省略表示旧版已落盘正文。 */
  state?: 'completed' | 'draft' | 'failed' | 'interrupted';
  role: MessageRole;
  content: ContentBlock[];
  timestamp?: number;
  /** 子代理通知背景消息来源元数据（仅用于审计与收件箱幂等去重）。 */
  subagentSource?: SubagentSourceMetadata;
  /** 会话级监视背景消息来源元数据（仅用于审计与收件箱幂等去重）。 */
  watchSource?: WatchSourceMetadata;
}

/** 判别并收窄为文本块。 */
export function isTextBlock(block: ContentBlock): block is TextBlock {
  return block.type === 'text';
}

/** 判别并收窄为工具调用块。 */
export function isToolUseBlock(block: ContentBlock): block is ToolUseBlock {
  return block.type === 'tool_use';
}

/** 判别并收窄为工具结果块。 */
export function isToolResultBlock(block: ContentBlock): block is ToolResultBlock {
  return block.type === 'tool_result';
}

/** 判别并收窄为思考块。 */
export function isThinkingBlock(block: ContentBlock): block is ThinkingBlock {
  return block.type === 'thinking';
}

/** 判别并收窄为图片块。 */
export function isImageBlock(block: ContentBlock): block is ImageBlock {
  return block.type === 'image';
}

/** 单个 turn 的指标快照；错误与熔断路径也以统一构造产出（工具字段为零），保证结构一致。 */
export interface TurnMetrics {
  turn: number;
  startTime: number;
  endTime: number;
  totalDurationMs: number;
  ttftMs?: number; // 首 token 耗时 Time To First Token
  modelDurationMs: number;
  /** 可见思考阶段耗时（毫秒）；无显式思考增量时为 0 或缺省。 */
  thinkingDurationMs?: number;
  /** 正文与工具参数流式输出耗时（毫秒）；供计算 `outputTokensPerSecond`。 */
  generationDurationMs?: number;
  toolDurationMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  /** 输出吞吐速率（Token/秒），仅在 `generationDurationMs > 0` 且 `completionTokens > 0` 时计算。 */
  outputTokensPerSecond?: number;
  /** 当步精确费用（微货币单位，1e-6）；仅在配置了单价或网关回报账单时存在。 */
  costMicros?: number;
  currency?: 'CNY' | 'USD';
  toolCallsCount: number;
}

/** 一次完整 run 的累计指标；token 数为各轮请求之和，上下文占用单独见 contextUsage。 */
export interface RunMetrics {
  startTime: number;
  endTime: number;
  totalDurationMs: number;
  modelDurationMs: number;
  thinkingDurationMs?: number;
  generationDurationMs?: number;
  toolDurationMs: number;
  ttftMs?: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  outputTokensPerSecond?: number;
  /** 本次 run 内按币种累加的精确费用（元 / 美元）。 */
  costsByCurrency?: Partial<Record<'CNY' | 'USD', number>>;
  costAvailable?: boolean;
  turns: number;
  toolCalls: number;
  status: 'completed' | 'failed' | 'aborted';
  /** 模型失败的脱敏汇总；保留具体阶段与原因，不携带请求或响应正文。 */
  failure?: ModelErrorInfo;
  /** 最近一次内部模型请求占用的上下文；不使用 run 累计 promptTokens。 */
  contextUsage?: ContextUsage;
}

/** 供宿主展示的上下文占用快照；估算值不能用于计费或精确预算。 */
export interface ContextUsage {
  usedTokens?: number;
  /** true 表示未收到当前请求 usage，输入占用使用预算估算，不能用于计费。 */
  estimatedUsage?: boolean;
  limitTokens: number;
  percent?: number;
  estimatedLimit: boolean;
}

/** 单 turn 内关键阶段的进度标记；顺序与 AgentLoop 实际派发时序一致。 */
export type StepLogStage =
  | 'model_request_start'
  | 'first_token'
  | 'model_stream_finish'
  | 'tool_execution_start'
  | 'tool_execution_finish'
  | 'steer_injected'
  | 'turn_finish';
/** 面向宿主的步骤日志；message 可直接展示，结构化数值放在 metadata 中。 */
export interface StepLogEntry {
  timestamp: number;
  turn: number;
  stage: StepLogStage;
  message: string;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

/**
 * AgentSession 面向宿主输出的统一进程内事件契约。
 *
 * 事件只描述 Agent 语义，不携带终端颜色、组件状态或具体 UI 类型，因此 CLI、TUI、
 * GUI 和 SDK 可以消费同一条事件流。跨进程或网络传输需要由宿主转换为独立的 wire DTO，
 * 不应直接把本类型当作长期兼容的网络协议。
 */
export type SessionEvent =
  | {
      type: 'skill_loaded';
      source: SkillContentSource;
      messageId: string;
      persistence: 'memory' | 'disk';
    }
  | {
      type: 'session_resumed';
      conversationId: string;
      runtimeSessionId: string;
      messageCount: number;
    }
  | { type: 'session_switched'; conversationId: string; previousConversationId: string }
  | {
      type: 'compaction_start';
      conversationId: string;
      runId?: string;
      kind: 'prune' | 'summary';
      reason: 'threshold' | 'manual' | 'overflow';
      persistence: 'disk' | 'memory';
      beforeTokens: number;
    }
  | {
      type: 'compaction_finish';
      conversationId: string;
      runId?: string;
      kind: 'prune' | 'summary';
      reason: 'threshold' | 'manual' | 'overflow';
      persistence: 'disk' | 'memory';
      beforeTokens: number;
      afterTokens: number;
      checkpointId?: string;
      coveredEndMessageId?: string;
      prunedResults?: number;
      modelId?: string;
      durationMs: number;
    }
  | {
      type: 'compaction_failed';
      conversationId: string;
      runId?: string;
      kind: 'prune' | 'summary';
      reason: 'threshold' | 'manual' | 'overflow';
      persistence: 'disk' | 'memory';
      error: string;
      /** 脱敏失败分类，不包含 Provider 响应正文或历史内容。 */
      errorCode?: string;
      /** 摘要模型失败采用与主任务相同的脱敏说明；验证失败不回显摘要正文。 */
      modelError?: ModelErrorInfo;
      consecutiveFailures: number;
    }
  | {
      type: 'context_budget_exceeded';
      conversationId: string;
      runId?: string;
      usedTokens: number;
      inputBudget: number;
    }
  | { type: 'turn_start'; turn: number }
  | { type: 'step_log'; log: StepLogEntry }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_block_start'; blockId: string }
  | { type: 'thinking_delta'; thinking: string; blockId?: string }
  | { type: 'thinking_block_stop'; blockId: string }
  | { type: 'tool_start'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_progress'; id: string; name: string; elapsedMs: number; outputBytes: number }
  | {
      type: 'tool_finish';
      id: string;
      name: string;
      result: string;
      isError: boolean;
      durationMs?: number;
    }
  /**
   * 工具结果已完成 canonical 装配并写入历史。
   * 消费方(SessionStore)据此落盘 —— 见设计文档 §4.4「tool:after 落一条 tool_result message」。
   * 该事件在熔断/中断判定之前派发，保证任何终止路径下历史结构都合法(§4.3)。
   */
  | { type: 'tool_messages'; messages: CanonicalMessage[] }
  | {
      type: 'message_stop';
      message: CanonicalMessage;
      usage?: Usage;
      ttftMs?: number;
      durationMs?: number;
    }
  | {
      type: 'mcp_prompt_loaded';
      server: string;
      name: string;
      persistence: 'disk' | 'memory';
      promptSource: PromptContentSource;
      runId?: string;
    }
  | { type: 'turn_finish'; turn: number; usage?: Usage; metrics: TurnMetrics }
  | { type: 'run_finish'; metrics: RunMetrics }
  | { type: 'stream_reset'; step: number; attempt: number }
  | {
      type: 'retry_scheduled';
      step: number;
      attempt: number;
      maxRetries: number;
      delayMs: number;
      nextRetryAt: number;
      category: ModelErrorCategory;
      message: string;
    }
  | { type: 'question_requested'; request: QuestionRequest }
  | { type: 'question_resolved'; requestId: string; resolution: QuestionResolution }
  | { type: 'error'; error: Error; modelError?: ModelErrorInfo };

/** 单个结构化澄清问题的预设候选项；客户端在预设列表外自动追加「其他（自由输入）」入口。 */
export interface QuestionOption {
  readonly label: string;
  readonly description?: string;
}

/** 单道结构化澄清问题契约；`id` 在单次提问请求内唯一，用于精确回填答案映射。 */
export interface QuestionItem {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly multiSelect?: boolean;
  readonly options: readonly QuestionOption[];
}

/**
 * `ask_question` 发起的挂起提问请求载荷。
 *
 * 约束：零文件/网络副作用，仅用于向当前交互宿主请求用户结构化选择；非交互宿主不挂起等待。
 */
export interface QuestionRequest {
  readonly requestId: string;
  readonly questions: readonly QuestionItem[];
  readonly sessionId?: string;
  readonly runId?: string;
  readonly toolCallId?: string;
}

/** 用户对单道问题的作答结果；允许预设项选择与自由补充说明组合返回。 */
export interface QuestionAnswer {
  readonly selectedLabels: string[];
  readonly customText?: string;
}

/**
 * 提问挂起通道的闭合结果。
 *
 * - `answered`：用户提交了明确选项或自由文本；
 * - `skipped`：用户主动点击「跳过，由 AI 自行决定」；
 * - `unavailable`：无 TTY、后台子代理或旧版客户端未声明 `'question'` 能力时的即时回退。
 */
export interface QuestionResolution {
  readonly status: 'answered' | 'skipped' | 'unavailable';
  readonly answers: Record<string, QuestionAnswer>;
}

/**
 * 宿主注入的结构化提问挂起回调；缺省视为非交互环境并立即走 `unavailable` 回退。
 */
export type QuestionHandler = (
  request: QuestionRequest,
  signal?: AbortSignal,
) => Promise<QuestionResolution>;

/**
 * 模型单步请求的自动退避重试与断流恢复策略。
 *
 * 约束与边界：
 * - 仅对 `ModelError.retryable === true` 的瞬态失败生效，鉴权、配额耗尽与参数错误立即终止；
 * - 上下文溢出优先进入单次反应式压缩分支，不消耗退避次数；
 * - 重试仅重发当前未提交步骤，已落盘闭合的前序工具步骤（1..step-1）保持不变，绝不重跑工具。
 */
export interface ModelRetryOptions {
  /** 单步模型请求最大自动重试次数（不含首次请求）；缺省 2，传 0 禁用自动重试。 */
  readonly maxRetries?: number;
  /** 指数退避初始延迟毫秒数；缺省 1000。 */
  readonly baseDelayMs?: number;
  /** 指数退避单次延迟上限毫秒数；缺省 30_000。 */
  readonly maxDelayMs?: number;
  /** 服务端 Retry-After 允许等待的最大毫秒数；超出立即失败不盲等，缺省 60_000。 */
  readonly maxRetryAfterMs?: number;
  /** 是否允许在已产生流式文本/思考增量（outputSeen）后断流重试并通过 stream_reset 回滚半截输出；缺省 false。 */
  readonly allowMidStreamRetry?: boolean;
  /** 可选单测注入的退避等待函数；生产环境缺省使用绑定 AbortSignal 的定时器。 */
  readonly sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  /** 可选单测注入的随机源（返回 [0, 1)）；缺省 Math.random。 */
  readonly random?: () => number;
}

// 底层 Provider 吐出的原始事件流
export type ModelEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_block_start'; blockId: string }
  | { type: 'thinking_delta'; thinking: string; blockId?: string }
  | { type: 'thinking_block_stop'; blockId: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_delta'; id: string; argumentChunk: string }
  | {
      type: 'tool_call_finish';
      id: string;
      name: string;
      input: Record<string, unknown>;
      /** 参数 JSON 解析失败时置位，input 退化为 { _raw: '<原始字符串>' }，便于上游诊断而非静默吞错 */
      parseError?: boolean;
    }
  | {
      type: 'message_stop';
      usage?: Usage;
      ttftMs?: number;
      durationMs?: number;
      finishReason?: string;
      /** 完整且有序的最终内容；有此字段时增量只供展示，不重复装配或执行工具。 */
      finalContent?: ContentBlock[];
      refusal?: boolean;
    };

/** 投影给模型的工具描述；由注册表条目转换而来，仅暴露名称、描述与参数 Schema。 */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

/** 协议无关的模型请求；messages 是 canonical 真源的克隆，wire 翻译只发生在 Provider 内。 */
export interface ModelRequest {
  systemPrompt?: string;
  messages: CanonicalMessage[];
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  /** 以下两项可选覆盖采样温度与单次输出上限；未设置时由适配器按协议与能力决定。 */
  temperature?: number;
  maxTokens?: number;
  /** 宿主提供的本次运行来源；缺省时原生适配器不回传来源未知的私有状态。 */
  context?: { runId: string; modelId?: string };
  /** 可选覆盖流式 SSE 分块最大空闲等待毫秒数；缺省沿用适配器配置（默认 90_000ms）。 */
  streamIdleTimeoutMs?: number;
  /** 目标模型是否声明支持视觉输入；为 `false` 时 Provider 自动将图片块降级为文本占位，杜绝切换模型 HTTP 400。 */
  supportsVision?: boolean;
  /** 可选按需 Blob 解析器；将轻量 `ImageBlock.blobSha256` 在发包瞬间还原为 Base64，不污染持久化历史。 */
  resolveImageBlob?: ImageBlobResolver;
}

/** runtime 通用请求准备契约；实现可以预算或投影，Loop 不依赖具体上下文管理器。 */
export type RequestPreparation = (
  request: ModelRequest,
  history: readonly CanonicalMessage[],
  reason?: 'threshold' | 'overflow',
) => AsyncGenerator<SessionEvent, ModelRequest>;

/**
 * 会话或子代理绑定的受管 Git Worktree 物理隔离元数据。
 *
 * 约束：随 `SessionHeader` 或子代理任务记录可选携带，保持会话归属主仓 `projectRoot`（历史项目桶与信任根不变），
 * 同时记录独立工作树执行路径与基线分支快照，供重开恢复、状态展示与冲突隔离合并审阅共用。
 */
export interface SessionWorktreeBinding {
  readonly id: string;
  readonly projectRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly baseCommit: string;
  readonly createdAt: number;
}
