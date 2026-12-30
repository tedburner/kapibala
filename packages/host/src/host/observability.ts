import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  type LogDomain,
  type LogEvent,
  type LogInput,
  type LogProcess,
  type LogQueryFilter,
  type LogSink,
  type LogStorageStats,
  StructuredLogger,
  createDefaultLogSinks,
  getLogStats,
  projectSafeFields,
  queryLogEvents,
} from '@kiturone/kapibala';
import { V0119_LOG_MANIFEST } from './boards/log-manifest.js';
import { BOT_LOG_MANIFEST } from './bots/log-manifest.js';
import { HOST_BROWSER_TOOL_LOG_MANIFEST } from './browser/log-manifest.js';

/** 非纯子系统须接入 EventLogger，纯目录须声明 pureJustification。 */
export interface HostSubsystemLogEntry {
  readonly domain: LogDomain;
  readonly kind: 'subsystem' | 'tool';
  readonly auditEvents?: readonly string[];
  readonly pure?: boolean;
  readonly pureJustification?: string;
  readonly description: string;
}
/** 子系统与工具的日志和审计归属，供 check-observability 校验。 */
export const HOST_SUBSYSTEM_LOG_MANIFEST: Readonly<Record<string, HostSubsystemLogEntry>> = {
  // ── packages/host/src/host/* 一级子系统目录与核心服务 ──
  checkpoint: {
    kind: 'subsystem',
    domain: 'host.checkpoint',
    description: 'Shadow Git 工作区检查点采样、归因回滚与前置 5s 慢盘超时熔断',
  },
  external: {
    kind: 'subsystem',
    domain: 'host.external',
    auditEvents: [
      'external.approval_decided',
      'external.dispatch_started',
      'external.dispatch_finished',
      'external.session_archived',
      'external.session_unarchived',
      'external.history_imported',
      'external.session_renamed',
      'reference.cross_project_read',
    ],
    description: '外部代理连接探测与进程生命周期、额度查询结果分类、人工审批与跨引擎派发安全审计',
  },
  resource: {
    kind: 'subsystem',
    domain: 'host.permission',
    auditEvents: [
      'mcp.approval_decided',
      'mcp.server_approved',
      'mcp.server_revoked',
      'permission.rule_upserted',
      'permission.rule_removed',
      'permission.project_digest_approved',
      'permission.project_rule_stripped',
      'permission.batch_decided',
      'skill.remote_installed',
      'skill.remote_uninstalled',
      'skill.remote_blocked_ssrf',
    ],
    description: 'MCP、技能与三级权限规则快照、信任摘要账本（trust-digests.json）及安全审计存储',
  },
  ui: {
    kind: 'subsystem',
    domain: 'core.tool',
    pure: true,
    pureJustification: '纯无状态工具显示名映射与错误文案净化函数，无 I/O、子进程或权限状态变迁',
    description: 'CLI 与桌面共享的无状态展示格式化辅助层',
  },
  watch: {
    kind: 'subsystem',
    domain: 'host.watch',
    description: '会话级文件/端口监视布置、水位推进与 60s 自动续跑冷却抑制',
  },
  worktree: {
    kind: 'subsystem',
    domain: 'host.worktree',
    auditEvents: ['git.staged', 'git.discarded', 'git.branch_switched', 'git.committed'],
    description: '受管 Git Worktree 创建、冲突隔离预合并、工作台轻量化 Git 操作与执行根门闩',
  },
  mcp: {
    kind: 'subsystem',
    domain: 'host.mcp',
    auditEvents: ['mcp.approval_decided'],
    description: 'MCP 服务连接池上下线、目录协商与会话启动审批适配',
  },
  'mcp-oauth': {
    kind: 'subsystem',
    domain: 'host.mcp-oauth',
    auditEvents: ['mcp.oauth.authorized', 'mcp.oauth.revoked'],
    description: '远程 MCP 授权与撤销审计；连接按已审批服务名和资源端点读取凭据',
  },
  terminal: {
    kind: 'subsystem',
    domain: 'host.terminal',
    description: '桌面宿主保活伪终端（node-pty 惰性加载、异常降级与进程退出）',
  },
  remote: {
    kind: 'subsystem',
    domain: 'host.remote',
    auditEvents: [
      'remote.connection_established',
      'remote.device_paired',
      'remote.device_revoked',
      'remote.hosting_disabled',
      'remote.hosting_enabled',
      'remote.invitation_issued',
      'remote.pairing_denied',
      'remote.sharing_updated',
      'remote.relay_state',
      'remote.connection_authorized',
      'remote.connection_pairing',
      'remote.connection_rejected',
      'remote.connection_closed',
      'remote.call_rejected',
      'remote.connections_dropped',
      'remote.run_accepted',
      'remote.receipt_changed',
      'remote.approval_settled',
    ],
    description: '桌面远程访问准入：共享范围、连接授权与拒绝、解绑及白名单外调用的安全审计',
  },
  context: {
    kind: 'subsystem',
    domain: 'core.context',
    description: '宿主上下文 8 维构成探针、工具定义 Schema 计量与父子编队多币种账本聚合',
  },
  media: {
    kind: 'subsystem',
    domain: 'core.media',
    auditEvents: ['vision_bridge.described', 'vision_bridge.blocked_privacy'],
    description:
      '内容寻址多模态图片 Blob 存储库（魔数验真、SHA-256 去重与 LRU 清理）及纯文本模型前置视觉桥',
  },
  hooks: {
    kind: 'subsystem',
    domain: 'host.hook',
    auditEvents: ['hook.project_digest_approved', 'hook.blocked', 'hook.toggled'],
    description: '声明式 .kapibala/hooks.json 生命周期钩子配置、SHA-256 信任门禁与隔离进程执行',
  },
  plugins: {
    kind: 'subsystem',
    domain: 'host.plugin',
    auditEvents: [
      'plugin.digest_approved',
      'plugin.digest_revoked',
      'plugin.executable_stripped',
      'plugin.asset_blocked',
    ],
    description: '四层 .kapibala/.agents 纯声明式插件发现、逐插件 SHA-256 摘要门禁与越界剥离审计',
  },
  memory: {
    kind: 'subsystem',
    domain: 'host.memory',
    auditEvents: ['memory.path_blocked', 'memory.write_requested', 'memory.written'],
    description: '用户级项目持久记忆 MEMORY.md 双上限注入、主题笔记原子写入与明显凭证拦截',
  },
  insights: {
    kind: 'subsystem',
    domain: 'host.insights',
    description: '7/30 天洞察派生缓存增量结算、跨进程锁、三维幂等去重与无损重建',
  },
  lsp: {
    kind: 'subsystem',
    domain: 'host.lsp',
    auditEvents: ['lsp.digest_approved', 'lsp.digest_revoked'],
    description: '10 语言 LSP 写后被动诊断、启动摘要闸门、串行新鲜度与 3 次失败熔断',
  },
  'acp-server': {
    kind: 'subsystem',
    domain: 'host.acp-server',
    auditEvents: ['acp.permission_decided', 'acp.mcp_approval_decided'],
    description: '零依赖 ACP v1 Server、64 会话上限、mcpServers 校验/信任门禁与权限审批闭合',
  },
  cron: {
    kind: 'subsystem',
    domain: 'host.automation',
    auditEvents: ['automation.triggered', 'automation.completed', 'automation.failed'],
    description: '本地跨进程原子锁 Cron 调度器、活跃运行认领恢复、Worktree 安全清理与防自繁殖护栏',
  },
  daemon: {
    kind: 'subsystem',
    domain: 'desktop.host',
    auditEvents: [
      'daemon.lifecycle',
      'daemon.ws_auth',
      'remote.route_switch',
      'remote.security_abort',
    ],
    description: '桌面 Local Daemon 实例锁、回环 WS 票据鉴权、多线路切换与安全熔断审计',
  },
  timeline: {
    kind: 'subsystem',
    domain: 'desktop.host',
    auditEvents: ['timeline.resync'],
    description: '统一增量 Timeline 60ms 合并提交（运行日志）、持久化水位与单连接背压恢复审计',
  },
  collaboration: {
    kind: 'subsystem',
    domain: 'host.collaboration',
    auditEvents: [
      'collaboration.side_ask',
      'collaboration.advisor_started',
      'collaboration.handoff_created',
      'collaboration.review_started',
      'collaboration.round_completed',
      'collaboration.fix_dispatched',
      'collaboration.sandbox_violation',
      'collaboration.cancelled',
    ],
    description: '多 Agent 协作流（旁路 /btw、只读 /advisor 顾问与结构化 /handoff 交接）',
  },
  privacy: {
    kind: 'subsystem',
    domain: 'host.privacy',
    auditEvents: [
      'privacy.redacted_summary',
      'privacy.blocked_fail_closed',
      'privacy.config_updated',
    ],
    description:
      '发往模型前的本地透明隐私脱敏（HMAC 确定性占位符、流式/JSON 无损回填与 Fail-Closed 阻断）',
  },
  pool: {
    kind: 'subsystem',
    domain: 'host.pool',
    auditEvents: ['pool.account_switched', 'pool.account_cooled_down', 'pool.account_marked_dead'],
    description: '同 Provider 多账号/多订阅额度池、模型级冷却与自动故障转移及厂商余额查询',
  },
  catalog: {
    kind: 'subsystem',
    domain: 'host.catalog',
    auditEvents: ['catalog.models_dev_refreshed'],
    description: 'models.dev 模型目录捆绑兜底快照、按需远端刷新与非覆盖增量补全建议',
  },
  channels: {
    kind: 'subsystem',
    domain: 'host.channel',
    auditEvents: [
      'channel.connected',
      'channel.disconnected',
      'channel.message_accepted',
      'channel.message_rejected',
    ],
    description: '飞书长连接与 Slack Socket Mode 出站机器人桥接、白名单隔离与 5 条机器人熔断',
  },
  gtd: {
    kind: 'subsystem',
    domain: 'host.gtd',
    auditEvents: ['gtd.session_updated'],
    description: 'GTD 多代理分诊独立稀疏账本原子读写与水位消毒',
  },
  security: {
    kind: 'subsystem',
    domain: 'host.security',
    auditEvents: ['permission.auto_review_decided'],
    description: '两层式 AI 审批风险守卫（确定性底线 + 只读副模型灰区裁决）',
  },
  browser: {
    kind: 'subsystem',
    domain: 'host.browser',
    auditEvents: ['browser.navigation_blocked', 'browser.action_executed'],
    description: '受控内嵌 CDP 回环浏览器验证桥接与安全审计',
  },
  github: {
    kind: 'subsystem',
    domain: 'host.github',
    auditEvents: ['github.write_confirmed', 'github.write_rejected'],
    description: '基于本机 gh CLI 的 GitHub Issue/PR 只读看板与强制人工确认草稿写入工作台',
  },
  // ── BUILTIN_TOOL_DISPLAY 全部内置工具 ──
  read_file: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '受沙箱约束的工作区文件读取',
  },
  write_file: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '受沙箱与写租约保护的工作区文件覆写/新建',
  },
  edit_file: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '受沙箱与写租约保护的工作区文件精确片段替换',
  },
  multi_edit: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '受沙箱与写租约保护的单文件多处原子顺序修改',
  },
  apply_patch: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '受沙箱与写租约保护的多文件 V4A 原子补丁应用与移名',
  },
  glob: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '工作区相对路径通配符匹配检索',
  },
  memory_read: {
    kind: 'tool',
    domain: 'host.memory',
    auditEvents: ['memory.read'],
    description: '读取项目持久记忆主索引或主题笔记（只读，限制在记忆根内）',
  },
  memory_write: {
    kind: 'tool',
    domain: 'host.memory',
    auditEvents: ['memory.written'],
    description: '写入或删除项目持久记忆文件，明显凭证模式拒绝且写入强制审计',
  },
  cron_create: {
    kind: 'tool',
    domain: 'host.automation',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '创建本地定时自动化任务（强制人工确认，定时轮次内禁用防自繁殖）',
  },
  cron_list: {
    kind: 'tool',
    domain: 'host.automation',
    auditEvents: ['tool.requested', 'tool.finished'],
    description: '只读查询当前配置的本地定时自动化任务清单',
  },
  cron_delete: {
    kind: 'tool',
    domain: 'host.automation',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '删除指定本地定时自动化任务（强制人工确认，定时轮次内禁用）',
  },
  delegate_external: {
    kind: 'tool',
    domain: 'host.external',
    auditEvents: ['external.dispatch_started', 'external.dispatch_finished'],
    description: '向外部代理派发最小任务并强制独立 Git Worktree，终态仅回传脱敏摘要与 Diff 统计',
  },
  grep: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '工作区文件内容正则检索',
  },
  web_fetch: {
    kind: 'tool',
    domain: 'core.net',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished', 'net.ssrf_blocked'],
    description: '带严格公网 SSRF 防护与逐跳 DNS 复核的受控只读网页抓取',
  },
  ask_question: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '全模式可用的零副作用结构化交互澄清提问卡',
  },
  ...HOST_BROWSER_TOOL_LOG_MANIFEST,
  ...V0119_LOG_MANIFEST,
  ...BOT_LOG_MANIFEST,
  swarm: {
    kind: 'subsystem',
    domain: 'host.swarm',
    auditEvents: [
      'swarm.transition',
      'swarm.delivery',
      'swarm.rejected',
      'swarm.applied',
      'swarm.reverted',
    ],
    description: '蜂群计划、成员认领、消息投递和独立复核，仅记录运行标识和计数',
  },
  run_command: {
    kind: 'tool',
    domain: 'core.process',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '受命令分类与执行指纹绑定的 Shell 子进程执行；所需沙箱不可用时在启动前失败',
  },
  process_output: {
    kind: 'tool',
    domain: 'core.process',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '只读查询当前会话受管后台子进程状态、退出码与脱敏尾部日志',
  },
  process_kill: {
    kind: 'tool',
    domain: 'core.process',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '按不透明 proc_<8hex> 句柄终止当前会话受管后台子进程整棵进程树',
  },
  spawn_agent: {
    kind: 'tool',
    domain: 'core.session',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '派发隔离上下文或独立 Worktree 的受管子代理',
  },
  send_agent: {
    kind: 'tool',
    domain: 'core.session',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '向保留态委派子代理发送续聊任务',
  },
  list_agents: {
    kind: 'tool',
    domain: 'core.session',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '查询当前会话树中的子代理运行状态',
  },
  wait_agent: {
    kind: 'tool',
    domain: 'core.session',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '阻塞等待目标子代理进入终态',
  },
  cancel_agent: {
    kind: 'tool',
    domain: 'core.session',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '中止运行中的目标子代理任务',
  },
  load_skill: {
    kind: 'tool',
    domain: 'core.skill',
    auditEvents: ['skill.decided', 'skill.loaded'],
    description: '按权限策略校验并加载技能指令正文',
  },
  list_skills: {
    kind: 'tool',
    domain: 'core.skill',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '查询当前会话可见的技能摘要列表',
  },
  read_skill_resource: {
    kind: 'tool',
    domain: 'core.skill',
    auditEvents: ['skill.resource_read'],
    description: '分页读取已激活技能包内的附属参考文件并记录摘要审计',
  },
  watch_start: {
    kind: 'tool',
    domain: 'host.watch',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '登记工作区文件变更或本地回环端口就绪监视',
  },
  watch_cancel: {
    kind: 'tool',
    domain: 'host.watch',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '取消尚未触发的会话监视条目',
  },
  todo_write: {
    kind: 'tool',
    domain: 'core.tool',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '更新会话内结构化步骤进度清单',
  },
};

