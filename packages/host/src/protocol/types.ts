/** 仅包含 JSON 数据，不允许 Provider 实例、AbortSignal 或私有状态进入 wire。 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export * from './types-automation.js';
export * from './types-collab.js';
/**
 * 初始化报价；凭证只用于本地认证，不得进入日志或历史。
 * `protocolVersion` 为整数代际，服务端严格相等校验；新增能力通过 `capabilities` 协商。
 * 已废弃的对象版本号在初始化校验阶段返回 `INVALID_PARAMS`，旧客户端须升级。
 */
export type ProtocolOffer = {
  protocolVersion: number;
  clientName: string;
  capabilities: string[];
  token?: string;
};

/** 协议版本不跟随产品版本；只公布本次真正支持的能力。 */
export interface NegotiatedProtocol {
  protocolVersion: number;
  capabilities: string[];
}

/** 会话控制绑定到流与控制两种代际，旧连接不能借新会话继续写入。 */
export interface SessionControl {
  sessionId: string;
  streamEpoch: string;
  controlEpoch: string;
}

/** 七选一与 Core 保持语义一致；客户端不能通过批准回复改写执行参数。 */
export type ApprovalChoice =
  | 'allow_once'
  | 'allow_session'
  | 'allow_project'
  | 'allow_global'
  | 'deny_once'
  | 'deny_session'
  | 'cancel';

/** 本地协议传输的权限规则作用域。 */
export type WirePermissionRuleScope = 'session' | 'project' | 'global';

/** 本地协议传输的权限规则动作。 */
export type WirePermissionRuleEffect = 'allow' | 'deny';

/** 本地协议传输的七值风险类别。 */
export type WirePermissionRiskClass =
  | 'read'
  | 'workspace-write'
  | 'vcs-write'
  | 'network'
  | 'destructive'
  | 'escape'
  | 'unknown';

/** 审批卡自动推导的建议规则预览（wire 形状）。 */
export interface WireSuggestedPermissionRule {
  action: string;
  resource: string;
  maxClass: WirePermissionRiskClass;
}

/** 审批请求或批次子项的影响面摘要（wire 形状）。 */
export interface WireApprovalImpact {
  writes: string[];
  network: boolean;
}

/** `P2.1` 同批同类合并审批的子调用明细（wire 形状）。 */
export interface WireApprovalBatchItem {
  id: string;
  toolName: string;
  summary: string;
  impact: WireApprovalImpact;
}

/** 单条持久化或会话内存权限规则的 wire 形状。 */
export interface WirePermissionRule {
  id: string;
  scope: WirePermissionRuleScope;
  action: string;
  resource: string;
  effect: WirePermissionRuleEffect;
  maxClass: WirePermissionRiskClass;
  createdAt?: number;
  note?: string;
}

/** `permissions/upsert` 传入的规则草稿（`id` 可省，由宿主自动生成）。 */
export interface WirePermissionRuleInput {
  id?: string;
  action: string;
  resource: string;
  effect: WirePermissionRuleEffect;
  maxClass: WirePermissionRiskClass;
  note?: string;
}

/** 当前项目 `.kapibala/permissions.json` 的信任与 SHA-256 摘要确认状态（wire 形状）。 */
export interface WirePermissionProjectStatus {
  exists: boolean;
  trusted: boolean;
  approved: boolean;
  currentSha256?: string;
  approvedSha256?: string;
  strippedHighRiskCount: number;
  rules: WirePermissionRule[];
}

/** `permissions/list` 等方法返回的三级权限规则聚合快照（wire 形状）。 */
export interface WirePermissionRulesSnapshot {
  globalRules: WirePermissionRule[];
  projectRules: WirePermissionRule[];
  sessionRules: WirePermissionRule[];
  projectStatus: WirePermissionProjectStatus;
}

/** 本地协议传输的声明式钩子事件名。 */
export type WireHookEvent = 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop';

/** 本地协议传输的声明式钩子作用域。 */
export type WireHookScope = 'global' | 'project';

/** 单条声明式生命周期钩子条目的 wire 形状。 */
export interface WireHookEntry {
  id: string;
  scope: WireHookScope;
  event: WireHookEvent;
  command: string;
  matcher?: string;
  timeoutMs: number;
  enabled: boolean;
  active: boolean;
  description?: string;
}

/** 当前工作区 `.kapibala/hooks.json` 的信任与 SHA-256 摘要确认状态（wire 形状）。 */
export interface WireHooksProjectStatus {
  exists: boolean;
  trusted: boolean;
  approved: boolean;
  pendingApproval: boolean;
  currentSha256?: string;
  approvedSha256?: string;
  invalidCount: number;
  hooks: WireHookEntry[];
}

