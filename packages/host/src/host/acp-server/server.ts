/**
 * @fileoverview 零依赖 ACP v1 Server：复用 `NdjsonChannel` 的 8 MiB 帧管道与双向 JSON-RPC。
 *
 * 生命周期与安全边界：
 * - 单连接最多 64 会话；每个会话同一时刻只允许一轮 prompt，重复提交返回 busy；
 * - `session/new` / `session/load` 的 `mcpServers` 先做形状与 SSRF 校验，未批准服务待首轮再询问；
 *   未信任项目携带非空 mcpServers 直接返回可操作错误，绝不静默丢弃；
 * - 权限请求经 `session/request_permission` 阻塞等待，超时/断连/非法响应一律按 reject 收口；
 * - 流式文本与工具预览在发送前裁剪，单条工具预览不超过 4000 字符。
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { NdjsonChannel } from '../external/ndjson-channel.js';
import { redactCommonSecrets } from '../redaction.js';
import { validateAcpMcpServers } from './mcp.js';
import {
  ACP_MAX_SESSIONS,
  ACP_TOOL_PREVIEW_CHARS,
  type AcpAgentSession,
  type AcpMcpServer,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptContent,
  type AcpPromptImage,
  type AcpServerOptions,
  type AcpSessionUpdate,
} from './types.js';

/** JSON-RPC 自定义错误；带 ACP 可操作数据。 */
class AcpError extends Error {
  readonly rpcCode: number;
  readonly data: Record<string, unknown>;
  constructor(rpcCode: number, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.rpcCode = rpcCode;
    this.data = data;
  }
}

/** 会话登记项。 */
interface SessionEntry {
  session: AcpAgentSession;
  cwd: string;
  controller?: AbortController;
  prompting: boolean;
  pendingMcp: readonly AcpMcpServer[];
  settled?: Promise<void>;
}

