import { createHash, randomUUID } from 'node:crypto';
import { BOT_LOG_FIELDS } from './bot-fields.js';

/** 事件严重度；`debug` / `trace` 仅在 `StructuredLogger` 显式开启 `debug` 时写入运行通道，审计通道不受级别开关抑制。 */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

/** 事件通道：`operation` 为 30 天轮转运行日志，`audit` 为强制 `fsync` 永久保留的安全与审批审计。 */
export type LogChannel = 'operation' | 'audit';

/** 允许落盘的标量字段值类型；复杂对象、多行正文与裸路径必须在进入字段前降维为标量或不可逆摘要。 */
export type LogField = string | number | boolean | null;

/**
 * 全栈标准结构化日志子系统域元组；供编译期类型推导、多维前缀检索与 `check-observability` 静态门禁共用唯一真源。
 * 新增子系统必须先在此登记域标识，再在宿主或工具清单中绑定，防止散落自由字符串导致检索断层。
 */
export const LOG_DOMAINS = [
  'core.session',
  'core.model',
  'core.tool',
  'core.context',
  'core.skill',
  'core.agent',
  'core.media',
  'core.net',
  'core.process',
  'core.sandbox',
  'host.external',
  'host.worktree',
  'host.checkpoint',
  'host.watch',
  'host.mcp',
  'host.mcp-oauth',
  'host.automation',
  'host.plugin',
  'host.permission',
  'host.hook',
  'host.terminal',
  'host.memory',
  'host.insights',
  'host.lsp',
  'host.acp-server',
  'host.remote',
  'host.collaboration',
  'host.privacy',
  'host.pool',
  'host.catalog',
  'host.channel',
  'host.github',
  'host.gtd',
  'host.security',
  'host.browser',
  'host.boards',
  'host.bots',
  'host.bots.trigger',
  'host.teams',
  'host.teams.chat',
  'host.swarm',
  'host.memory.index',
  'desktop.main',
  'desktop.host',
  'desktop.renderer',
  'desktop.browser',
  'desktop.boards',
] as const;

/** 全栈子系统域联合类型；按 `core.*` / `host.*` / `desktop.*` 三层命名前缀组织。 */
export type LogDomain = (typeof LOG_DOMAINS)[number];

/** 日志来源宿主进程标识元组；用于在共享 `.kapibala` 目录下区分 CLI、守护宿主、SDK 与桌面三进程事件。 */
export const LOG_PROCESSES = ['cli', 'daemon', 'sdk', 'main', 'agent-host', 'renderer'] as const;

/** 日志来源宿主进程联合类型。 */
export type LogProcess = (typeof LOG_PROCESSES)[number];

/** 单条可持久化的脱敏运行或审计事件；`domain` 与 `process` 保持可选以无损直读存量 `schemaVersion: 1` 分片。 */
export interface LogEvent {
  schemaVersion: 1;
  timestamp: string;
  level: LogLevel;
  channel: LogChannel;
  event: string;
  sessionId: string;
  /** 所属全栈子系统域；历史旧分片可能缺省，新写入路径应始终显式声明。 */
  domain?: LogDomain;
  /** 产生事件的宿主进程角色；由单条输入或 `StructuredLogger` 构造默认项填充。 */
  process?: LogProcess;
  conversationId?: string;
  runId?: string;
  operationId?: string;
  toolUseId?: string;
  fields: Record<string, LogField>;
}

/** 宿主提供的事件存储入口；审计 Sink 的 `write` resolve 代表已完成物理持久化（如 `fsync`）。 */
export interface LogSink {
  write(event: LogEvent): Promise<void>;
}

/** 调用方提供的宽松输入；`fields` 仅白名单标量经脱敏与路径拦截校验后进入 `LogEvent`。 */
export interface LogInput {
  level: LogLevel;
  event: string;
  sessionId: string;
  domain?: LogDomain;
  process?: LogProcess;
  conversationId?: string;
  runId?: string;
  operationId?: string;
  toolUseId?: string;
  fields?: Record<string, unknown>;
}

/** Core 与宿主共同使用的运行日志和审批审计入口。 */
export interface EventLogger {
  record(event: LogInput): Promise<void>;
  recordAudit(event: LogInput): Promise<void>;
}

/**
 * 按职责域模块化维护的日志安全字段白名单注册表。
 *
 * 设计取舍：拒绝开放任意键透传，强制新增观测维度必须先登记为受控标量或 `*Digest` 摘要键，
 * 从根源杜绝调用方误传 `prompt`、`output`、`headers`、`env`、`apiKey` 或裸 `filePath` 造成二次泄密。
 */
