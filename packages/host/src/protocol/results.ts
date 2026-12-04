import {
  APPROVAL_RESPONSE_SCHEMA,
  type EVENT_PAYLOAD_SCHEMAS,
  type REQUEST_SCHEMAS,
  type WireSchema,
} from './schema.js';
import type {
  EventPayloads,
  NegotiatedProtocol,
  PendingApproval,
  RequestParams,
  SessionControl,
  ValidationResult,
  WireEvent,
  WireMethod,
} from './types.js';
import { isJsonData, matchesSchema, validateEvent } from './validate.js';
import { DEFAULT_LIMITS } from './version.js';

/** 握手预算逐项为正整数，产品升级不能放宽客户端本地硬上限。 */
export type ProtocolLimits = { readonly [K in keyof typeof DEFAULT_LIMITS]: number };
/** 公开历史块只保留现有投影字段，不能携带 Provider 私有状态或工具原始参数。 */
export type PublicHistoryBlock = {
  kind: 'text' | 'thinking' | 'tool_result' | 'tool_use';
  text: string;
};
/** 可重建展示消息；不承担 canonical 存储或授权恢复职责。 */
export type PublicHistoryMessage = {
  id: string;
  role: string;
  state: string;
  blocks: PublicHistoryBlock[];
};
/** 快照身份和水位；观察者 controlEpoch 为空，空流 seq 为零。 */
export type SnapshotMetadata = {
  sessionId: string;
  streamEpoch: string;
  controlEpoch: string;
  serverInstanceId: string;
  seq: number;
  conversationId: string;
  runId: string | null;
  pendingApprovals: PendingApproval[];
  openSessions: number;
  maxOpenSessions: number;
};
/** 后续页只含字符串片段与游标，不能单独解析为完整正文。 */
export type SnapshotPage = { chunk: string; cursor: string | null };
/** 首块沿用 wire 1.0 的元数据加分块形状。 */
export type WireSnapshot = SnapshotMetadata & SnapshotPage;
/** 完整逻辑正文仍来自 canonical 公开投影及同水位的活动事件。 */
export type SnapshotBody = { history: PublicHistoryMessage[]; live: WireEvent[] };
/** Node 客户端完成重组后的结果；保留原有空 chunk 和 null cursor 以兼容正常调用。 */
export type ClientSnapshot = SnapshotMetadata & SnapshotBody & { chunk: ''; cursor: null };
/** 每个方法的成功结果；snapshot 的参数相关变体由 WireResult 进一步收窄。 */
export interface RequestResults {
  initialize: NegotiatedProtocol & {
    serverInstanceId: string;
    clientId: string;
    limits: ProtocolLimits;
  };
  ping: { alive: true; serverInstanceId: string };
  'session/list': {
    items: {
      conversationId: string;
      title: string;
      delegation?: import('./types.js').WireSessionDelegation;
    }[];
    cursor: string | null;
  };
  'session/create': {
    sessionId: string;
    conversationId: string;
    worktree?: import('./types.js').WireWorktreeSummary;
  };
  'session/open': {
    sessionId: string;
    conversationId: string;
    worktree?: import('./types.js').WireWorktreeSummary;
  };
  'session/attach': WireSnapshot;
  'session/snapshot': WireSnapshot | SnapshotPage;
  'session/detach': { detached: true };
  'session/close': { closed: true };
  'run/start': { runId: string; accepted: true };
  'media/stageBlob':
    | import('./types.js').WireImageAttachment
    | import('./types.js').WireStageBlobProgress;
  'media/readBlob': {
    dataUrl: string | null;
    totalLength?: number;
    nextOffset?: number | null;
  };
  'run/cancel': { cancellationRequested: true };
  'run/answerQuestion': { resolved: true };
  'approval/request': { choice: import('./types.js').ApprovalChoice };
  'reference/candidates': { items: import('./types.js').WireReferenceCandidateItem[] };
  'reference/search': { hits: import('./types.js').WireReferenceSearchHit[] };
  'reference/read': {
    sessionId: string;
    title?: string;
    branchId: string;
    records: import('./types.js').WireReferenceRecord[];
    partial?: string;
  };
  'checkpoint/list': { items: import('./types.js').WireCheckpointItem[] };
  'checkpoint/diff': {
    available: boolean;
    additions: number;
    deletions: number;
    truncated: boolean;
    files: import('./types.js').WireFileDiff[];
  };
  'checkpoint/restore': {
    status: 'restored' | 'conflict' | 'noop';
    restoredFiles: string[];
    deletedFiles: string[];
    conflicts: string[];
  };
  'worktree/list': { items: import('./types.js').WireWorktreeSummary[] };
  'worktree/create': import('./types.js').WireWorktreeSummary;
  'worktree/status': import('./types.js').WireWorktreeStatus;
  'worktree/diff': {
    id: string;
    branch: string;
    baseCommit: string;
    headCommit: string;
    additions: number;
    deletions: number;
    truncated: boolean;
    files: import('./types.js').WireFileDiff[];
  };
  'worktree/previewMerge': import('./types.js').WireMergePreview;
  'worktree/applyMerge': {
    status: 'merged' | 'conflict';
    mergedCommit: string | null;
    targetBranch: string | null;
    conflictedFiles: string[];
  };
  'worktree/remove': {
    removed: boolean;
    reason: 'dirty' | 'unmerged_commits' | 'at_risk_ignored_files' | null;
    details: string[];
  };
  'watch/list': { items: import('./types.js').WatchWireItem[] };
  'watch/cancel': { cancelled: true };
  'evidence/read': import('./types.js').EvidenceWire;
  'context/inspect': import('./types.js').WireContextInspection;
  'external/harnesses': {
    harnesses: import('./types.js').ExternalHarnessWireItem[];
    templates: import('./types.js').ExternalTemplateWireItem[];
  };
  'external/harnessSave': { harnesses: import('./types.js').ExternalHarnessWireItem[] };
  'external/harnessReset': { harnesses: import('./types.js').ExternalHarnessWireItem[] };
  'external/harnessToggle': { harnesses: import('./types.js').ExternalHarnessWireItem[] };
  'external/harnessDelete': { harnesses: import('./types.js').ExternalHarnessWireItem[] };
  'external/harnessTest': import('./types.js').ExternalProbeWire;
  'external/list': { items: import('./types.js').ExternalSessionWireItem[] };
  'external/open': import('./types.js').ExternalSnapshotWire;
  'external/attach': import('./types.js').ExternalSnapshotWire;
  'external/detach': { detached: true };
  'external/snapshot': import('./types.js').ExternalSnapshotWire;
  'external/prompt': import('./types.js').ExternalSnapshotWire;
  'external/approve': { resolved: true };
  'external/cancel': { cancellationRequested: true };
  'external/close': { closed: true };
  'external/delete': { deleted: boolean };
  'logs/query': { items: import('./types.js').WireLogEvent[] };
  'logs/stats': import('./types.js').WireLogStats;
  'permissions/list': import('./types.js').WirePermissionRulesSnapshot;
  'permissions/upsert': import('./types.js').WirePermissionRulesSnapshot;
  'permissions/remove': import('./types.js').WirePermissionRulesSnapshot;
  'permissions/approveProject': import('./types.js').WirePermissionRulesSnapshot;
  'hooks/list': import('./types.js').WireHooksSnapshot;
  'hooks/toggle': import('./types.js').WireHooksSnapshot;
  'hooks/approveProject': import('./types.js').WireHooksSnapshot;
  'plugins/list': import('./types.js').WirePluginsSnapshot;
  'plugins/toggle': import('./types.js').WirePluginsSnapshot;
  'plugins/approveProject': import('./types.js').WirePluginsSnapshot;
  'agents/list': import('./types.js').WireAgentsSnapshot;
  'agents/inspect': import('./types.js').WireAgentInspect;
  'agents/importScan': import('./types.js').WireAgentImportScan;
  'agents/importRun': import('./types.js').WireAgentImportResult;
  'memory/state': import('./types.js').WireMemoryState;
  'memory/write': import('./types.js').WireMemoryWriteResult;
  'insights/snapshot': import('./types.js').WireInsightsSnapshot;
  'insights/rebuild': import('./types.js').WireInsightsSnapshot;
  'lsp/status': import('./types.js').WireLspSnapshot;
  'lsp/approve': import('./types.js').WireLspSnapshot;
  'lsp/revoke': import('./types.js').WireLspSnapshot;
  'host/shutdown': { stopped: true };
}
/** 根据原请求参数区分首块与续块，不能只凭方法或响应形状判断。 */
export type WireResult<
  M extends WireMethod,
  P extends RequestParams[M] = RequestParams[M],