/** 本地协议传输的三维资源来源身份。 */
export interface WireResourceProvenance {
  scope: 'project' | 'global';
  origin: 'kapibala' | 'agents' | 'plugin';
  resourceId?: string;
  sourcePath?: string;
}

/** 本地协议传输的声明式插件诊断条。 */
export interface WirePluginDiagnostic {
  severity: 'info' | 'warn' | 'error';
  code: string;
  pluginId?: string;
  message: string;
  pathDigest?: string;
}

/** 单个声明式插件包的 Wire 只读摘要。 */
export interface WirePluginSummary {
  id: string;
  name: string;
  version?: string;
  description?: string;
  author?: string;
  provenance: WireResourceProvenance;
  digest: string;
  enabled: boolean;
  trusted: boolean;
  approved: boolean;
  active: boolean;
  skillCount: number;
  agentCount: number;
  mcpCount: number;
  strippedExecutableFields: string[];
  diagnostics: WirePluginDiagnostic[];
}

/** `plugins/list` 等方法返回的声明式插件目录快照。 */
export interface WirePluginsSnapshot {
  projectTrusted: boolean;
  summaries: WirePluginSummary[];
  diagnostics: WirePluginDiagnostic[];
}

/** 自定义代理的 Wire 投影；不携带正文与裸绝对路径。 */
export interface WireCustomAgent {
  name: string;
  description: string;
  mode: 'subagent' | 'primary' | 'all';
  role: string;
  model?: string;
  effort?: string;
  tools?: string[];
  disallowedTools?: string[];
  skills?: string[];
  scope: 'project' | 'global';
  origin: 'kapibala' | 'agents' | 'plugin';
  available: boolean;
  unavailableReason?: string;
  diagnostics: Array<{ code: string; level: 'warn' | 'error'; message: string }>;
}

/** `agents/list` 快照。 */
export interface WireAgentsSnapshot {
  projectTrusted: boolean;
  agents: WireCustomAgent[];
  diagnostics: Array<{ code: string; level: 'warn' | 'error'; message: string }>;
}

/** `agents/inspect` 结果；正文只给受控预览，不暴露文件路径。 */
export interface WireAgentInspect {
  agent: WireCustomAgent;
  instructionsPreview?: string;
}

/** 跨生态代理导入候选；来源身份以摘要代替绝对路径。 */
export interface WireAgentImportCandidate {
  harness: string;
  name: string;
  description: string;
  mode: string;
  origin: 'global' | 'project';
  files: number;
  bytes: number;
  strippedFields: string[];
  conflict: 'none' | 'exists';
  sourceDigest: string;
  unpublished?: string;
}

/** 跨生态代理导入预览。 */
export interface WireAgentImportScan {
  scope: 'global' | 'project';
  candidates: WireAgentImportCandidate[];
  diagnostics: Array<{ code: string; level: 'warn' | 'error'; message: string }>;
  partial: boolean;
}

/** 跨生态代理导入结果。 */
export interface WireAgentImportResult {
  scope: 'global' | 'project';
  items: Array<{
    harness: string;
    name: string;
    status: string;
    message?: string;
    strippedFields?: string[];
  }>;
  imported: number;
  unchanged: number;
  skippedConflict: number;
  skippedLimit: number;
  failed: number;
}

/** 记忆目录中的 Markdown 文件条目。 */
export interface WireMemoryFile {
  path: string;
  bytes: number;
  lines: number;
}

/** `memory/state` 快照；正文已按展示读取上限裁剪。 */
export interface WireMemoryState {
  path: string;
  content: string;
  bytes: number;
  lines: number;
  truncated: boolean;
  exists: boolean;
  maxLines: number;
  maxBytes: number;
  files: WireMemoryFile[];
}

/** `memory/write` 结果。 */
export interface WireMemoryWriteResult {
  path: string;
  bytes: number;
  lines: number;
  deleted: boolean;
}

/** 洞察热力单日格。 */
export interface WireInsightsDay {
  date: string;
  tokens: number;
  costMicrosByCurrency: Record<string, number>;
  sessions: number;
}

/** `insights/snapshot` 与 `insights/rebuild` 的展示快照。 */
export interface WireInsightsSnapshot {
  days: number;
  from: string;
  to: string;
  heatmap: WireInsightsDay[];
  totals: {
    tokens: number;
    promptTokens: number;
    completionTokens: number;
    sessions: number;
    subagents: number;
  };
  cacheHitRate: number;
  costMicrosByCurrency: Record<string, number>;
  models: Array<{ modelId: string; tokens: number; calls: number }>;
  tools: Array<{ name: string; calls: number; successes: number; successRate: number }>;
  rebuiltAt: number;
}