/** 诊断包单通道（告警/审计）事件列表序列化字节软上限，确保整包严格低于 1 MiB 本地 RPC 帧限。 */
const MAX_DIAGNOSTIC_CHANNEL_BYTES = 320 * 1024;

function trimEventsToByteBudget(events: readonly LogEvent[], maxBytes: number): LogEvent[] {
  const kept: LogEvent[] = [];
  let usedBytes = 2;
  for (const ev of events) {
    const size = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
    if (usedBytes + size > maxBytes) break;
    usedBytes += size;
    kept.push(ev);
  }
  return kept;
}

/** 面向外部排障导出的零密钥、零正文、零裸路径诊断摘要包。 */
export interface DiagnosticBundle {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly appVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly stats: LogStorageStats;
  /** 最近最多 200 条 `warn` / `error` 运行事件（经二次白名单字段重投影）。 */
  readonly recentIssues: readonly LogEvent[];
  /** 最近最多 200 条安全与审批审计事件（经二次白名单字段重投影）。 */
  readonly recentAudit: readonly LogEvent[];
}

/** `HostObservabilityHub` 构造配置；支持自定义隔离主目录、宿主进程角色与测试内存 Sink。 */
export interface HostObservabilityHubOptions {
  readonly homeDir?: string;
  readonly kapibalaDir?: string;
  readonly process?: LogProcess;
  readonly debug?: boolean;
  readonly operationSink?: LogSink;
  readonly auditSink?: LogSink;
  readonly onDiagnostic?: (message: string) => void;
}