/** ACP v1 Server；构造后立即监听输入流。 */
export class AcpServer {
  private readonly channel: NdjsonChannel;
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly opening = new Set<Promise<AcpAgentSession>>();
  private readonly loadingIds = new Set<string>();
  private clientName = 'unknown';
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    readable: Readable,
    writable: Writable,
    private readonly options: AcpServerOptions,
  ) {
    this.channel = new NdjsonChannel(readable, writable, {
      onRequest: (id, method, params) => this.dispatch(id, method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
      onFatalError: () => this.close(),
    });
    this.channel.markHandshakeCompleted();
  }

  /** 关闭帧通道取消审批，取消正在执行的轮次，并等已登记和仍在打开的会话释放资源。 */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.channel.close();
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of entries) entry.controller?.abort();
    this.closing = Promise.allSettled([
      ...this.opening,
      ...entries.map(async (entry) => {
        await entry.settled;
        await entry.session.dispose();
      }),
    ]).then(() => {});
    return this.closing;
  }

  /** 容量覆盖正在审批或打开的会话；连接关闭后到达的句柄立即释放。 */
  private async openSession(
    cwd: string,
    pendingMcp: readonly AcpMcpServer[],
    create: () => Promise<AcpAgentSession | undefined>,
  ): Promise<AcpAgentSession> {
    if (this.closed) throw new AcpError(-32000, 'ACP connection closed');
    if (this.sessions.size + this.opening.size >= ACP_MAX_SESSIONS)
      throw new AcpError(-32000, 'Too many ACP sessions', { code: 'ACP_SESSION_LIMIT' });
    const attempt = Promise.resolve().then(async () => {
      if (this.closed) throw new AcpError(-32000, 'ACP connection closed');
      const session = await create();
      if (!session)
        throw new AcpError(-32002, 'Session not found', { code: 'ACP_SESSION_NOT_FOUND' });
      const existing = this.sessions.get(session.id);
      if (this.closed || existing) {
        if (existing?.session !== session) await session.dispose();
        if (this.closed) throw new AcpError(-32000, 'ACP connection closed');
        throw new AcpError(-32010, 'Session is already open', { code: 'ACP_SESSION_BUSY' });
      }
      this.sessions.set(session.id, { session, cwd, prompting: false, pendingMcp });
      return session;
    });
    this.opening.add(attempt);
    try {
      return await attempt;
    } finally {
      this.opening.delete(attempt);
    }
  }

  /** 方法分发；未知方法由 `NdjsonChannel` 默认 -32601 收口。 */
  private async dispatch(id: string | number, method: string, params: unknown): Promise<unknown> {
    void id;
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'authenticate':
        return {};
      case 'session/new':
        return this.newSession(params);
      case 'session/load':
        return this.loadSession(params);
      case 'session/list':
        return this.listSessions(params);
      case 'session/set_mode':
        return this.setSessionMode(params);
      case 'session/set_config_option':
        return this.setSessionConfigOption(params);
      case 'session/prompt':
        return this.prompt(params);
      default:
        throw new AcpError(-32601, `Method not found: ${method}`);
    }
  }

  /** 初始化握手：记录客户端信息，返回能力与版本。 */
  private initialize(params: unknown): unknown {
    const record = (params ?? {}) as Record<string, unknown>;
    const clientInfo = record.clientInfo as { name?: unknown } | undefined;
    if (typeof clientInfo?.name === 'string')
      this.clientName = Array.from(clientInfo.name).slice(0, 64).join('');
    void this.options.eventLogger?.record({
      level: 'info',
      domain: 'host.acp-server',
      event: 'acp.initialize',
      sessionId: 'acp',
      fields: { acpClientName: this.clientName, acpMethod: 'initialize' },
    });
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: Boolean(this.options.factory.load),
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true, embeddedContext: false },
      },
      agentInfo: {
        name: this.options.agentName ?? 'Kapibala',
        version: this.options.agentVersion ?? '0.1.8',
      },
      authMethods: [],
    };
  }

  /** 会话固定物理 cwd；信任查询、审批和启动复用该目录，避免后续轮次重新跟随目录别名。 */
  private parseCwd(params: Record<string, unknown>): string {
    const requested = typeof params.cwd === 'string' ? params.cwd.trim() : '';
    const cwd = requested || (this.options.defaultCwd ?? '').trim();
    if (!cwd || !path.isAbsolute(cwd))
      throw new AcpError(-32602, 'cwd must be an absolute path', { code: 'ACP_CWD_INVALID' });
    try {
      const physical = fs.realpathSync.native(cwd);
      if (fs.statSync(physical).isDirectory()) return physical;
    } catch {
      /* 解析失败只回传协议错误，避免向客户端暴露宿主文件系统细节。 */
    }
    throw new AcpError(-32602, 'cwd must be an accessible directory', { code: 'ACP_CWD_INVALID' });
  }

  /** 校验配置并区分已批准与待询问服务；建会话时客户端还没有可承载审批的轮次。 */
  private prepareMcp(
    params: Record<string, unknown>,
    cwd: string,
  ): {
    approved: AcpMcpServer[];
    pending: AcpMcpServer[];
  } {
    const validation = validateAcpMcpServers(params.mcpServers);
    if (validation.errors.length)
      throw new AcpError(-32602, 'Invalid mcpServers', {
        code: 'ACP_MCP_INVALID',
        details: validation.errors.slice(0, 5),
      });
    const servers = validation.servers;
    if (servers.length > 0 && this.options.isProjectTrusted?.(cwd) !== true)
      throw new AcpError(
        -32001,
        'Project is not trusted. Trust this workspace in Kapibala (desktop or `kpbl`) and approve the MCP servers, or remove mcpServers from the request and start in restricted mode.',
        { code: 'ACP_PROJECT_UNTRUSTED', mcpCount: servers.length },
      );
    const approved: AcpMcpServer[] = [];
    const pending: AcpMcpServer[] = [];
    for (const server of servers) {
      const status = this.options.mcpServerStatus?.(server, cwd) ?? 'ask';
      if (status === 'approved') approved.push(server);
      else if (status === 'ask') pending.push(server);
    }
    return { approved, pending };
  }

  /** 连接、审计与真实会话 ID 一起约束授权；取消时保留待审批配置，供下次轮次重新确认。 */
  private async activatePendingMcp(entry: SessionEntry, signal: AbortSignal): Promise<void> {
    const { cwd, session, pendingMcp } = entry;
    if (pendingMcp.length === 0) return;
    if (this.options.isProjectTrusted?.(cwd) !== true) return;
    const approved: AcpMcpServer[] = [];
    for (const server of pendingMcp) {
      if (signal.aborted) return;
      const status = this.options.mcpServerStatus?.(server, cwd) ?? 'ask';
      if (status === 'approved') {
        approved.push(server);
        continue;
      }
      if (status === 'rejected') continue;
      const outcome = await this.requestPermission(
        {
          sessionId: session.id,
          title: describeMcpApproval(server),
          options: [
            { optionId: 'allow_once', name: 'Allow once' },
            { optionId: 'allow_always', name: 'Always allow for this project' },
            { optionId: 'reject_once', name: 'Reject' },
          ],
        },
        signal,
      );
      if (signal.aborted || this.options.isProjectTrusted?.(cwd) !== true) return;
      await this.options.eventLogger?.recordAudit({
        level: 'info',
        domain: 'host.acp-server',
        event: 'acp.mcp_approval_decided',
        sessionId: session.id,
        fields: {
          acpMethod: 'session/prompt',
          acpMcpCount: pendingMcp.length,
          status: outcome === 'reject_once' ? 'rejected' : 'approved',
        },
      });
      try {
        await this.options.onMcpApproval?.(server, outcome, cwd);
      } catch {
        /* 批准持久化失败不阻断本次会话挂载，仅下次仍会重新询问。 */
      }
      if (outcome !== 'reject_once') approved.push(server);
    }
    if (signal.aborted || this.options.isProjectTrusted?.(cwd) !== true) return;
    // 按单一批次挂载；取消时不记入会话内成功水位。
    if (approved.length > 0) {
      if (!session.mountMcpServers) throw new AcpError(-32000, 'MCP startup is unavailable');
      await session.mountMcpServers(approved, signal);
    }
    if (!signal.aborted) entry.pendingMcp = [];
  }

  /** `session/new`。 */
  private async newSession(params: unknown): Promise<unknown> {
    const record = (params ?? {}) as Record<string, unknown>;
    const cwd = this.parseCwd(record);
    const { approved, pending } = this.prepareMcp(record, cwd);
    const session = await this.openSession(cwd, pending, () =>
      this.options.factory.create({
        cwd,
        mcpServers: approved,
        ...(typeof record.modelId === 'string' ? { modelId: record.modelId } : {}),
        ...(typeof record.modeId === 'string' ? { modeId: record.modeId } : {}),
      }),
    );
    void this.options.eventLogger?.record({
      level: 'info',
      domain: 'host.acp-server',
      event: 'acp.session_new',
      sessionId: 'acp',
      fields: {
        acpClientName: this.clientName,
        acpMethod: 'session/new',
        acpMcpCount: approved.length + pending.length,
        status: 'created',
      },
    });
    return { sessionId: session.id };
  }

  /** `session/load`；工厂未声明 load 时返回 -32601。 */
  private async loadSession(params: unknown): Promise<unknown> {
    const record = (params ?? {}) as Record<string, unknown>;
    if (!this.options.factory.load) throw new AcpError(-32601, 'Method not found: session/load');
    const cwd = this.parseCwd(record);
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
    if (!sessionId)
      throw new AcpError(-32602, 'sessionId is required', { code: 'ACP_PARAM_INVALID' });
    if (this.sessions.has(sessionId) || this.loadingIds.has(sessionId))
      throw new AcpError(-32010, 'Session is already open or loading', {
        code: 'ACP_SESSION_BUSY',
      });
    const { approved, pending } = this.prepareMcp(record, cwd);
    this.loadingIds.add(sessionId);
    const load = this.options.factory.load.bind(this.options.factory);
    let session: AcpAgentSession;
    try {
      session = await this.openSession(cwd, pending, () =>
        load({ sessionId, cwd, mcpServers: approved }),
      );
    } finally {
      this.loadingIds.delete(sessionId);
    }
    for (const update of session.replay?.() ?? []) this.notifyUpdate(session.id, update);
    return { sessionId: session.id };
  }

  /** `session/list`：只读枚举当前工作区可见历史会话，不重放工具执行。 */
  private async listSessions(params: unknown): Promise<unknown> {
    if (!this.options.factory.list) throw new AcpError(-32601, 'Method not found: session/list');
    const record = (params ?? {}) as Record<string, unknown>;
    const cwd = this.parseCwd(record);
    const cursor =
      typeof record.cursor === 'string' && record.cursor.trim() ? record.cursor : undefined;
    const rawLimit =
      typeof record.limit === 'number' && Number.isSafeInteger(record.limit)
        ? record.limit
        : undefined;
    const limit = rawLimit ? Math.max(1, Math.min(rawLimit, 50)) : undefined;
    const result = await this.options.factory.list({
      cwd,
      ...(cursor ? { cursor } : {}),
      ...(limit ? { limit } : {}),
    });
    return {
      sessions: result.sessions,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  /** `session/set_mode`：允许切换 approval / plan / auto，严禁经 ACP 静默切入 FullAccess。 */
  private async setSessionMode(params: unknown): Promise<unknown> {
    const record = (params ?? {}) as Record<string, unknown>;
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
    const modeId = typeof record.modeId === 'string' ? record.modeId.trim() : '';
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new AcpError(-32002, 'Session not found', { code: 'ACP_SESSION_NOT_FOUND' });
    if (!entry.session.setMode) throw new AcpError(-32601, 'Method not found: session/set_mode');
    if (entry.prompting)
      throw new AcpError(-32010, 'Session is busy', { code: 'ACP_SESSION_BUSY' });
    const normalized = modeId.toLowerCase();
    if (
      normalized === 'fullaccess' ||
      normalized === 'full-access' ||
      normalized === 'full_access'
    ) {
      throw new AcpError(-32602, 'FullAccess cannot be enabled silently via ACP', {
        code: 'ACP_MODE_FORBIDDEN',
      });
    }
    if (!normalized || !['approval', 'plan', 'auto'].includes(normalized)) {
      throw new AcpError(-32602, `Unsupported modeId: ${modeId}`, { code: 'ACP_PARAM_INVALID' });
    }
    await entry.session.setMode(normalized);
    return {};
  }

  /** `session/set_config_option`：切换会话级模型或权限模式。 */
  private async setSessionConfigOption(params: unknown): Promise<unknown> {
    const record = (params ?? {}) as Record<string, unknown>;
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
    const configId = typeof record.configId === 'string' ? record.configId.trim() : '';
    const value = typeof record.value === 'string' ? record.value.trim() : '';
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new AcpError(-32002, 'Session not found', { code: 'ACP_SESSION_NOT_FOUND' });
    if (!entry.session.setConfigOption)
      throw new AcpError(-32601, 'Method not found: session/set_config_option');
    if (entry.prompting)
      throw new AcpError(-32010, 'Session is busy', { code: 'ACP_SESSION_BUSY' });
    if (!configId || !value) {
      throw new AcpError(-32602, 'configId and value are required', { code: 'ACP_PARAM_INVALID' });
    }
    if (
      configId === 'mode' &&
      ['fullaccess', 'full-access', 'full_access'].includes(value.toLowerCase())
    ) {
      throw new AcpError(-32602, 'FullAccess cannot be enabled silently via ACP', {
        code: 'ACP_MODE_FORBIDDEN',
      });
    }
    await entry.session.setConfigOption(configId, value);
    return { configOptions: [] };
  }

  /** `session/prompt`：串行执行一轮并流式发送 `session/update`。 */
  private async prompt(params: unknown): Promise<unknown> {
    const record = (params ?? {}) as Record<string, unknown>;
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new AcpError(-32002, 'Session not found', { code: 'ACP_SESSION_NOT_FOUND' });
    if (entry.prompting)
      throw new AcpError(-32010, 'Session is busy', { code: 'ACP_SESSION_BUSY' });
    const content = extractPromptContent(record.prompt);
    if (!content.text.trim() && content.images.length === 0)
      throw new AcpError(-32602, 'prompt must contain text or an image', {
        code: 'ACP_PROMPT_EMPTY',
      });
    entry.prompting = true;
    const controller = new AbortController();
    entry.controller?.abort();
    entry.controller = controller;
    let settle!: () => void;
    entry.settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    try {
      await this.activatePendingMcp(entry, controller.signal);
      if (controller.signal.aborted) return { stopReason: 'cancelled' };
      const result = await entry.session.prompt(
        content,
        (update) => this.notifyUpdate(sessionId, update),
        controller.signal,
        (request) => this.requestPermission({ ...request, sessionId }, controller.signal),
      );
      return { stopReason: result.stopReason };
    } catch (error) {
      if (controller.signal.aborted) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      entry.prompting = false;
      if (entry.controller === controller) entry.controller = undefined;
      settle();
      entry.settled = undefined;
    }
  }

  /** 单向通知：`session/cancel` 中止当前轮。 */
  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/cancel') return;
    const record = (params ?? {}) as Record<string, unknown>;
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
    const entry = this.sessions.get(sessionId);
    entry?.controller?.abort();
  }

  /** 发送流式更新并裁剪工具预览。 */
  private notifyUpdate(sessionId: string, update: AcpSessionUpdate): void {
    if (this.closed) return;
    const bounded: AcpSessionUpdate =
      update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
        ? {
            ...update,
            ...(update.title
              ? { title: Array.from(update.title).slice(0, ACP_TOOL_PREVIEW_CHARS).join('') }
              : {}),
          }
        : {
            ...update,
            ...(update.content
              ? {
                  content: {
                    type: 'text' as const,
                    text: Array.from(update.content.text).slice(0, ACP_TOOL_PREVIEW_CHARS).join(''),
                  },
                }
              : {}),
          };
    this.channel.notify('session/update', { sessionId, update: bounded });
  }

  /** 向客户端发起权限请求；超时/异常/非法响应统一按 reject。 */
  private async requestPermission(
    request: AcpPermissionRequest,
    signal?: AbortSignal,
  ): Promise<AcpPermissionOutcome> {
    let outcome: AcpPermissionOutcome = 'reject_once';
    try {
      const response = (await this.channel.request(
        'session/request_permission',
        {
          sessionId: request.sessionId,
          toolCall: { toolCallId: request.toolCallId ?? randomUUID(), title: request.title },
          options: request.options.map((option) => ({ ...option, kind: option.optionId })),
        },
        { timeoutMs: this.options.permissionTimeoutMs ?? 120_000, signal },
      )) as { outcome?: { outcome?: unknown; optionId?: unknown } } | undefined;
      const selected = response?.outcome;
      if (selected?.outcome === 'selected' || selected?.outcome === undefined) {
        outcome =
          request.options.find((option) => option.optionId === selected?.optionId)?.optionId ??
          'reject_once';
      }
    } catch {
      outcome = 'reject_once';
    }
    await this.options.eventLogger?.recordAudit({
      level: 'info',
      domain: 'host.acp-server',
      event: 'acp.permission_decided',
      sessionId: request.sessionId,
      fields: {
        acpClientName: this.clientName,
        acpMethod: 'session/request_permission',
        status: outcome,
      },
    });
    return outcome;
  }
}