/** 单个语言服务器状态（wire 形状）；只暴露摘要前缀与安全失败码。 */
export interface WireLspServer {
  languageId: string;
  command: string;
  digest: string;
  available: boolean;
  approved: boolean;
  consecutiveFailures: number;
  disabled: boolean;
  lastFailure?: string;
}

/** `lsp/status|approve|revoke` 的聚合结果。 */
export interface WireLspSnapshot {
  projectRootDigest: string;
  enabled: boolean;
  servers: WireLspServer[];
}

/** `hooks/list` 等方法返回的声明式生命周期钩子聚合快照（wire 形状）。 */
export interface WireHooksSnapshot {
  globalHooks: WireHookEntry[];
  projectHooks: WireHookEntry[];
  projectStatus: WireHooksProjectStatus;
}

/** 子代理向父会话冒泡人工审批时的最内层身份溯源快照。 */
export interface WireSubagentOrigin {
  agentId: string;
  role: string;
  description: string;
  childSessionId?: string;
  parentSessionId: string;
}

/** 审批展示数据不包含可回写的原始参数，执行身份由服务端保留。 */
export interface ApprovalPrompt extends SessionControl {
  approvalId: string;
  runId: string;
  toolName: string;
  target: string;
  sessionAllowed: boolean;
  projectRuleAllowed?: boolean;
  riskClass?: WirePermissionRiskClass;
  suggestedRule?: WireSuggestedPermissionRule;
  impact?: WireApprovalImpact;
  batchItems?: WireApprovalBatchItem[];
  expiresAt: number;
  subagentOrigin?: WireSubagentOrigin;
}

/** 会话列表中保留型委派子会话的父级归属摘要。 */
export interface WireSessionDelegation {
  parentSessionId: string;
  parentTitle?: string;
  taskName: string;
}

/** 本地协议允许的多模态栅格图片 MIME 联合。 */
export type WireImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/** `media/stageBlob` 返回及 `run/start` 附带的轻量图片元数据（不含 Base64）。 */
export interface WireImageAttachment {
  blobSha256: string;
  mediaType: WireImageMediaType;
  byteLength: number;
  width?: number;
  height?: number;
  name?: string;
  sourcePath?: string;
}

/** 分片上传 `media/stageBlob` 中间分片确认响应；未集齐全部块前不触发魔数校验与落盘。 */
export interface WireStageBlobProgress {
  staged: false;
  uploadId: string;
  receivedChunks: number;
  totalChunks: number;
}

/** `run/start` 传入的单条跨会话引用身份选择（客户端只传身份，正文由宿主冻结读取）。 */
export interface WireReferenceSelection {
  sessionId: string;
  recordId?: string;
  branchId?: string;
}

/** `reference/candidates` 与 `reference/search` 返回的候选及检索命中项。 */
export interface WireReferenceCandidateItem {
  sessionId: string;
  title: string;
  lastActivityAt: number;
  messageCount: number;
  isDelegation?: boolean;
  sourceProjectKey?: string;
  projectDisplayName?: string;
}
export interface WireReferenceSearchHit {
  sessionId: string;
  title: string;
  recordId: string;
  branchId: string;
  role: 'user' | 'assistant' | 'branch_summary';
  snippet: string;
  timestamp: number;
  sourceProjectKey?: string;
  projectDisplayName?: string;
}

/** `reference/read` 返回的冻结可见消息快照。 */
export interface WireReferenceRecord {
  recordId: string;
  role: 'user' | 'assistant' | 'branch_summary';
  branchId: string;
  timestamp: number;
  text: string;
  truncated: boolean;
}

/** 快照中的待审批摘要；观察者可展示但不能代替控制者回复。 */
export type PendingApproval = {
  approvalId: string;
  toolName: string;
  target: string;
  expiresAt: number;
};

/** 监视列表项：只暴露展示所需字段，不携带轮询句柄或文件内容。 */
export interface WatchWireItem {
  watchId: string;
  /** 触发源类型；含工作区文件变化、回环端口就绪、本会话后台进程退出与 GitHub CI 状态。 */
  kind: 'file_change' | 'port_ready' | 'process_exit' | 'ci_status';
  target: string;
  state: 'armed' | 'fired' | 'timeout' | 'cancelled' | 'orphaned';
  armedAt: number;
  deadlineAt: number;
  closedAt: number | null;
  detail: string | null;
}

/** 会话看板单次写入事实；wire 上可空字段统一用 null，避免「缺失」与「0」混淆。 */
export interface EvidenceWireChange {
  path: string;
  callId: string;
  status: 'recorded' | 'truncated' | 'missing';
  additions: number | null;
  deletions: number | null;
}