> = M extends 'session/snapshot' ? SnapshotResult<P, WireSnapshot> : RequestResults[M];
type SnapshotResult<P, First> = P extends { cursor: string }
  ? SnapshotPage
  : 'cursor' extends keyof P
    ? P extends { cursor?: undefined }
      ? First
      : First | SnapshotPage
    : First;
/** 首块由 Node 客户端重组，显式 cursor 只返回原始续块。 */
export type ClientResult<
  M extends WireMethod,
  P extends RequestParams[M],
> = M extends 'session/attach'
  ? ClientSnapshot
  : M extends 'session/snapshot'
    ? SnapshotResult<P, ClientSnapshot>
    : RequestResults[M];

const text = { type: 'string' } as const;
const id = { type: 'string', minLength: 1, maxLength: 256 } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const positive = { ...integer, minimum: 1 } as const;
const nil = { type: 'null' } as const;
const nullable = <const S extends WireSchema>(schema: S) => ({ anyOf: [schema, nil] as const });
const array = <const S extends WireSchema>(items: S) => ({
  type: 'array' as const,
  items,
  maxItems: 100_000,
});
const object = <
  const P extends Record<string, WireSchema>,
  const O extends readonly (keyof P & string)[] = readonly [],
>(
  properties: P,
  optional?: O,
) => ({
  type: 'object' as const,
  properties,
  required: Object.keys(properties).filter((key) => !optional?.includes(key)) as Exclude<
    keyof P,
    O[number]
  >[],
  additionalProperties: false as const,
});
const yes = { type: 'boolean', enum: [true] } as const;
const pending = object({ approvalId: id, toolName: id, target: text, expiresAt: integer });
/** 自定义代理诊断与摘要；与 `WireCustomAgent` 逐字段对齐，正文与路径绝不进入列表。 */
const agentDiagnostic = object({
  code: id,
  level: { type: 'string', enum: ['warn', 'error'] },
  message: text,
});
const agentSummary = object(
  {
    name: id,
    description: text,
    mode: { type: 'string', enum: ['subagent', 'primary', 'all'] },
    role: id,
    model: text,
    effort: text,
    tools: array(text),
    disallowedTools: array(text),
    skills: array(text),
    scope: { type: 'string', enum: ['project', 'global'] },
    origin: { type: 'string', enum: ['kapibala', 'agents', 'plugin'] },
    available: { type: 'boolean' },
    unavailableReason: text,
    diagnostics: array(agentDiagnostic),
  },
  ['model', 'effort', 'tools', 'disallowedTools', 'skills', 'unavailableReason'],
);
const metadata = {
  sessionId: id,
  streamEpoch: id,
  controlEpoch: { ...text, maxLength: 256 },
  serverInstanceId: id,
  seq: integer,
  conversationId: id,
  runId: nullable(id),
  pendingApprovals: array(pending),
  openSessions: positive,
  maxOpenSessions: positive,
} as const;
const page = { chunk: text, cursor: nullable(id) } as const;
/** 监视项与 wire 类型逐字段对齐：可选事实统一用 null 表达，避免 optional 与 Schema 结构不一致。 */
const watchItem = object({
  watchId: id,
  kind: { type: 'string', enum: ['file_change', 'port_ready', 'process_exit'] },
  target: text,
  state: {
    type: 'string',
    enum: ['armed', 'fired', 'timeout', 'cancelled', 'orphaned'],
  },
  armedAt: integer,
  deadlineAt: integer,
  closedAt: nullable(integer),
  detail: nullable(text),
});
const limits = object(
  Object.fromEntries(Object.keys(DEFAULT_LIMITS).map((key) => [key, positive])) as {
    [K in keyof ProtocolLimits]: typeof positive;
  },
);
/** 会话看板：可空事实统一用 null，避免 optional 让「缺失」与「0」在 wire 上不可区分。 */
const evidenceChange = object({
  path: text,
  callId: id,
  status: { type: 'string', enum: ['recorded', 'truncated', 'missing'] },
  additions: nullable(integer),
  deletions: nullable(integer),
});
const evidenceReference = object({
  sessionId: id,
  recordId: id,
  role: { type: 'string', enum: ['user', 'assistant', 'branch_summary'] },
  timestamp: integer,
  title: nullable(text),
});
const evidenceMcp = object({ server: text, calls: integer, failed: integer });
const evidenceDelegation = object({
  sessionId: id,
  title: text,
  taskName: text,
  state: { type: 'string', enum: ['running', 'ended', 'finished', 'idle', 'archived'] },
  summary: nullable(text),
  lastActivityAt: integer,
});
const evidence = object({
  summary: object({
    additions: integer,
    deletions: integer,
    truncatedFiles: integer,
    missingFiles: integer,
    references: integer,
    mcpCalls: integer,
    mcpFailures: integer,
    runningDelegations: integer,
  }),
  changes: array(evidenceChange),
  references: array(evidenceReference),
  mcp: array(evidenceMcp),
  delegations: array(evidenceDelegation),
});