export const SAFE_FIELDS_BY_DOMAIN: Readonly<Record<string, readonly string[]>> = {
  common: [
    'mode',
    'sessionMode',
    'status',
    'phase',
    'errorCode',
    'category',
    'retryPolicy',
    'reason',
    'durationMs',
    'attempt',
    'step',
    'maxRetries',
    'delayMs',
    'count',
    'source',
    'caller',
    'invocationId',
    'messageId',
    'persistence',
    'processId',
    'pid',
    'signal',
    'exitCode',
    'epoch',
  ],
  'core.model': [
    'modelId',
    'modelRole',
    'provider',
    'providerCode',
    'providerType',
    'transportCode',
    'httpStatus',
    'promptTokens',
    'completionTokens',
    'totalTokens',
    'cachedPromptTokens',
    'cacheCreationTokens',
    'costMicros',
    'currency',
    'throughputTokPerSec',
  ],
  'host.security': ['layer', 'runMode', 'fallbackUsed', 'ruleId', 'decision'],
  'core.tool': [
    'layer',
    'decisionSource',
    'toolName',
    'shell',
    'executableDigest',
    'cwdDigest',
    'pathDigest',
    'commandDigest',
    'commandPreview',
    'commandLength',
    'argumentCount',
    'executionFingerprint',
    'outputBytes',
    'outputTruncated',
    'outputFileTruncated',
    'reclaimed',
    'offset',
    'startLine',
    'endLine',
  ],
  'core.context': [
    'byteLength',
    'pathDigest',
    'count',
    'compactionTier',
    'projectionGeneration',
    'sourceProjectKey',
    'isCrossProject',
    'fileRefCount',
    'sessionRefCount',
  ],
  'core.skill': [
    'skillName',
    'skillNames',
    'skillScope',
    'contentDigest',
    'renderedDigest',
    'resourceDigest',
    'skillInstallSource',
    'skillInstallOutcome',
    'resourceScope',
    'resourceOrigin',
    'resourceId',
  ],
  'core.agent': [
    'agentName',
    'agentMode',
    'forkPath',
    'resourceScope',
    'resourceOrigin',
    'resourceId',
    'pathDigest',
    'count',
  ],
  'core.media': ['blobSha256', 'mediaType', 'byteLength'],
  'core.net': ['redirectCount', 'hostDigest'],
  'core.process': ['handleId'],
  'host.external': [
    'harnessId',
    'driverKind',
    'probeStatus',
    'quotaStatus',
    'externalDispatchWorktreeId',
    'projectKey',
    'customTitle',
    'reclaimedSessionId',
    'sourceProjectKey',
  ],
  'host.worktree': ['worktreeId', 'branch'],
  'host.checkpoint': ['checkpointOrdinal', 'probeMs'],
  'host.watch': ['watchId', 'watchKind', 'cooldownMs'],
  'host.mcp': [
    'mcpServer',
    'server',
    'promptName',
    'transport',
    'resourceScope',
    'resourceOrigin',
    'resourceId',
  ],
  'host.plugin': [
    'pluginId',
    'pluginDigest',
    'resourceScope',
    'resourceOrigin',
    'resourceId',
    'pathDigest',
  ],
  'host.permission': [
    'decision',
    'decisionSource',
    'ruleSource',
    'approvalChoice',
    'ruleId',
    'ruleScope',
    'maxClass',
  ],
  'host.hook': ['hookEvent', 'hookSource'],
  'host.terminal': ['ptyBackend', 'cols', 'rows'],
  'host.memory': ['memoryLines', 'memoryBytes', 'pathDigest'],
  'host.memory.index': ['sessionsIndexed', 'turnsIndexed', 'reason', 'durationMs'],
  'host.boards': ['boardId', 'cardId', 'reason', 'wipCount'],
  ...BOT_LOG_FIELDS,
  'host.swarm': ['runId', 'reason', 'count', 'status'],
  'desktop.boards': ['boardId', 'cardId', 'reason'],
  'host.insights': ['insightsAttemptId', 'count'],
  'host.lsp': [
    'lspLanguage',
    'lspDocumentVersion',
    'lspStatus',
    'lspErrorCount',
    'lspLatencyMs',
    'resourceId',
    'action',
    'ok',
    'durationMs',
    'diagnosticCount',
  ],
  'host.acp-server': ['acpClientName', 'acpMethod', 'acpMcpCount'],
  'host.remote': [
    'expiresInMs',
    'workspaceScope',
    'transport',
    'deviceDigest',
    'connectionDigest',
    'decision',
    'remoteMethod',
    'reasonCode',
    'grantGeneration',
    'grantRevision',
    'count',
    'status',
  ],
  'core.sandbox': [
    'sandboxBackend',
    'sandboxAvailable',
    'sandboxDenied',
    'sandboxDenialReason',
    'sandboxEscalation',
    'writableRootCount',
  ],
  'host.automation': [
    'automationTaskId',
    'automationRunId',
    'automationTrigger',
    'automationIsolation',
    'worktreeCleaned',
  ],
  'host.mcp-oauth': ['mcpServer', 'issuerDigest', 'oauthGrantType', 'oauthState', 'tokenRefreshed'],
  'host.collaboration': [
    'collabKind',
    'modelId',
    'targetModelId',
    'keepSession',
    'worktree',
    'sourceCli',
    'importedCount',
    'skippedCount',
    'projectKey',
    'sourceProjectKey',
    'round',
    'verdict',
    'coverage',
    'findingCount',
    'reviewerId',
    'executorId',
    'targetKind',
  ],
  'host.privacy': [
    'redactionCount',
    'categoryCount',
    'secretHits',
    'piiHits',
    'customHits',
    'failClosedReason',
    'privacyEnabled',
  ],
  'host.pool': [
    'providerGroup',
    'accountId',
    'accountStatus',
    'switchReason',
    'cooldownMs',
    'balanceSupported',
  ],
  'host.catalog': ['catalogSource', 'providerCount', 'modelCount', 'updatedCount'],
  'host.channel': [
    'channelKind',
    'chatDigest',
    'threadDigest',
    'senderDigest',
    'rejectReason',
    'botStreak',
  ],
  'host.github': ['repoDigest', 'ghAction', 'itemNumber', 'confirmed', 'itemCount'],
  'host.browser': [
    'browserAction',
    'ok',
    'reason',
    'status',
    'originDigest',
    'approvedBy',
    'scheme',
    'port',
    'consoleCount',
    'networkCount',
    'viewport',
  ],
  'desktop.browser': [
    'browserAction',
    'ok',
    'reason',
    'status',
    'originDigest',
    'approvedBy',
    'scheme',
    'port',
    'consoleCount',
    'networkCount',
    'viewport',
  ],
  desktop: [
    'errorName',
    'componentStackDigest',
    'surface',
    'instanceId',
    'batchSize',
    'latestSeq',
    'prevSeq',
    'seq',
    'ok',
    'role',
    'windowId',
    'route',
    'targetRoute',
  ],
};