/** 展示命令、参数和变量名；凭据值留在挂载配置里，HTTP 查询参数不进入审批卡。 */
function describeMcpApproval(server: AcpMcpServer): string {
  if (server.type === 'http') {
    const url = new URL(server.url!);
    const headers = Object.keys(server.headers ?? {});
    return `Connect MCP ${server.name} to ${url.origin}${url.pathname}${headers.length ? ` · Headers: ${headers.join(', ')}` : ''}`;
  }
  const command = [server.command!, ...(server.args ?? [])]
    .map((arg) => JSON.stringify(redactCommonSecrets(arg)))
    .join(' ');
  const env = Object.keys(server.env ?? {});
  return `Start MCP ${server.name}: ${truncateForDisplay(command, ACP_TOOL_PREVIEW_CHARS)}${env.length ? ` · Env: ${env.join(', ')}` : ''}`;
}

/** 提取 ACP prompt 数组中的文本与图片；未知块忽略，图片只保留 ACP 标准字段。 */
function extractPromptContent(prompt: unknown): AcpPromptContent {
  if (typeof prompt === 'string') return { text: prompt, images: [] };
  if (!Array.isArray(prompt)) return { text: '', images: [] };
  const texts: string[] = [];
  const images: AcpPromptImage[] = [];
  for (const block of prompt) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') {
      texts.push(record.text);
      continue;
    }
    if (
      record.type === 'image' &&
      typeof record.data === 'string' &&
      typeof record.mimeType === 'string'
    ) {
      images.push({
        data: record.data,
        mimeType: record.mimeType,
        ...(typeof record.name === 'string' ? { name: record.name } : {}),
      });
    }
  }
  return { text: texts.join('\n'), images };
}

/** 单行脱敏展示：折叠控制字符并限制长度，审批卡不泄露多行命令或超长 URL。 */
function truncateForDisplay(value: string, maximum: number): string {
  const normalized = Array.from(value, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('');
  return Array.from(normalized).slice(0, maximum).join('');
}