const bool = { type: 'boolean' } as const;
const externalTransport = {
  type: 'string',
  enum: ['acp', 'claude-cli', 'codex-app-server', 'pi-rpc'],
} as const;
const externalStatus = {
  type: 'string',
  enum: ['starting', 'idle', 'running', 'waiting_approval', 'cancelling', 'ended', 'failed'],
} as const;
const externalProbe = object({
  available: bool,
  status: {
    type: 'string',
    enum: [
      'ready',
      'auth_unverified',
      'needs_login',
      'not_installed',
      'invalid_shim',
      'handshake_failed',
    ],
  },
  agentName: nullable(text),
  version: nullable(text),
  loadSupported: bool,
  reason: nullable(text),
  loginHint: nullable(text),
  installHint: nullable(text),
});
const externalHarnessItem = object({
  id,
  name: text,
  transport: externalTransport,
  command: text,
  args: array(text),
  envFrom: array(id),
  builtin: bool,
  registryId: nullable(id),
  hasOverride: bool,
  enabled: bool,
  probe: nullable(externalProbe),
});
const externalTemplateItem = object({
  registryId: id,
  name: text,
  description: text,
  command: text,
  args: array(text),
  envFrom: array(id),
  installHint: text,
  loginHint: nullable(text),
  website: nullable(text),
});
const worktreeSummary = object(
  {
    id,
    projectRoot: text,
    worktreePath: text,
    branch: text,
    baseRef: text,
    baseCommit: id,
    createdAt: integer,
    missing: bool,
  },
  ['missing'],
);
const diffSummaryWire = object({
  additions: integer,
  deletions: integer,
});
const fileDiffStatus = {
  type: 'string',
  enum: ['added', 'modified', 'deleted', 'renamed'],
} as const;
const wireFileDiffItem = object({
  path: text,
  status: fileDiffStatus,
  originalPath: nullable(text),
  additions: integer,
  deletions: integer,
  binary: bool,
  patch: text,
  truncated: bool,
});
const wireCheckpointItem = object({
  ordinal: integer,
  createdAt: integer,
  startTree: id,
  endTree: id,
  additions: integer,
  deletions: integer,
  changedFilesCount: integer,
  label: nullable(text),
});
const wireWorktreeChangedFile = object({
  path: text,
  status: fileDiffStatus,
  oldPath: nullable(text),
  additions: integer,
  deletions: integer,
  binary: bool,
});
const wireWorktreeStatus = object({
  id,
  projectRoot: text,
  worktreePath: text,
  branch: text,
  baseRef: text,
  baseCommit: id,
  headCommit: nullable(id),
  exists: bool,
  linkVerified: bool,
  dirty: bool,
  untrackedCount: integer,
  aheadCount: integer,
  behindCount: integer,
  additions: integer,
  deletions: integer,
  changedFiles: array(wireWorktreeChangedFile),
});
const wireMergePreview = object({
  worktreeId: id,
  branch: text,
  baseRef: text,
  aheadCount: integer,
  behindCount: integer,
  worktreeDirty: bool,
  mainDirty: bool,
  canApply: bool,
  blockingReason: nullable(text),
  additions: integer,
  deletions: integer,
  previewToken: id,
  changedFiles: array(
    object({
      path: text,
      status: fileDiffStatus,
      additions: integer,
      deletions: integer,
    }),
  ),
});