/** 跨会话引用溯源；只带身份字段，不复制被引用正文。 */
export interface EvidenceWireReference {
  sessionId: string;
  recordId: string;
  role: 'user' | 'assistant' | 'branch_summary';
  timestamp: number;
  title: string | null;
}

/** 按 MCP 服务器聚合的调用计数。 */
export interface EvidenceWireMcpServer {
  server: string;
  calls: number;
  failed: number;
}

/** 父会话视角的委派状态；`ended` 表示父会话已收尾但子任务未终结。 */
export interface EvidenceWireDelegation {
  sessionId: string;
  title: string;
  taskName: string;
  state: 'running' | 'ended' | 'finished' | 'idle' | 'archived';
  summary: string | null;
  lastActivityAt: number;
}

/** `evidence/read` 的结果形状；协议层独立定义，避免依赖宿主展示类型。 */
export interface EvidenceWire {
  summary: {
    additions: number;
    deletions: number;
    truncatedFiles: number;
    missingFiles: number;
    references: number;
    mcpCalls: number;
    mcpFailures: number;
    runningDelegations: number;
  };
  changes: EvidenceWireChange[];
  references: EvidenceWireReference[];
  mcp: EvidenceWireMcpServer[];
  delegations: EvidenceWireDelegation[];
}

/** 外部代理探测结论的本地 wire 形状（可空事实统一用 `null` 表达）。 */
export interface ExternalProbeWire {
  available: boolean;
  status:
    | 'ready'
    | 'auth_unverified'
    | 'needs_login'
    | 'not_installed'
    | 'invalid_shim'
    | 'handshake_failed';
  agentName: string | null;
  version: string | null;
  loadSupported: boolean;
  reason: string | null;
  loginHint: string | null;
  installHint: string | null;
}

/** 外部代理配置条目的 wire 形状（不含任何环境变量值）。 */
export interface ExternalHarnessWireItem {
  id: string;
  name: string;
  transport: 'acp' | 'claude-cli' | 'codex-app-server' | 'pi-rpc';
  command: string;
  args: string[];
  envFrom: string[];
  builtin: boolean;
  registryId: string | null;
  hasOverride: boolean;
  enabled: boolean;
  probe: ExternalProbeWire | null;
}

/** 官方 ACP Registry 静态模板的 wire 形状。 */
export interface ExternalTemplateWireItem {
  registryId: string;
  name: string;
  description: string;
  command: string;
  args: string[];
  envFrom: string[];
  installHint: string;
  loginHint: string | null;
  website: string | null;
}

/** 外部代理会话列表项的 wire 形状。 */
export interface ExternalSessionWireItem {
  id: string;
  harnessId: string;
  harnessName: string;
  transport: 'acp' | 'claude-cli' | 'codex-app-server' | 'pi-rpc';
  workspaceRoot: string;
  title: string;
  status: 'starting' | 'idle' | 'running' | 'waiting_approval' | 'cancelling' | 'ended' | 'failed';
  resumable: boolean;
  canContinue: boolean;
  hasArchive: boolean;
  pendingApprovalCount: number;
  modelLabel: string | null;
  modeLabel: string | null;
  createdAt: number;
  updatedAt: number;
  lastError: string | null;
  worktree?: WireWorktreeSummary;
  diffSummary?: { additions: number; deletions: number };
}

/** 外部代理人工审批卡片的 wire 形状。 */
export interface ExternalApprovalWireItem {
  approvalId: string;
  sessionId: string;
  toolCallId: string;
  toolTitle: string;
  target: string | null;
  warning: string | null;
  options: { optionId: string; label: string; kind: string }[];
  expiresAt: number;
}

/** 外部会话消息块的 wire 形状。 */
export interface ExternalBlockWire {
  id: string;
  kind: 'text' | 'thinking' | 'tool';
  text: string;
  state: 'streaming' | 'completed' | 'interrupted';
  revision: number;
  tool: {
    callId: string;
    name: string;
    displayName: string;
    invocation: string;
    verb: string | null;
    chip: string | null;
    mono: boolean;
    input: string;
    status: 'running' | 'succeeded' | 'failed' | 'interrupted';
    result: string | null;
  } | null;
}

/** 外部会话单条消息的 wire 形状。 */
export interface ExternalMessageWire {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  state: 'streaming' | 'completed' | 'interrupted';
  persisted: boolean;
  blocks: ExternalBlockWire[];
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
}

