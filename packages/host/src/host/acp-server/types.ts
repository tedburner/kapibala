/**
 * @fileoverview ACP v1 Server 的协议类型与会话抽象。
 *
 * 边界：
 * - 单连接最多 64 个会话；单帧上限沿用 `NdjsonChannel` 的 8 MiB；
 * - 会话由宿主适配器实现，Server 只负责 JSON-RPC 形状、生命周期与审批桥接；
 * - 所有权限拒绝、断连与超时都收敛为拒绝，绝不默认放行。
 */

import type { EventLogger } from '@kiturone/kapibala';

/** ACP 客户端传入的 MCP 服务器（stdio 或 http）。 */
export interface AcpMcpServer {
  name: string;
  type: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** 单次提示的终态原因；映射 ACP 标准 stopReason。 */
export type AcpStopReason = 'end_turn' | 'cancelled' | 'max_tokens' | 'refusal';

/** ACP prompt 中的图片块；`data` 为标准 Base64，超过宿主上限时由会话适配器拒绝。 */
export interface AcpPromptImage {
  readonly data: string;
  readonly mimeType: string;
  readonly name?: string;
}

/** 归一化后的提示内容：文本与可选图片；`AcpAgentSession` 由宿主自行解码图片。 */
export interface AcpPromptContent {
  readonly text: string;
  readonly images: readonly AcpPromptImage[];
}

/** 流式更新：只暴露对话文本、工具调用预览及相同调用的状态变更。 */
export interface AcpSessionUpdate {
  sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'tool_call' | 'tool_call_update';
  content?: { type: 'text'; text: string };
  toolCallId?: string;
  title?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
}

/** 权限请求；与 ACP `session/request_permission` 对齐。 */
export interface AcpPermissionRequest {
  sessionId: string;
  toolCallId?: string;
  title: string;
  options: Array<{ optionId: 'allow_once' | 'allow_always' | 'reject_once'; name: string }>;
}

/** 权限决策。 */
export type AcpPermissionOutcome = 'allow_once' | 'allow_always' | 'reject_once';

/** 宿主会话适配器；由 CLI 用 AgentSession/ManagedSession 实现。 */
export interface AcpAgentSession {
  readonly id: string;
  /** 首轮开始前挂载刚获得批准的 MCP；取消时由适配器回收未就绪的启动资源。 */
  mountMcpServers?(servers: readonly AcpMcpServer[], signal: AbortSignal): Promise<void>;
  /** 执行一次提示并流式回调增量；`signal` 取消必须尽快返回 `cancelled`。 */
  prompt(
    prompt: AcpPromptContent,
    onUpdate: (update: AcpSessionUpdate) => void,
    signal: AbortSignal,
    requestPermission: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>,
  ): Promise<{ stopReason: AcpStopReason }>;
  /** 取消当前轮次；无进行中轮次时为空操作。 */
  cancel(): void;
  /** 回放历史更新；load 时使用。 */
  replay?(): readonly AcpSessionUpdate[];
  /** 切换会话权限模式（仅允许 approval / plan / auto，严禁经 ACP 静默切入 FullAccess）。 */
  setMode?(modeId: string): Promise<void> | void;
  /** 调整会话级配置项（如 model / mode）。 */
  setConfigOption?(configId: string, value: string): Promise<void> | void;
  dispose(): Promise<void>;
}

/** `session/list` 单条摘要。 */
export interface AcpSessionSummary {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title?: string;
  readonly updatedAt?: string;
}

/** 会话工厂；`session/new`、`session/load` 与 `session/list` 共用。 */
export interface AcpSessionFactory {
  create(input: {
    cwd: string;
    modelId?: string;
    modeId?: string;
    mcpServers: readonly AcpMcpServer[];
  }): Promise<AcpAgentSession>;
  load?(input: {
    sessionId: string;
    cwd: string;
    mcpServers: readonly AcpMcpServer[];
  }): Promise<AcpAgentSession | undefined>;
  list?(input: {
    cwd: string;
    cursor?: string;
    limit?: number;
  }): Promise<{ sessions: AcpSessionSummary[]; nextCursor?: string | null }>;
}

/** 服务端构造参数；所有宿主能力显式注入，便于自环回测试。 */
export interface AcpServerOptions {
  factory: AcpSessionFactory;
  /** 客户端信息（initialize 时补齐），仅用于日志域。 */
  agentName?: string;
  agentVersion?: string;
  /** `session/new|load` 缺省 cwd（来自 `kpbl acp --cwd`）；参数缺失时回退，仍要求绝对路径。 */
  defaultCwd?: string;
  /** 项目是否已信任；未信任且传入非空 mcpServers 时返回可操作错误。 */
  isProjectTrusted?: (cwd: string) => boolean;
  /** 逐服务器批准状态；缺省一律要求客户端当场授权。 */
  mcpServerStatus?: (server: AcpMcpServer, cwd: string) => 'approved' | 'rejected' | 'ask';
  /** 审批结果持久化回调；`allow_always` 时写入摘要账本，`allow_once` 仅本次会话生效。 */
  onMcpApproval?: (
    server: AcpMcpServer,
    outcome: AcpPermissionOutcome,
    cwd: string,
  ) => void | Promise<void>;
  /** 审计/运行日志入口。 */
  eventLogger?: EventLogger;
  /** 权限请求超时；超时按 reject 收口。 */
  permissionTimeoutMs?: number;
}

/** 单会话上限。 */
export const ACP_MAX_SESSIONS = 64;
/** 工具调用预览字符上限。 */
export const ACP_TOOL_PREVIEW_CHARS = 4000;