const externalSessionItem = object(
  {
    id,
    harnessId: id,
    harnessName: text,
    transport: externalTransport,
    workspaceRoot: text,
    title: text,
    status: externalStatus,
    resumable: bool,
    canContinue: bool,
    hasArchive: bool,
    pendingApprovalCount: integer,
    modelLabel: nullable(text),
    modeLabel: nullable(text),
    createdAt: integer,
    updatedAt: integer,
    lastError: nullable(text),
    worktree: worktreeSummary,
    diffSummary: diffSummaryWire,
  },
  ['worktree', 'diffSummary'],
);
const externalApprovalItem = object({
  approvalId: id,
  sessionId: id,
  toolCallId: id,
  toolTitle: text,
  target: nullable(text),
  warning: nullable(text),
  options: array(object({ optionId: id, label: text, kind: text })),
  expiresAt: integer,
});
const externalTool = object({
  callId: id,
  name: text,
  displayName: text,
  invocation: text,
  verb: nullable(text),
  chip: nullable(text),
  mono: bool,
  input: text,
  status: { type: 'string', enum: ['running', 'succeeded', 'failed', 'interrupted'] },
  result: nullable(text),
});
const externalBlock = object({
  id: text,
  kind: { type: 'string', enum: ['text', 'thinking', 'tool'] },
  text,
  state: { type: 'string', enum: ['streaming', 'completed', 'interrupted'] },
  revision: integer,
  tool: nullable(externalTool),
});
const externalMessage = object({
  id: text,
  role: { type: 'string', enum: ['user', 'assistant', 'system', 'tool'] },
  state: { type: 'string', enum: ['streaming', 'completed', 'interrupted'] },
  persisted: bool,
  blocks: array(externalBlock),
  usage: nullable(
    object({
      promptTokens: integer,
      completionTokens: integer,
      totalTokens: integer,
    }),
  ),
});
const externalSnapshot = object(
  {
    session: externalSessionItem,
    sequence: integer,
    truncatedArchive: bool,
    messages: array(externalMessage),
    approvals: array(externalApprovalItem),
    plan: nullable(
      object({
        items: array(
          object({
            id: text,
            title: text,
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed', 'cancelled'],
            },
          }),
        ),
        updatedAt: nullable(integer),
        revision: integer,
      }),
    ),
    notices: array(
      object({
        id: text,
        level: { type: 'string', enum: ['info', 'warning', 'error'] },
        text,
      }),
    ),
    worktree: worktreeSummary,
    diffSummary: diffSummaryWire,
  },
  ['worktree', 'diffSummary'],
);
/** `external/event` 通知载荷白名单 Schema。 */
export const EXTERNAL_EVENT_SCHEMA = object({
  sessionId: id,
  sequence: integer,
  snapshot: externalSnapshot,
});

const sessionDelegation = object({ parentSessionId: id, parentTitle: text, taskName: text }, [
  'parentTitle',
]);
const referenceRole = {
  type: 'string',
  enum: ['user', 'assistant', 'branch_summary'],
} as const;
const referenceCandidateItem = object(
  {
    sessionId: id,
    title: text,
    lastActivityAt: integer,
    messageCount: integer,
    isDelegation: bool,
  },
  ['isDelegation'],
);
const referenceSearchHit = object({
  sessionId: id,
  title: text,
  recordId: id,
  branchId: id,
  role: referenceRole,
  snippet: text,
  timestamp: integer,
});
const referenceRecordItem = object({
  recordId: id,
  role: referenceRole,
  branchId: id,
  timestamp: integer,
  text,
  truncated: bool,
});

/** 语言服务器状态；`lastFailure` 只允许安全短码。 */
const lspSnapshotSchema = object({
  projectRootDigest: id,
  enabled: bool,
  servers: array(
    object(
      {
        languageId: id,
        command: id,
        digest: id,
        available: bool,
        approved: bool,
        consecutiveFailures: integer,
        disabled: bool,
        lastFailure: id,
      },
      ['lastFailure'],
    ),
  ),
});