/** 外部代理完整展示快照的 wire 形状。 */
export interface ExternalSnapshotWire {
  session: ExternalSessionWireItem;
  sequence: number;
  truncatedArchive: boolean;
  messages: ExternalMessageWire[];
  approvals: ExternalApprovalWireItem[];
  plan: {
    items: {
      id: string;
      title: string;
      status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
    }[];
    updatedAt: number | null;
    revision: number;
  } | null;
  notices: { id: string; level: 'info' | 'warning' | 'error'; text: string }[];
  worktree?: WireWorktreeSummary;
  diffSummary?: { additions: number; deletions: number };
}

/** `external/event` 通知载荷（仅向声明 `'external-session'` 且已 `external/attach` 的连接下发）。 */
export interface ExternalWireEvent {
  sessionId: string;
  sequence: number;
  snapshot: ExternalSnapshotWire;
}

/** 新建本地或外部会话时的受管 Git Worktree 请求配置。 */
export type WireWorktreeOption = {
  enabled: boolean;
  branch?: string;
  baseRef?: string;
};

/** 受管 Git Worktree 摘要的 wire 形状。 */
export type WireWorktreeSummary = {
  id: string;
  projectRoot: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  baseCommit: string;
  createdAt: number;
  missing?: boolean;
};

/** 工作树相对基线变更文件的 wire 摘要。 */
export type WireWorktreeChangedFile = {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
};

/** `worktree/status` 返回的受管工作树状态快照 wire 形状。 */
export type WireWorktreeStatus = {
  id: string;
  projectRoot: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  baseCommit: string;
  headCommit: string | null;
  exists: boolean;
  linkVerified: boolean;
  dirty: boolean;
  untrackedCount: number;
  aheadCount: number;
  behindCount: number;
  additions: number;
  deletions: number;
  changedFiles: WireWorktreeChangedFile[];
};

/** `worktree/previewMerge` 返回的本地合并审阅快照 wire 形状。 */
export type WireMergePreview = {
  worktreeId: string;
  branch: string;
  baseRef: string;
  aheadCount: number;
  behindCount: number;
  worktreeDirty: boolean;
  mainDirty: boolean;
  canApply: boolean;
  blockingReason: string | null;
  additions: number;
  deletions: number;
  previewToken: string;
  changedFiles: {
    path: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    additions: number;
    deletions: number;
  }[];
};

/** `checkpoint/list` 返回的单轮检查点条目 wire 形状。 */
export type WireCheckpointItem = {
  ordinal: number;
  createdAt: number;
  startTree: string;
  endTree: string;
  additions: number;
  deletions: number;
  changedFilesCount: number;
  label: string | null;
};

/** `checkpoint/diff` 与 `worktree/diff` 共用的单文件结构化 Unified Diff wire 形状。 */
export type WireFileDiff = {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  originalPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
  patch: string;
  truncated: boolean;
};

/** 结构化澄清候选项的本地 wire 形状。 */
export interface WireQuestionOption {
  label: string;
  description?: string;
}

/** 单道结构化澄清题的本地 wire 形状。 */
export interface WireQuestionItem {
  id: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: WireQuestionOption[];
}

/** `question_requested` 事件有效载荷形状。 */
export interface WireQuestionRequest {
  requestId: string;
  questions: WireQuestionItem[];
  sessionId?: string;
  runId?: string;
  toolCallId?: string;
}

/** 单道澄清题答案的本地 wire 形状。 */
export interface WireQuestionAnswer {
  selectedLabels: string[];
  customText?: string;
}

/** `run/answerQuestion` 与 `question_resolved` 共用的闭合答案形状。 */
export interface WireQuestionResolution {
  status: 'answered' | 'skipped' | 'unavailable';
  answers: Record<string, WireQuestionAnswer>;
}