/**
 * 宿主统一可观测性中枢。
 *
 * 职责：
 * 1. 集中管理 `<homeDir>/.kapibala/{logs,audit}` 下的 `StructuredLogger` 与文件分片 Sink；
 * 2. 通过 `forDomain(domain)` 为各宿主子系统派生预绑定 `LogDomain` 的 `EventLogger` 视图；
 * 3. 提供同源倒序多维查询 `query()`、磁盘与今日异常统计 `stats()` 以及二次脱敏的 `buildDiagnosticBundle()`。
 */
export class HostObservabilityHub {
  readonly kapibalaDir: string;
  readonly logsDirectory: string;
  readonly auditDirectory: string;
  readonly logger: StructuredLogger;
  readonly process?: LogProcess;

  constructor(options: HostObservabilityHubOptions = {}) {
    const resolvedKapibalaDir =
      options.kapibalaDir ?? path.join(options.homeDir ?? os.homedir(), '.kapibala');
    this.kapibalaDir = path.resolve(resolvedKapibalaDir);
    this.logsDirectory = path.join(this.kapibalaDir, 'logs');
    this.auditDirectory = path.join(this.kapibalaDir, 'audit');
    this.process = options.process;

    const defaultSinks =
      options.operationSink && options.auditSink
        ? undefined
        : createDefaultLogSinks(this.kapibalaDir);
    this.logger = new StructuredLogger({
      operationSink: options.operationSink ?? defaultSinks!.operationSink,
      auditSink: options.auditSink ?? defaultSinks!.auditSink,
      debug: options.debug ?? false,
      process: options.process,
      onDiagnostic: options.onDiagnostic,
    });
  }