/** 结果变体目录保留现有 wire 字段，首块和续块不能互相代替。 */
export const RESULT_SCHEMAS = {
  initialize: object({
    protocolVersion: integer,
    capabilities: array(id),
    serverInstanceId: id,
    clientId: id,
    limits,
  }),
  ping: object({ alive: yes, serverInstanceId: id }),
  'session/list': object({
    items: array(
      object({ conversationId: id, title: text, delegation: sessionDelegation }, ['delegation']),
    ),
    cursor: nullable(id),
  }),
  'session/create': object({ sessionId: id, conversationId: id, worktree: worktreeSummary }, [
    'worktree',
  ]),
  'session/open': object({ sessionId: id, conversationId: id, worktree: worktreeSummary }, [
    'worktree',
  ]),
  'snapshot:first': object({ ...metadata, ...page }),
  'snapshot:page': object(page),
  'session/detach': object({ detached: yes }),
  'session/close': object({ closed: yes }),
  'run/start': object({ runId: id, accepted: yes }),
  'media/stageBlob': {
    anyOf: [
      object(
        {
          blobSha256: { type: 'string', minLength: 64, maxLength: 64 },
          mediaType: {
            type: 'string',
            enum: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
          },
          byteLength: positive,
          width: positive,
          height: positive,
          name: text,
          sourcePath: text,
        },
        ['width', 'height', 'name', 'sourcePath'],
      ),
      object({
        staged: { type: 'boolean', enum: [false] },
        uploadId: id,
        receivedChunks: positive,
        totalChunks: positive,
      }),
    ],
  },
  'media/readBlob': object(
    {
      dataUrl: nullable(text),
      totalLength: integer,
      nextOffset: nullable(integer),
    },
    ['totalLength', 'nextOffset'],
  ),
  'run/cancel': object({ cancellationRequested: yes }),
  'run/answerQuestion': object({ resolved: yes }),
  'approval/request': APPROVAL_RESPONSE_SCHEMA,
  'reference/candidates': object({ items: array(referenceCandidateItem) }),
  'reference/search': object({ hits: array(referenceSearchHit) }),
  'reference/read': object(
    {
      sessionId: id,
      title: text,
      branchId: id,
      records: array(referenceRecordItem),
      partial: text,
    },
    ['title', 'partial'],
  ),
  'checkpoint/list': object({ items: array(wireCheckpointItem) }),
  'checkpoint/diff': object({
    available: bool,
    additions: integer,
    deletions: integer,
    truncated: bool,
    files: array(wireFileDiffItem),
  }),
  'checkpoint/restore': object({
    status: { type: 'string', enum: ['restored', 'conflict', 'noop'] },
    restoredFiles: array(text),
    deletedFiles: array(text),
    conflicts: array(text),
  }),
  'worktree/list': object({ items: array(worktreeSummary) }),
  'worktree/create': worktreeSummary,
  'worktree/status': wireWorktreeStatus,
  'worktree/diff': object({
    id,
    branch: text,
    baseCommit: id,
    headCommit: id,
    additions: integer,
    deletions: integer,
    truncated: bool,
    files: array(wireFileDiffItem),
  }),
  'worktree/previewMerge': wireMergePreview,
  'worktree/applyMerge': object({
    status: { type: 'string', enum: ['merged', 'conflict'] },
    mergedCommit: nullable(id),
    targetBranch: nullable(text),
    conflictedFiles: array(text),
  }),
  'worktree/remove': object({
    removed: bool,
    reason: nullable({
      type: 'string',
      enum: ['dirty', 'unmerged_commits', 'at_risk_ignored_files'],
    }),
    details: array(text),
  }),
  'watch/list': object({ items: array(watchItem) }),
  'watch/cancel': object({ cancelled: yes }),
  'evidence/read': evidence,
  'external/harnesses': object({
    harnesses: array(externalHarnessItem),
    templates: array(externalTemplateItem),
  }),
  'external/harnessList': object({ harnesses: array(externalHarnessItem) }),
  'external/harnessTest': externalProbe,
  'external/list': object({ items: array(externalSessionItem) }),
  'external/snapshot': externalSnapshot,
  'external/detach': object({ detached: yes }),
  'external/approve': object({ resolved: yes }),
  'external/cancel': object({ cancellationRequested: yes }),
  'external/close': object({ closed: yes }),
  'external/delete': object({ deleted: bool }),
  'logs/query': object({
    items: array(
      object(
        {
          schemaVersion: { type: 'integer', enum: [1] },
          timestamp: text,
          level: { type: 'string', enum: ['trace', 'debug', 'info', 'warn', 'error'] },
          channel: { type: 'string', enum: ['operation', 'audit'] },
          event: text,
          sessionId: text,
          domain: id,
          process: {
            type: 'string',
            enum: ['cli', 'daemon', 'sdk', 'main', 'agent-host', 'renderer'],
          },
          conversationId: id,
          runId: id,
          operationId: id,
          toolUseId: id,
          fields: {
            type: 'object',
            additionalProperties: {
              anyOf: [text, { type: 'number' }, bool, nil],
            },
          },
        },
        ['domain', 'process', 'conversationId', 'runId', 'operationId', 'toolUseId'],
      ),
    ),
  }),
  'logs/stats': object({
    logsBytes: integer,
    auditBytes: integer,
    logsFileCount: integer,
    auditFileCount: integer,
    todayWarnCount: integer,
    todayErrorCount: integer,
    auditEventCount: integer,
  }),
  'context/inspect': (() => {
    const num = { type: 'number' } as const;
    const signedInt = {
      type: 'integer',
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    } as const;
    const catKey = {
      type: 'string',
      enum: [
        'system',
        'tools',
        'injections',
        'skills',
        'user',
        'thinking',
        'assistant',
        'toolResults',
      ],
    } as const;
    const currencyLedger = object({ CNY: num, USD: num }, ['CNY', 'USD']);
    const trendPoint = object({
      index: integer,
      kind: { type: 'string', enum: ['step', 'turn'] },
      label: text,
      totalTokens: integer,
      deltaTokens: signedInt,
      promptTokens: integer,
      completionTokens: integer,
      cachedTokens: integer,
      flags: array({
        type: 'string',
        enum: ['injection', 'compaction', 'prune', 'modelSwitch'],
      }),
    });
    return object(
      {
        sessionId: id,
        isExternal: bool,
        externalNote: text,
        modelId: text,
        modelLabel: text,
        providerFamily: text,
        supportsVision: bool,
        contextWindowTokens: integer,
        compactionThresholdTokens: integer,
        usedTokens: integer,
        usageRatio: num,
        turnCount: integer,
        stepCount: integer,
        skillLoadCount: integer,
        modelReplyCount: integer,
        eventsSummary: object({
          injections: integer,
          compactions: integer,
          prunes: integer,
          modelSwitches: integer,
        }),
        ioSummary: object({
          userPrompts: integer,
          fileReads: integer,
          fileWrites: integer,
          shellCommands: integer,
          toolCalls: integer,
        }),
        fleet: object(
          {
            currentAgent: object(
              {
                tokens: integer,
                promptTokens: integer,
                completionTokens: integer,
                cachedTokens: integer,
                cacheCreationTokens: integer,
                cachedRatio: num,
                costFormatted: text,
                costsByCurrency: currencyLedger,
                costAvailable: bool,
              },
              ['costsByCurrency'],
            ),
            subagents: array(
              object(
                {
                  agentId: text,
                  sessionId: id,
                  label: text,
                  role: text,
                  kind: { type: 'string', enum: ['ephemeral', 'detached'] },
                  status: text,
                  tokens: integer,
                  costFormatted: text,
                  costsByCurrency: currencyLedger,
                },
                ['sessionId', 'costsByCurrency'],
              ),
            ),
            totalTokens: integer,
            totalCostFormatted: text,
            totalCostsByCurrency: currencyLedger,
            costAvailable: bool,
          },
          ['totalCostsByCurrency'],
        ),
        categories: array(
          object({
            key: catKey,
            tokens: integer,
            ratio: num,
            itemCount: integer,
          }),
        ),
        toolSchemas: array(
          object({
            name: text,
            source: text,
            tokens: integer,
            descriptionPreview: text,
          }),
        ),
        timing: object({
          waitDurationMs: num,
          thinkingDurationMs: num,
          generationDurationMs: num,
          toolDurationMs: num,
          totalDurationMs: num,
          throughputTokPerSec: nullable(num),
        }),
        stepTrends: array(trendPoint),
        turnTrends: array(trendPoint),
        browserItems: array(
          object(
            {
              id: text,
              sequence: integer,
              category: catKey,
              title: text,
              subtitle: text,
              sourceTag: text,
              tokens: integer,
              shareRatio: num,
              pruned: bool,
              isNewInLatestTurn: bool,
              preview: text,
              attachment: object(
                {
                  blobSha256: { type: 'string', minLength: 64, maxLength: 64 },
                  mediaType: {
                    type: 'string',
                    enum: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
                  },
                  byteLength: positive,
                  width: positive,
                  height: positive,
                  name: text,
                  sourcePath: text,
                },
                ['width', 'height', 'name', 'sourcePath'],
              ),
            },
            ['subtitle', 'sourceTag', 'pruned', 'isNewInLatestTurn', 'attachment'],
          ),
        ),
      },
      ['externalNote'],
    );
  })(),
  'permissions/snapshot': (() => {
    const scope = { type: 'string', enum: ['session', 'project', 'global'] } as const;
    const effect = { type: 'string', enum: ['allow', 'deny'] } as const;
    const riskClass = {
      type: 'string',
      enum: ['read', 'workspace-write', 'vcs-write', 'network', 'destructive', 'escape', 'unknown'],
    } as const;
    const bool = { type: 'boolean' } as const;
    const rule = object(
      {
        id,
        scope,
        action: id,
        resource: text,
        effect,
        maxClass: riskClass,
        createdAt: integer,
        note: text,
      },
      ['createdAt', 'note'],
    );
    return object({
      globalRules: array(rule),
      projectRules: array(rule),
      sessionRules: array(rule),
      projectStatus: object(
        {
          exists: bool,
          trusted: bool,
          approved: bool,
          currentSha256: text,
          approvedSha256: text,
          strippedHighRiskCount: integer,
          rules: array(rule),
        },
        ['currentSha256', 'approvedSha256'],
      ),
    });
  })(),
  'hooks/snapshot': (() => {
    const scope = { type: 'string', enum: ['global', 'project'] } as const;
    const event = {
      type: 'string',
      enum: ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
    } as const;
    const bool = { type: 'boolean' } as const;
    const entry = object(
      {
        id,
        scope,
        event,
        command: text,
        matcher: text,
        timeoutMs: positive,
        enabled: bool,
        active: bool,
        description: text,
      },
      ['matcher', 'description'],
    );
    return object({
      globalHooks: array(entry),
      projectHooks: array(entry),
      projectStatus: object(
        {
          exists: bool,
          trusted: bool,
          approved: bool,
          pendingApproval: bool,
          currentSha256: text,
          approvedSha256: text,
          invalidCount: integer,
          hooks: array(entry),
        },
        ['currentSha256', 'approvedSha256'],
      ),
    });
  })(),
  'plugins/snapshot': (() => {
    const bool = { type: 'boolean' } as const;
    const provenance = object(
      {
        scope: { type: 'string', enum: ['project', 'global'] },
        origin: { type: 'string', enum: ['kapibala', 'agents', 'plugin'] },
        resourceId: text,
        sourcePath: text,
      },
      ['resourceId', 'sourcePath'],
    );
    const diag = object(
      {
        severity: { type: 'string', enum: ['info', 'warn', 'error'] },
        code: id,
        pluginId: text,
        message: text,
        pathDigest: text,
      },
      ['pluginId', 'pathDigest'],
    );
    const summary = object(
      {
        id,
        name: text,
        version: text,
        description: text,
        author: text,
        provenance,
        digest: text,
        enabled: bool,
        trusted: bool,
        approved: bool,
        active: bool,
        skillCount: integer,
        agentCount: integer,
        mcpCount: integer,
        strippedExecutableFields: array(text),
        diagnostics: array(diag),
      },
      ['version', 'description', 'author'],
    );
    return object({
      projectTrusted: bool,
      summaries: array(summary),
      diagnostics: array(diag),
    });
  })(),
  'host/shutdown': object({ stopped: yes }),
  'agents/list': object({
    projectTrusted: { type: 'boolean' },
    agents: array(agentSummary),
    diagnostics: array(agentDiagnostic),
  }),
  'agents/inspect': object(
    {
      agent: agentSummary,
      instructionsPreview: text,
    },
    ['instructionsPreview'],
  ),
  'agents/importScan': object({
    scope: { type: 'string', enum: ['global', 'project'] },
    candidates: array(
      object(
        {
          harness: id,
          name: id,
          description: text,
          mode: text,
          origin: { type: 'string', enum: ['global', 'project'] },
          files: integer,
          bytes: integer,
          strippedFields: array(text),
          conflict: { type: 'string', enum: ['none', 'exists'] },
          sourceDigest: id,
          unpublished: text,
        },
        ['unpublished'],
      ),
    ),
    diagnostics: array(agentDiagnostic),
    partial: { type: 'boolean' },
  }),
  'agents/importRun': object({
    scope: { type: 'string', enum: ['global', 'project'] },
    items: array(
      object(
        {
          harness: id,
          name: id,
          status: text,
          message: text,
          strippedFields: array(text),
        },
        ['message', 'strippedFields'],
      ),
    ),
    imported: integer,
    unchanged: integer,
    skippedConflict: integer,
    skippedLimit: integer,
    failed: integer,
  }),
  'memory/state': object({
    path: id,
    content: text,
    bytes: integer,
    lines: integer,
    truncated: bool,
    exists: bool,
    maxLines: integer,
    maxBytes: integer,
    files: array(object({ path: id, bytes: integer, lines: integer })),
  }),
  'memory/write': object({
    path: id,
    bytes: integer,
    lines: integer,
    deleted: bool,
  }),
  'insights/snapshot': object({
    days: integer,
    from: text,
    to: text,
    heatmap: array(
      object({
        date: text,
        tokens: integer,
        costMicrosByCurrency: { type: 'object', additionalProperties: integer },
        sessions: integer,
      }),
    ),
    totals: object({
      tokens: integer,
      promptTokens: integer,
      completionTokens: integer,
      sessions: integer,
      subagents: integer,
    }),
    cacheHitRate: { type: 'number', minimum: 0, maximum: 1 },
    costMicrosByCurrency: { type: 'object', additionalProperties: integer },
    models: array(object({ modelId: text, tokens: integer, calls: integer })),
    tools: array(
      object({
        name: text,
        calls: integer,
        successes: integer,
        successRate: { type: 'number', minimum: 0, maximum: 1 },
      }),
    ),
    rebuiltAt: integer,
  }),
  'insights/rebuild': object({
    days: integer,
    from: text,
    to: text,
    heatmap: array(
      object({
        date: text,
        tokens: integer,
        costMicrosByCurrency: { type: 'object', additionalProperties: integer },
        sessions: integer,
      }),
    ),
    totals: object({
      tokens: integer,
      promptTokens: integer,
      completionTokens: integer,
      sessions: integer,
      subagents: integer,
    }),
    cacheHitRate: { type: 'number', minimum: 0, maximum: 1 },
    costMicrosByCurrency: { type: 'object', additionalProperties: integer },
    models: array(object({ modelId: text, tokens: integer, calls: integer })),
    tools: array(
      object({
        name: text,
        calls: integer,
        successes: integer,
        successRate: { type: 'number', minimum: 0, maximum: 1 },
      }),
    ),
    rebuiltAt: integer,
  }),
  'lsp/status': lspSnapshotSchema,
  'lsp/approve': lspSnapshotSchema,
  'lsp/revoke': lspSnapshotSchema,
} as const satisfies Record<string, WireSchema>;
const fixed =
  <const K extends keyof typeof RESULT_SCHEMAS>(key: K) =>
  (_params: unknown) =>
    key;