const SAFE_FIELDS = new Set<string>(Object.values(SAFE_FIELDS_BY_DOMAIN).flat());

const SENSITIVE_VALUE =
  /(?:\bBearer\s+\S+|\b(?:sk|api|key|rk|pk|ghp|gho|github_pat|xox[baprs])-[A-Za-z0-9_-]{5,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}|\bAKIA[0-9A-Z]{16}\b|(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+)/i;

/**
 * 识别字符串值中意外混入的裸绝对文件系统路径（POSIX 根路径、Windows 盘符路径、UNC 共享、用户主目录前缀与 `file://` URI）。
 * 相对分支名（如 `feat/logging`）与 MIME 类型（如 `image/png`）不以根锚点开头，不会被误伤。
 */
const RAW_ABSOLUTE_PATH_VALUE =
  /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|~[\\/]|file:\/\/)|(?:^|[\s"'=(])(?:[A-Za-z]:[\\/]\S+|file:\/\/\S+|\/(?:Users|home|root|etc|var|tmp|private|opt|mnt|proc|sys|Volumes)\/\S+)/i;

/**
 * 将任意本地路径、工作目录或远端主机标识压缩为不可逆 12 位十六进制 `sha256` 摘要前缀，
 * 供各子系统安全填入 `pathDigest` / `cwdDigest` / `hostDigest` 而绝不落盘裸路径。
 */
export function digestLogPath(rawPath: string): string {
  return createHash('sha256').update(rawPath, 'utf8').digest('hex').slice(0, 12);
}

/**
 * 将任意来源的字段裁剪为白名单标量集合，并拦截凭证字面量、多行文本及裸绝对路径。
 * 非白名单键直接丢弃；命中敏感模式或格式约束的白名单字符串统一替换为 `'[redacted]'`。
 */
export function projectSafeFields(fields: Record<string, unknown>): Record<string, LogField> {
  const safe: Record<string, LogField> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (!SAFE_FIELDS.has(name)) continue;
    if (value === null || typeof value === 'boolean') {
      safe[name] = value;
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) safe[name] = value;
    } else if (typeof value === 'string') {
      const validPreview =
        name !== 'commandPreview' || /^(?:[a-z][a-z0-9-]* \(\d+ args\)|\[redacted\])$/.test(value);
      const validReason = name !== 'reason' || /^[a-z][a-z0-9_.-]{0,80}$/i.test(value);
      const validProviderIdentifier =
        !['providerCode', 'providerType'].includes(name) || /^[A-Za-z0-9_.:-]{1,80}$/.test(value);
      const validTransportCode =
        name !== 'transportCode' ||
        /^(?:UND_ERR_(?:SOCKET|BODY_TIMEOUT|HEADERS_TIMEOUT|CONNECT_TIMEOUT)|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)$/.test(
          value,
        );
      safe[name] =
        SENSITIVE_VALUE.test(value) ||
        RAW_ABSOLUTE_PATH_VALUE.test(value) ||
        !validPreview ||
        !validReason ||
        !validProviderIdentifier ||
        !validTransportCode ||
        value.includes('\n') ||
        value.includes('\r')
          ? '[redacted]'
          : value.slice(0, 512);
    }
  }
  return safe;
}