  /**
   * 派生默认绑定指定 `LogDomain`（及可选默认 `sessionId` 或惰性 getter）的子系统级 `EventLogger`。
   * 调用方显式传入的 `input.domain` 或 `input.sessionId` 优先，缺省时回填绑定值。
   */
  forDomain(domain: LogDomain, defaultSessionId?: string | (() => string)): EventLogger {
    const resolveDefaultSessionId = (): string =>
      (typeof defaultSessionId === 'function' ? defaultSessionId() : defaultSessionId) || 'host';
    const withDefaults = (input: LogInput): LogInput => ({
      ...input,
      domain: input.domain ?? domain,
      sessionId: input.sessionId || resolveDefaultSessionId(),
    });
    return {
      record: (input) => this.logger.record(withDefaults(input)),
      recordAudit: (input) => this.logger.recordAudit(withDefaults(input)),
    };
  }

  /** 按多维过滤条件倒序查询运行与审计日志（最新在前，上限 200）。 */
  async query(filter?: LogQueryFilter): Promise<LogEvent[]> {
    return queryLogEvents(this.kapibalaDir, filter);
  }
  /** 获取日志与审计分片字节用量及今日告警/错误计数。 */
  async stats(): Promise<LogStorageStats> {
    return getLogStats(this.kapibalaDir);
  }
  /** 生成可安全外发的脱敏诊断包（全部字段再经 `projectSafeFields` 净化）。 */
  async buildDiagnosticBundle(meta?: {
    readonly appVersion?: string;
    readonly platform?: string;
    readonly arch?: string;
  }): Promise<DiagnosticBundle> {
    const [stats, rawIssues, rawAudit] = await Promise.all([
      this.stats(),
      this.query({ channel: 'operation', minLevel: 'warn', limit: 200 }),
      this.query({ channel: 'audit', limit: 200 }),
    ]);
    const sanitize = (e: LogEvent): LogEvent => ({ ...e, fields: projectSafeFields(e.fields) });
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      appVersion: meta?.appVersion ?? '0.0.0',
      platform: meta?.platform ?? process.platform,
      arch: meta?.arch ?? process.arch,
      nodeVersion: process.version,
      stats,
      recentIssues: trimEventsToByteBudget(rawIssues.map(sanitize), MAX_DIAGNOSTIC_CHANNEL_BYTES),
      recentAudit: trimEventsToByteBudget(rawAudit.map(sanitize), MAX_DIAGNOSTIC_CHANNEL_BYTES),
    };
  }
}