/** 方法覆盖和 snapshot 变体选择的唯一目录；类型推导与运行校验共用它。 */
export const RESULT_SELECTORS = {
  initialize: fixed('initialize'),
  ping: fixed('ping'),
  'session/list': fixed('session/list'),
  'session/create': fixed('session/create'),
  'session/open': fixed('session/open'),
  'session/attach': fixed('snapshot:first'),
  'session/snapshot': (params: RequestParams['session/snapshot']) =>
    params.cursor === undefined ? ('snapshot:first' as const) : ('snapshot:page' as const),
  'session/detach': fixed('session/detach'),
  'session/close': fixed('session/close'),
  'run/start': fixed('run/start'),
  'media/stageBlob': fixed('media/stageBlob'),
  'media/readBlob': fixed('media/readBlob'),
  'run/cancel': fixed('run/cancel'),
  'run/answerQuestion': fixed('run/answerQuestion'),
  'approval/request': fixed('approval/request'),
  'reference/candidates': fixed('reference/candidates'),
  'reference/search': fixed('reference/search'),
  'reference/read': fixed('reference/read'),
  'checkpoint/list': fixed('checkpoint/list'),
  'checkpoint/diff': fixed('checkpoint/diff'),
  'checkpoint/restore': fixed('checkpoint/restore'),
  'worktree/list': fixed('worktree/list'),
  'worktree/create': fixed('worktree/create'),
  'worktree/status': fixed('worktree/status'),
  'worktree/diff': fixed('worktree/diff'),
  'worktree/previewMerge': fixed('worktree/previewMerge'),
  'worktree/applyMerge': fixed('worktree/applyMerge'),
  'worktree/remove': fixed('worktree/remove'),
  'watch/list': fixed('watch/list'),
  'watch/cancel': fixed('watch/cancel'),
  'evidence/read': fixed('evidence/read'),
  'context/inspect': fixed('context/inspect'),
  'external/harnesses': fixed('external/harnesses'),
  'external/harnessSave': fixed('external/harnessList'),
  'external/harnessReset': fixed('external/harnessList'),
  'external/harnessToggle': fixed('external/harnessList'),
  'external/harnessDelete': fixed('external/harnessList'),
  'external/harnessTest': fixed('external/harnessTest'),
  'external/list': fixed('external/list'),
  'external/open': fixed('external/snapshot'),
  'external/attach': fixed('external/snapshot'),
  'external/detach': fixed('external/detach'),
  'external/snapshot': fixed('external/snapshot'),
  'external/prompt': fixed('external/snapshot'),
  'external/approve': fixed('external/approve'),
  'external/cancel': fixed('external/cancel'),
  'external/close': fixed('external/close'),
  'external/delete': fixed('external/delete'),
  'logs/query': fixed('logs/query'),
  'logs/stats': fixed('logs/stats'),
  'permissions/list': fixed('permissions/snapshot'),
  'permissions/upsert': fixed('permissions/snapshot'),
  'permissions/remove': fixed('permissions/snapshot'),
  'permissions/approveProject': fixed('permissions/snapshot'),
  'hooks/list': fixed('hooks/snapshot'),
  'hooks/toggle': fixed('hooks/snapshot'),
  'hooks/approveProject': fixed('hooks/snapshot'),
  'plugins/list': fixed('plugins/snapshot'),
  'plugins/toggle': fixed('plugins/snapshot'),
  'plugins/approveProject': fixed('plugins/snapshot'),
  'agents/list': fixed('agents/list'),
  'agents/inspect': fixed('agents/inspect'),
  'agents/importScan': fixed('agents/importScan'),
  'agents/importRun': fixed('agents/importRun'),
  'memory/state': fixed('memory/state'),
  'memory/write': fixed('memory/write'),
  'insights/snapshot': fixed('insights/snapshot'),
  'insights/rebuild': fixed('insights/rebuild'),
  'lsp/status': fixed('lsp/status'),
  'lsp/approve': fixed('lsp/approve'),
  'lsp/revoke': fixed('lsp/revoke'),
  'host/shutdown': fixed('host/shutdown'),
} satisfies { [M in WireMethod]: (params: RequestParams[M]) => keyof typeof RESULT_SCHEMAS };