/** 请求参数目录；连接角色、会话权限和实际执行参数仍须由服务端复核。 */
export type RequestParams = {
  initialize: ProtocolOffer;
  ping: Record<string, never>;
  'session/list': { workspaceRoot: string; cursor?: string; limit?: number };
  'session/create': { workspaceRoot: string; worktree?: WireWorktreeOption };
  'session/open': { workspaceRoot: string; conversationId: string };
  'session/attach': {
    sessionId: string;
    mode: 'control' | 'observe';
    serverInstanceId?: string;
  };
  'session/detach': { sessionId: string };
  'session/close': SessionControl;
  'session/snapshot': { sessionId: string; cursor?: string };
  'run/start': SessionControl & {
    clientOperationId: string;
    input: string;
    references?: WireReferenceSelection[];
    attachments?: WireImageAttachment[];
  };
  'media/stageBlob': {
    base64: string;
    name?: string;
    sourcePath?: string;
    uploadId?: string;
    chunkIndex?: number;
    totalChunks?: number;
  };
  'media/readBlob': {
    blobSha256: string;
    mediaType: WireImageMediaType;
    offset?: number;
    limit?: number;
  };
  'run/cancel': SessionControl & { runId: string };
  'run/answerQuestion': SessionControl & {
    requestId: string;
    resolution: WireQuestionResolution;
  };
  'approval/request': ApprovalPrompt;
  'reference/candidates': import('./types-collab.js').WireReferenceCandidatesParams;
  'reference/search': import('./types-collab.js').WireReferenceSearchParams;
  'reference/read': import('./types-collab.js').WireReferenceReadParams;
  'checkpoint/list': { sessionId: string; external?: boolean };
  'checkpoint/diff': {
    sessionId: string;
    ordinal?: number;
    fromOrdinal?: number;
    toOrdinal?: number;
    includeLiveWorktree?: boolean;
    external?: boolean;
  };
  'checkpoint/restore': {
    sessionId: string;
    targetOrdinal: number;
    force?: boolean;
    external?: boolean;
    streamEpoch?: string;
    controlEpoch?: string;
  };
  'worktree/list': { workspaceRoot: string };
  'worktree/create': { workspaceRoot: string; name?: string; branch?: string; baseRef?: string };
  'worktree/status': { workspaceRoot: string; id: string };
  'worktree/diff': { workspaceRoot: string; id: string };
  'worktree/previewMerge': { workspaceRoot: string; id: string };
  'worktree/applyMerge': {
    workspaceRoot: string;
    id: string;
    previewToken: string;
    commitMessage?: string;
  };
  'worktree/remove': { workspaceRoot: string; id: string; force?: boolean };
  'watch/list': { sessionId: string };
  'watch/cancel': SessionControl & { watchId: string };
  /** 会话看板只读聚合；与 watch/list 同门禁，必须先 attach 才能读取该会话证据。 */
  'evidence/read': { sessionId: string };
  /** 按需上下文探针（需握手声明 `'context-inspect'`）；支持本地已 attach 会话与外部代理会话优雅降级。 */
  'context/inspect': { sessionId: string; external?: boolean };
  'external/harnesses': Record<string, never>;
  'external/harnessSave': {
    id: string;
    builtin: boolean;
    name?: string;
    command?: string;
    args?: string[];
    envFrom?: string[];
    registryId?: string;
    enabled?: boolean;
  };
  'external/harnessReset': { id: string };
  'external/harnessToggle': { id: string; enabled: boolean };
  'external/harnessDelete': { id: string };
  'external/harnessTest': { id: string; workspaceRoot?: string };
  'external/list': { workspaceRoot: string };
  'external/open': {
    workspaceRoot: string;
    harnessId: string;
    title?: string;
    worktree?: WireWorktreeOption;
  };
  'external/attach': { sessionId: string };
  'external/detach': { sessionId: string };
  'external/snapshot': { sessionId: string };
  'external/prompt': { sessionId: string; text: string };
  'external/approve': {
    sessionId: string;
    approvalId: string;
    optionId?: string;
    cancel?: boolean;
  };
  'external/cancel': { sessionId: string };
  'external/close': { sessionId: string };
  'external/delete': { sessionId: string };
  'logs/query': WireLogQueryFilter;
  'logs/stats': Record<string, never>;
  'permissions/list': { sessionId?: string; workspaceRoot?: string };
  'permissions/upsert': {
    scope: WirePermissionRuleScope;
    sessionId?: string;
    streamEpoch?: string;
    controlEpoch?: string;
    workspaceRoot?: string;
    rule: WirePermissionRuleInput;
  };
  'permissions/remove': {
    scope: WirePermissionRuleScope;
    sessionId?: string;
    streamEpoch?: string;
    controlEpoch?: string;
    workspaceRoot?: string;
    ruleId: string;
  };
  'permissions/approveProject': {
    sessionId?: string;
    streamEpoch?: string;
    controlEpoch?: string;
    workspaceRoot?: string;
    projectRoot?: string;
    sha256: string;
  };
  'hooks/list': { sessionId?: string; workspaceRoot?: string };
  'hooks/toggle': {
    sessionId?: string;
    streamEpoch?: string;
    controlEpoch?: string;
    workspaceRoot?: string;
    hookId: string;
    enabled: boolean;
    scope?: WireHookScope;
  };
  'hooks/approveProject': {
    sessionId?: string;
    streamEpoch?: string;
    controlEpoch?: string;
    workspaceRoot?: string;
    projectRoot?: string;
    sha256: string;
  };
  'plugins/list': { sessionId?: string; workspaceRoot?: string };
  'plugins/toggle': {
    sessionId?: string;
    streamEpoch?: string;
    controlEpoch?: string;
    workspaceRoot?: string;
    pluginId: string;
    scope: WireHookScope;
    enabled: boolean;
  };
  'plugins/approveProject': {
    sessionId?: string;
    streamEpoch?: string;
    controlEpoch?: string;
    workspaceRoot?: string;
    projectRoot?: string;
    pluginId: string;
    sha256?: string;
  };
  'agents/list': { sessionId?: string; workspaceRoot?: string };
  'agents/inspect': { sessionId?: string; workspaceRoot?: string; name: string };
  'agents/importScan': {
    sessionId?: string;
    workspaceRoot?: string;
    scope: WireHookScope;
  };
  'agents/importRun': {
    sessionId?: string;
    workspaceRoot?: string;
    scope: WireHookScope;
    items: Array<{ harness: string; name: string; sourceDigest: string }>;
    overwrite?: boolean;
  };
  'memory/state': { sessionId?: string; workspaceRoot?: string };
  'memory/write': {
    sessionId?: string;
    workspaceRoot?: string;
    path?: string;
    content?: string;
    delete?: boolean;
  };
  'insights/snapshot': { sessionId?: string; workspaceRoot?: string; days?: number };
  'insights/rebuild': { sessionId?: string; workspaceRoot?: string };
  'lsp/status': { sessionId?: string; workspaceRoot?: string };
  'lsp/approve': { sessionId?: string; workspaceRoot?: string; languageId: string };
  'lsp/revoke': { sessionId?: string; workspaceRoot?: string; languageId: string };
  'host/shutdown': Record<string, never>;
} & import('./types-automation.js').V019RequestParams &
  import('./types-collab.js').V0116RequestParams &
  import('./queue-gtd.js').QueueRequests &
  import('./project.js').ProjectRequests;

