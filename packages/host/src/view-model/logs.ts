/**
 * 浏览器与渲染进程安全的系统日志与运行诊断视图模型（零 Node 内置依赖）。
 *
 * 设计约束：与 Core `LogEvent` / `LogStorageStats` 保持同构标量投影，
 * 供 CLI 本地协议客户端与桌面 `DiagnosticsPage` 共享类型契约，严禁在此引入任何文件路径句柄或凭证字段。
 */

/** 日志严重度视图类型。 */
export type ViewLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

/** 日志持久化通道视图类型。 */
export type ViewLogChannel = 'operation' | 'audit';

/** 日志来源宿主进程角色视图类型。 */
export type ViewLogProcess = 'cli' | 'daemon' | 'sdk' | 'main' | 'agent-host' | 'renderer';

/** 日志安全标量字段值视图类型。 */
export type ViewLogFieldValue = string | number | boolean | null;

/** 供渲染层领域下拉筛选器消费的标准 `LogDomain` 常量表（与 Core `LOG_DOMAINS` 保持同步）。 */
export const VIEW_LOG_DOMAINS = [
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
  'host.plugin',
  'host.permission',
  'host.hook',
  'host.terminal',
  'host.memory',
  'host.insights',
  'host.lsp',
  'host.acp-server',
  'host.remote',
  'host.automation',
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
  'host.swarm',
  'host.memory.index',
  'desktop.main',
  'desktop.host',
  'desktop.renderer',
  'desktop.browser',
  'desktop.boards',
] as const;

/** 单条脱敏结构化日志视图记录。 */
export interface ViewLogEvent {
  readonly schemaVersion: 1;
  readonly timestamp: string;
  readonly level: ViewLogLevel;
  readonly channel: ViewLogChannel;
  readonly event: string;
  readonly sessionId: string;
  readonly domain?: string;
  readonly process?: ViewLogProcess;
  readonly conversationId?: string;
  readonly runId?: string;
  readonly operationId?: string;
  readonly toolUseId?: string;
  readonly fields: Readonly<Record<string, ViewLogFieldValue>>;
}

/** 运行日志与安全审计磁盘存储及今日异常计数视图模型。 */
export interface ViewLogStats {
  readonly logsBytes: number;
  readonly auditBytes: number;
  readonly logsFileCount: number;
  readonly auditFileCount: number;
  readonly todayWarnCount: number;
  readonly todayErrorCount: number;
  readonly auditEventCount: number;
}

/** 日志多维倒序筛选条件视图模型（条数上限 `1..200`）。 */
export interface ViewLogQueryFilter {
  readonly channel?: 'all' | ViewLogChannel;
  readonly minLevel?: ViewLogLevel;
  readonly domain?: string;
  readonly sessionId?: string;
  readonly keyword?: string;
  readonly limit?: number;
}

/** 面向用户导出的零密钥、零会话正文脱敏诊断包视图模型。 */
export interface ViewDiagnosticBundle {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly appVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly stats: ViewLogStats;
  readonly recentIssues: readonly ViewLogEvent[];
  readonly recentAudit: readonly ViewLogEvent[];
}