/** Schema 子集的结构类型；预算/身份等跨字段约束仍由运行校验负责。 */
export type InferWireSchema<S> = S extends { anyOf: readonly (infer V)[] }
  ? InferWireSchema<V>
  : S extends { enum: readonly (infer E)[] }
    ? E
    : S extends { type: 'string' }
      ? string
      : S extends { type: 'integer' }
        ? number
        : S extends { type: 'number' }
          ? number
          : S extends { type: 'boolean' }
            ? boolean
            : S extends { type: 'null' }
              ? null
              : S extends { type: 'array'; items: infer I }
                ? InferWireSchema<I>[]
                : S extends { type: 'object'; additionalProperties: infer V extends WireSchema }
                  ? Record<string, InferWireSchema<V>>
                  : S extends {
                        type: 'object';
                        properties: infer P;
                        required: readonly (infer R)[];
                      }
                    ? { [K in keyof P as K extends R ? K : never]: InferWireSchema<P[K]> } & {
                        [K in keyof P as K extends R ? never : K]?: InferWireSchema<P[K]>;
                      }
                    : never;
type Equivalent<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type RequireTrue<T extends true> = T;
type _ResultEquivalence = RequireTrue<
  false extends {
    [M in WireMethod]: Equivalent<
      InferWireSchema<(typeof RESULT_SCHEMAS)[ReturnType<(typeof RESULT_SELECTORS)[M]>]>,
      RequestResults[M]
    >;
  }[WireMethod]
    ? false
    : true