/** 本地协议传输的日志严重度。 */
export type WireLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

/** 本地协议传输的日志通道。 */
export type WireLogChannel = 'operation' | 'audit';

/** 本地协议传输的宿主进程标识。 */
export type WireLogProcess = 'cli' | 'daemon' | 'sdk' | 'main' | 'agent-host' | 'renderer';

/** 本地协议传输的日志安全标量字段值。 */
export type WireLogFieldValue = string | number | boolean | null;

/** `logs/query` 请求参数。 */
export interface WireLogQueryFilter {
  channel?: 'all' | WireLogChannel;
  minLevel?: WireLogLevel;
  domain?: string;
  sessionId?: string;
  keyword?: string;
  limit?: number;
}

/** `logs/query` 返回的单条脱敏日志记录。 */
export interface WireLogEvent {
  schemaVersion: 1;
  timestamp: string;
  level: WireLogLevel;
  channel: WireLogChannel;
  event: string;
  sessionId: string;
  domain?: string;
  process?: WireLogProcess;
  conversationId?: string;
  runId?: string;
  operationId?: string;
  toolUseId?: string;
  fields: Record<string, WireLogFieldValue>;
}

/** `logs/stats` 返回的磁盘分片与今日异常计数摘要。 */
export interface WireLogStats {
  logsBytes: number;
  auditBytes: number;
  logsFileCount: number;
  auditFileCount: number;
  todayWarnCount: number;
  todayErrorCount: number;
  auditEventCount: number;
}

/** 8 维上下文构成分类键。 */
export type WireContextCategoryKey =
  | 'system'
  | 'tools'
  | 'injections'
  | 'skills'
  | 'user'
  | 'thinking'
  | 'assistant'
  | 'toolResults';