/** 生成不依赖模型工具调用 ID 的内部关联标识。 */
export function createLogId(): string {
  return randomUUID();
}

/** 只暴露固定命令类别与参数数目，避免把自由命令行文本写入审计。 */
export function commandAuditSummary(command: string): {
  commandDigest: string;
  commandPreview: string;
  commandLength: number;
  argumentCount: number;
} {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.toLowerCase();
  const category =
    first &&
    new Set([
      'git',
      'pnpm',
      'npm',
      'node',
      'rg',
      'ls',
      'pwd',
      'cat',
      'get-childitem',
      'get-content',
    ]).has(first)
      ? first
      : undefined;
  return {
    commandDigest: createHash('sha256').update(command, 'utf8').digest('hex'),
    commandPreview: category ? `${category} (${Math.max(0, parts.length - 1)} args)` : '[redacted]',
    commandLength: Buffer.byteLength(command, 'utf8'),
    argumentCount: Math.max(0, parts.length - 1),
  };
}

/** 将批准范围绑定到最终命令、解释器、目录与执行选项，防止审批缓存被跨目录或跨 Shell 复用。 */
export function executionFingerprint(input: {
  command: string;
  shell: string;
  executable: string;
  cwd: string;
  environmentDigest: string;
  timeoutMs: number;
  outputLimitBytes: number;
  targetDigest?: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.command,
        input.shell,
        input.executable,
        input.cwd,
        input.environmentDigest,
        input.timeoutMs,
        input.outputLimitBytes,
        input.targetDigest ?? null,
      ]),
    )
    .digest('hex');
}

/** `StructuredLogger` 的构造参数；支持绑定宿主默认 `process` 标识并在单条事件上按需覆盖。 */
export interface StructuredLoggerOptions {
  operationSink: LogSink;
  auditSink: LogSink;
  debug?: boolean;
  /** 默认宿主进程角色；当调用方（如渲染进程转发事件）显式传入 `input.process` 时以输入为准。 */
  process?: LogProcess;
  onDiagnostic?: (message: string) => void;
}

/** 统一筛选和脱敏日志；运行日志写入失败只回调脱敏诊断不中断主流程，审计写入失败原样上抛以强制 fail-closed。 */
export class StructuredLogger implements EventLogger {
  private readonly operationSink: LogSink;
  private readonly auditSink: LogSink;
  private readonly debug: boolean;
  private readonly defaultProcess?: LogProcess;
  private readonly onDiagnostic?: (message: string) => void;

  constructor(options: StructuredLoggerOptions) {
    this.operationSink = options.operationSink;
    this.auditSink = options.auditSink;
    this.debug = options.debug ?? false;
    this.defaultProcess = options.process;
    this.onDiagnostic = options.onDiagnostic;
  }

  /** 普通日志写入失败不阻断业务，也不声称持久化成功；诊断消息不含底层原始异常文本。 */
  async record(event: LogInput): Promise<void> {
    if (!this.debug && (event.level === 'debug' || event.level === 'trace')) return;
    try {
      await this.operationSink.write(this.format(event, 'operation'));
    } catch {
      try {
        this.onDiagnostic?.('Operation log write failed; the event was not persisted');
      } catch {
        // 宿主诊断回调自身异常不能反噬会话；审计失败仍由 recordAudit 原样传播。
      }
    }
  }

  /** 审计必须成功持久化；异常交由执行器或权限门禁拒绝放行操作（fail-closed）。 */
  async recordAudit(event: LogInput): Promise<void> {
    await this.auditSink.write(this.format(event, 'audit'));
  }

  private format(input: LogInput, channel: LogChannel): LogEvent {
    const resolvedProcess = input.process ?? this.defaultProcess;
    const safeEvent = input.event.replace(/[\r\n]+/g, ' ').trim();
    const safeSessionId = input.sessionId.replace(/[\r\n]+/g, ' ').trim();
    return {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      level: input.level,
      channel,
      event: safeEvent,
      sessionId: safeSessionId,
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(resolvedProcess === undefined ? {} : { process: resolvedProcess }),
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      ...(input.toolUseId === undefined ? {} : { toolUseId: input.toolUseId }),
      fields: projectSafeFields(input.fields ?? {}),
    };
  }
}