>;
type _EventEquivalence = RequireTrue<
  false extends {
    [E in keyof EventPayloads]: Equivalent<
      InferWireSchema<(typeof EVENT_PAYLOAD_SCHEMAS)[E]>,
      EventPayloads[E]
    >;
  }[keyof EventPayloads]
    ? false
    : true
>;
type _RequestEquivalence = RequireTrue<
  false extends {
    [M in WireMethod]: Equivalent<InferWireSchema<(typeof REQUEST_SCHEMAS)[M]>, RequestParams[M]>;
  }[WireMethod]
    ? false
    : true
>;

/** 先验证 JSON，再根据原请求选择结果；错误不回显对端数据。 */
export function validateMethodResult<M extends WireMethod, P extends RequestParams[M]>(
  method: M,
  params: P,
  value: unknown,
): ValidationResult<WireResult<M, P>> {
  const key = RESULT_SELECTORS[method](params as RequestParams['session/snapshot']);
  if (!isJsonData(value) || !matchesSchema(value, RESULT_SCHEMAS[key]))
    return { ok: false, error: { code: -32600, message: 'Invalid method result' } };
  return { ok: true, value: value as WireResult<M, P> };
}
const messageSchema = object({
  id,
  role: text,
  state: text,
  blocks: array(
    object({
      kind: { type: 'string', enum: ['text', 'thinking', 'tool_result', 'tool_use'] },
      text,
    }),
  ),
});
/** 只读取连续数组的自有数据属性；拒绝稀疏、额外属性和访问器，不执行对端代码。 */
function snapshotArray(
  value: unknown,
  check: (entry: unknown) => boolean,
  maxItems = Number.MAX_SAFE_INTEGER,
): boolean {
  if (!Array.isArray(value)) return false;
  const length = Object.getOwnPropertyDescriptor(value, 'length')!.value as number;
  if (length > maxItems || Reflect.ownKeys(value).length !== length + 1) return false;
  for (let index = 0; index < length; index++) {
    const entry = Object.getOwnPropertyDescriptor(value, index);
    if (!entry?.enumerable || !Object.hasOwn(entry, 'value') || !check(entry.value)) return false;
  }
  return true;
}

/**
 * 快照已按总字节预算重组，不能再套单帧节点数上限；按固定浅层 Schema 逐项校验。
 * 容器只读取属性描述符，叶子复用 Schema 校验，仍拒绝访问器、实例和非 JSON 值。
 */
function matchesSnapshotSchema(value: unknown, schema: WireSchema): boolean {
  if (schema.type === 'array')
    return snapshotArray(
      value,
      (entry) => !!schema.items && matchesSnapshotSchema(entry, schema.items),
      schema.maxItems ?? 100_000,
    );
  if (schema.type !== 'object') return matchesSchema(value, schema);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const properties = schema.properties ?? {};
  return (
    (schema.required ?? []).every((key) => Object.hasOwn(descriptors, key)) &&
    Reflect.ownKeys(descriptors).every((key) => {
      if (typeof key !== 'string' || !Object.hasOwn(properties, key)) return false;
      const field = descriptors[key];
      return (
        field.enumerable &&
        Object.hasOwn(field, 'value') &&
        matchesSnapshotSchema(field.value, properties[key])
      );
    })
  );
}

/** 正文按消息结构校验，不复用单帧节点预算；活动事件仍逐帧验证，字节总预算由客户端负责。 */
export function validateSnapshotBody(value: unknown): value is SnapshotBody {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const fields = Object.getOwnPropertyDescriptors(value);
    if (
      Reflect.ownKeys(fields).length !== 2 ||
      !fields.history?.enumerable ||
      !Object.hasOwn(fields.history, 'value') ||
      !fields.live?.enumerable ||
      !Object.hasOwn(fields.live, 'value')
    )
      return false;
    return (
      snapshotArray(fields.history.value, (message) =>
        matchesSnapshotSchema(message, messageSchema),
      ) && snapshotArray(fields.live.value, (event) => validateEvent(event).ok)
    );
  } catch {
    return false;
  }
}