/** `context/inspect` 返回的完整上下文探针只读 wire 形状。 */
export interface WireContextInspection {
  sessionId: string;
  isExternal: boolean;
  externalNote?: string;
  modelId: string;
  modelLabel: string;
  providerFamily: string;
  supportsVision: boolean;
  contextWindowTokens: number;
  compactionThresholdTokens: number;
  usedTokens: number;
  usageRatio: number;
  turnCount: number;
  stepCount: number;
  skillLoadCount: number;
  modelReplyCount: number;
  eventsSummary: {
    injections: number;
    compactions: number;
    prunes: number;
    modelSwitches: number;
  };
  ioSummary: {
    userPrompts: number;
    fileReads: number;
    fileWrites: number;
    shellCommands: number;
    toolCalls: number;
  };
  fleet: {
    currentAgent: {
      tokens: number;
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      cacheCreationTokens: number;
      cachedRatio: number;
      costFormatted: string;
      costsByCurrency?: { CNY?: number; USD?: number };
      costAvailable: boolean;
    };
    subagents: {
      agentId: string;
      sessionId?: string;
      label: string;
      role: string;
      kind: 'ephemeral' | 'detached';
      status: string;
      tokens: number;
      costFormatted: string;
      costsByCurrency?: { CNY?: number; USD?: number };
    }[];
    totalTokens: number;
    totalCostFormatted: string;
    totalCostsByCurrency?: { CNY?: number; USD?: number };
    costAvailable: boolean;
  };
  categories: {
    key: WireContextCategoryKey;
    tokens: number;
    ratio: number;
    itemCount: number;
  }[];
  toolSchemas: {
    name: string;
    source: string;
    tokens: number;
    descriptionPreview: string;
  }[];
  timing: {
    waitDurationMs: number;
    thinkingDurationMs: number;
    generationDurationMs: number;
    toolDurationMs: number;
    totalDurationMs: number;
    throughputTokPerSec: number | null;
  };
  stepTrends: {
    index: number;
    kind: 'step' | 'turn';
    label: string;
    totalTokens: number;
    deltaTokens: number;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    flags: ('injection' | 'compaction' | 'prune' | 'modelSwitch')[];
  }[];
  turnTrends: {
    index: number;
    kind: 'step' | 'turn';
    label: string;
    totalTokens: number;
    deltaTokens: number;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    flags: ('injection' | 'compaction' | 'prune' | 'modelSwitch')[];
  }[];
  browserItems: {
    id: string;
    sequence: number;
    category: WireContextCategoryKey;
    title: string;
    subtitle?: string;
    sourceTag?: string;
    tokens: number;
    shareRatio: number;
    pruned?: boolean;
    isNewInLatestTurn?: boolean;
    preview: string;
    attachment?: WireImageAttachment;
  }[];
}

/** wire 方法名为稳定白名单，不能把任意 Slash 命令转换成 RPC。 */
export type WireMethod = keyof RequestParams;

/** 请求由方法名判别参数；c:/s: 命名空间隔离双向待响应队列。 */
export type WireRequest = {
  [M in WireMethod]: {
    jsonrpc: '2.0';
    id: string;
    method: M;
    params: RequestParams[M];
  };
}[WireMethod];

/** 错误详情仅暴露稳定分类，禁止携带原始输入、凭证与堆栈。 */
export interface WireError {
  code: number;
  message: string;
  data?: { code: string };
}

/** id=null 仅表示无法关联的解析/无效请求错误，成功响应必须有字符串 id。 */
export type WireResponse =
  | { jsonrpc: '2.0'; id: string; result: JsonValue }
  | { jsonrpc: '2.0'; id: string | null; error: WireError };

/** 事件有效载荷逐项白名单；未知/私有事件不能推进客户端游标。 */
export interface EventPayloads {
  text_delta: { text: string };
  thinking_delta: { text: string; blockId?: string };
  tool_start: { toolId: string; toolName: string; target: string };
  tool_progress: {
    toolId: string;
    toolName: string;
    elapsedMs: number;
    outputBytes: number;
  };
  tool_finish: { toolId: string; result: string; isError: boolean; truncated: boolean };
  run_started: { clientOperationId: string };
  run_settled: { outcome: 'completed' | 'failed' | 'cancelled' };
  stream_reset: { step: number; attempt: number };
  retry_scheduled: {
    step: number;
    attempt: number;
    maxRetries: number;
    delayMs: number;
    nextRetryAt: number;
    category: string;
    message: string;
  };
  approval_closed: { approvalId: string };
  question_requested: WireQuestionRequest;
  question_resolved: { requestId: string; resolution: WireQuestionResolution };
  diagnostic: { code: string; message: string };
}

/** 序号仅在同一 instance/session/streamEpoch 内比较，不是跨进程全局时钟。 */
export type WireEvent = {
  [E in keyof EventPayloads]: {
    serverInstanceId: string;
    sessionId: string;
    streamEpoch: string;
    seq: number;
    runId?: string;
    type: E;
    payload: EventPayloads[E];
  };
}[keyof EventPayloads];

/** 事件 notification 包含本地会话流与外部代理会话流两类受控入口，payload 仍按 Schema 白名单校验。 */
export type WireNotification =
  | {
      jsonrpc: '2.0';
      method: 'session/event';
      params: WireEvent;
    }
  | { jsonrpc: '2.0'; method: 'external/event'; params: ExternalWireEvent }
  | {
      jsonrpc: '2.0';
      method: 'collaboration/updated';
      params: import('./types-collab.js').WireCollaborationUpdateEvent;
    };

/** 分帧器和客户端只消费已经过边界校验的消息。 */
export type WireMessage = WireRequest | WireResponse | WireNotification;

/** 校验失败以数据返回，避免边界异常意外落入宿主未处理异常路径。 */
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: WireError };
