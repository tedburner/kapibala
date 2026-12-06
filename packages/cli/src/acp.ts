import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type ApprovalChannel,
  type ApprovalChoice,
  type ApprovalRequest,
  type EventLogger,
  type ImageBlock,
  SessionManager,
  type SessionMode,
  WorkspaceLeaseCoordinator,
} from '@kiturone/kapibala';
import {
  type AcpAgentSession,
  type AcpMcpServer,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptContent,
  AcpServer,
  type AcpSessionFactory,
  type AcpSessionUpdate,
  BlobStore,
  HostObservabilityHub,
  McpServerApprovalStore,
  createManagedSessionResources,
  detectProjectRoot,
  isProjectTrusted,
  loadSettings,
} from '@kiturone/kapibala-host/internal';
import {
  type ServerConfig,
  ServerStartupApprovalCache,
  createMcpPlugin,
} from '@kiturone/kapibala-mcp';
import { CLI_VERSION } from './version.js';

/** `kpbl acp` 启动参数；全部可选，缺省回退当前目录与全局模型配置。 */
export interface AcpCommandOptions {
  readonly cwd?: string;
  readonly model?: string;
  readonly mode?: string;
}

/** ACP 模式 id → Core 权限模式；显式拒绝 FullAccess，避免编辑器静默提权。 */
const ACP_MODES: Record<string, SessionMode> = {
  approval: 'Approval',
  plan: 'Plan',
  auto: 'Auto',
};

/** 解析 `--mode` 或 `session/new(modeId)`；未知值与 FullAccess 一律启动失败，不静默降级。 */
export function parseAcpMode(value?: string): SessionMode | undefined {
  if (!value?.trim()) return undefined;
  const key = value.trim().toLowerCase();
  if (key === 'full-access' || key === 'fullaccess') {
    throw new Error('ACP 模式禁止静默启用 FullAccess；请改用 approval、plan 或 auto。');
  }
  const mode = ACP_MODES[key];
  if (!mode) throw new Error(`未知 ACP 模式: ${value}（可选 approval|plan|auto）`);
  return mode;
}

/** ACP 图片上限与宿主一致（单条消息 5 张），超出时在进入 Core 前拒绝。 */
const ACP_MAX_IMAGES = 5;

/**
 * 把 Core 审批桥接到 ACP `session/request_permission`。
 *
 * 边界：同一时刻只允许一轮 prompt，回调在轮次开始时注入、结束时清空；
 * 无回调（如会话初始化阶段的 MCP 启动）一律拒绝，绝不默认放行。
 */
class AcpApprovalBridge implements ApprovalChannel {
  private handler?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;

  /** 由当前活动轮次注入客户端审批回调。 */
  setHandler(handler?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>): void {
    this.handler = handler;
  }

  /** 只有声明了会话缓存的请求才可提供持续批准选项。 */
  async requestApproval(request: ApprovalRequest, _signal?: AbortSignal): Promise<ApprovalChoice> {
    if (!this.handler) return 'deny_once';
    const optionId = await this.handler({
      sessionId: '',
      title: `Allow ${request.toolName}?`,
      options: [
        { optionId: 'allow_once', name: 'Allow once' },
        ...(request.sessionAllowed
          ? [{ optionId: 'allow_always' as const, name: 'Allow for this session' }]
          : []),
        { optionId: 'reject_once', name: 'Reject' },
      ],
    });
    if (optionId === 'allow_once') return 'allow_once';
    if (optionId === 'allow_always' && request.sessionAllowed) return 'allow_session';
    return 'deny_once';
  }
}

/** stdio 使用 ACP 会话的物理工作目录，启动和审批摘要共用同一份配置。 */
function toServerConfig(server: AcpMcpServer, cwd: string): ServerConfig {
  if (server.type === 'http') {
    return {
      type: 'http',
      url: server.url ?? '',
      ...(server.headers ? { headers: server.headers } : {}),
    };
  }
  return {
    type: 'stdio',
    command: server.command ?? '',
    cwd,
    ...(server.args ? { args: server.args } : {}),
    ...(server.env ? { env: server.env } : {}),
  };
}

/** 会话适配器：把 `createManagedSessionResources` 的 SessionEvent 投影为 ACP 增量。 */
class CliAcpSession implements AcpAgentSession {
  readonly id: string;
  private controller?: AbortController;

  constructor(
    private readonly resources: Awaited<ReturnType<typeof createManagedSessionResources>>,
    private readonly cwd: string,
    private readonly bridge: AcpApprovalBridge,
    private readonly eventLogger: EventLogger,
    private readonly mcpLogger: EventLogger,
    private readonly stageImage: (
      bytes: Uint8Array,
      meta: { name?: string },
    ) => Promise<ImageBlock>,
  ) {
    this.id = resources.conversationId;
  }

  /** 挂载已经通过当前 ACP 会话审批的配置；取消时关闭半途启动的服务并清理本批工具。 */
  async mountMcpServers(servers: readonly AcpMcpServer[], signal?: AbortSignal): Promise<void> {
    if (servers.length === 0) return;
    signal?.throwIfAborted();
    const config = Object.fromEntries(
      servers.map((server) => [server.name, toServerConfig(server, this.cwd)]),
    );
    const plugin = createMcpPlugin(config, {
      name: 'acp-mcp',
      signal,
      authorizer: async (descriptor) =>
        Object.hasOwn(config, descriptor.serverName) ? 'allow_once' : 'deny_once',
      startupCache: new ServerStartupApprovalCache(),
      eventLogger: this.mcpLogger,
      sessionId: this.id,
    });
    try {
      await this.resources.managed.session.use({
        ...plugin,
        async setup(ctx) {
          await plugin.setup(ctx);
          if (signal?.aborted) {
            await plugin.teardown?.();
            for (const server of servers) ctx.tools.unregisterSource(`mcp:${server.name}`);
            signal.throwIfAborted();
          }
        },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      await this.mcpLogger
        .record({
          level: 'warn',
          event: 'acp.mcp_mount_failed',
          sessionId: this.id,
          fields: {
            acpMcpCount: servers.length,
            error: error instanceof Error ? error.name : 'unknown',
          },
        })
        .catch(() => {});
    }
  }

  async prompt(
    prompt: AcpPromptContent,
    onUpdate: (update: AcpSessionUpdate) => void,
    signal: AbortSignal,
    requestPermission: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>,
  ): Promise<{ stopReason: 'end_turn' | 'cancelled' | 'max_tokens' | 'refusal' }> {
    if (prompt.images.length > ACP_MAX_IMAGES) {
      throw new Error(`ACP 单条消息最多携带 ${ACP_MAX_IMAGES} 张图片`);
    }
    const attachments: ImageBlock[] = [];
    for (const image of prompt.images) {
      const bytes = Buffer.from(image.data, 'base64');
      if (bytes.byteLength === 0) throw new Error('ACP 图片 data 不是合法 Base64');
      attachments.push(
        await this.stageImage(bytes, {
          ...(image.name ? { name: image.name } : {}),
        }),
      );
    }
    if (attachments.length) {
      await this.eventLogger
        .recordAudit({
          level: 'info',
          domain: 'host.acp-server',
          event: 'acp.prompt_images',
          sessionId: this.id,
          fields: { acpMethod: 'session/prompt', imageCount: attachments.length },
        })
        .catch(() => {});
    }

    this.bridge.setHandler(requestPermission);
    const controller = new AbortController();
    this.controller = controller;
    const onAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });

    try {
      const input = prompt.text.trim() ? prompt.text : '请查看附带的图片。';
      for await (const event of this.resources.run(input, controller.signal, undefined, {
        attachments,
      })) {
        if (event.type === 'text_delta') {
          onUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: event.text },
          });
          continue;
        }
        if (event.type === 'tool_start') {
          onUpdate({
            sessionUpdate: 'tool_call',
            toolCallId: event.id,
            title: event.name,
            status: 'in_progress',
          });
          continue;
        }
        if (event.type === 'tool_finish') {
          onUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId: event.id,
            title: event.name,
            status: event.isError ? 'failed' : 'completed',
          });
        }
      }
      if (controller.signal.aborted) return { stopReason: 'cancelled' };
      return { stopReason: 'end_turn' };
    } catch (error) {
      if (controller.signal.aborted || (error as { name?: string })?.name === 'AbortError') {
        return { stopReason: 'cancelled' };
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.bridge.setHandler(undefined);
      if (this.controller === controller) this.controller = undefined;
    }
  }

  /** 取消当前轮次：先中止信号，再让宿主清理在途工具事务并等待落盘。 */
  cancel(): void {
    this.controller?.abort();
    void this.resources.managed.cancel().catch(() => {});
  }

  /** 依历史顺序回放已脱敏的问答正文；管理器的内部控制记录不进入编辑器对话。 */
  replay(): readonly AcpSessionUpdate[] {
    const updates: AcpSessionUpdate[] = [];
    const history = this.resources.history() as Array<{
      role?: string;
      blocks?: Array<{ kind?: string; text?: string }>;
    }>;
    for (const message of history) {
      if (message.role !== 'assistant' && message.role !== 'user') continue;
      for (const block of message.blocks ?? []) {
        if (block.kind === 'text' && block.text) {
          updates.push({
            sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
            content: { type: 'text', text: block.text },
          });
        }
      }
    }
    return updates;
  }

  async setMode(modeId: string): Promise<void> {
    const mode = parseAcpMode(modeId);
    if (!mode) throw new Error(`Unsupported ACP mode: ${modeId}`);
    await this.resources.managed.configure({ mode });
  }

  async setConfigOption(configId: string, value: string): Promise<void> {
    if (configId === 'mode') {
      await this.setMode(value);
      return;
    }
    if (configId === 'model') {
      await this.resources.managed.configure({ profileId: value });
      return;
    }
    throw new Error(`Unsupported ACP config option: ${configId}`);
  }

  async dispose(): Promise<void> {
    this.bridge.setHandler(undefined);
    await this.resources.dispose();
  }
}

/**
 * `kpbl acp` 入口：stdout 只输出 ACP JSON-RPC 帧，全部诊断日志走 stderr 与 `~/.kapibala/logs/`。
 *
 * 生命周期：stdin 结束或收到 SIGINT/SIGTERM 时关闭全部会话；审批、MCP 挂载与项目信任
 * 均按会话 cwd 独立裁决，不继承 CLI 交互式会话的授权缓存。
 */
export async function runAcpCommand(options: AcpCommandOptions = {}): Promise<void> {
  const homeDir = os.homedir();
  const defaultCwd = fs.realpathSync.native(path.resolve(options.cwd ?? process.cwd()));
  const defaultMode = parseAcpMode(options.mode);
  const observability = new HostObservabilityHub({
    homeDir,
    process: 'cli',
    onDiagnostic: (message) => console.error(`[kapibala] ${message}`),
  });
  const leases = new WorkspaceLeaseCoordinator();
  const acpLogger = observability.forDomain('host.acp-server');
  const mcpLogger = observability.forDomain('host.mcp');
  const approvalStores = new Map<string, McpServerApprovalStore>();

  /** 按项目根复用批准账本；项目根统一走 native realpath，避免 Windows 短名身份错位。 */
  const approvalStoreFor = (cwd: string): McpServerApprovalStore => {
    const projectRoot = detectProjectRoot(fs.realpathSync.native(cwd));
    const cached = approvalStores.get(projectRoot);
    if (cached) return cached;
    const created = new McpServerApprovalStore({
      homeDir,
      projectRoot,
      namespace: 'acp',
      eventLogger: mcpLogger,
      sessionId: 'acp',
    });
    approvalStores.set(projectRoot, created);
    return created;
  };

  const createSession = async (input: {
    cwd: string;
    modelId?: string;
    modeId?: string;
    mcpServers: readonly AcpMcpServer[];
    conversationId?: string;
  }): Promise<AcpAgentSession> => {
    const cwd = fs.realpathSync.native(input.cwd);
    const projectRoot = detectProjectRoot(cwd);
    const mode = parseAcpMode(input.modeId ?? options.mode) ?? defaultMode;
    const blobStore = new BlobStore({
      homeDir,
      eventLogger: observability.forDomain('core.media'),
      sessionId: 'acp',
    });
    const bridge = new AcpApprovalBridge();
    const created = await createManagedSessionResources({
      projectRoot,
      workspaceRoot: cwd,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...((input.modelId ?? options.model)
        ? { initialProfileId: (input.modelId ?? options.model) as string }
        : {}),
      homeDirectory: homeDir,
      approvalChannel: bridge,
      leaseCoordinator: leases,
      observability,
      process: 'cli',
      blobStore,
    });
    const stager = blobStore.createBlobStager(created.conversationId);
    const session = new CliAcpSession(created, cwd, bridge, acpLogger, mcpLogger, (bytes, meta) =>
      Promise.resolve(stager(bytes, meta)),
    );
    try {
      if (mode) await created.managed.configure({ mode });
      await session.mountMcpServers(input.mcpServers);
      return session;
    } catch (error) {
      await session.dispose().catch(() => {});
      throw error;
    }
  };

  const factory: AcpSessionFactory = {
    async create(input) {
      return createSession(input);
    },
    async load(input) {
      try {
        return await createSession({
          cwd: input.cwd,
          mcpServers: input.mcpServers,
          conversationId: input.sessionId,
        });
      } catch (error) {
        if ((error as { code?: string })?.code === 'SESSION_NOT_FOUND') return undefined;
        throw error;
      }
    },
    async list(input) {
      const cwd = fs.realpathSync.native(input.cwd);
      const projectRoot = detectProjectRoot(cwd);
      const manager = new SessionManager({
        workspaceRoot: projectRoot,
        homeDirectory: homeDir,
        projectRootMode: 'exact',
      });
      const { items } = await manager.list();
      const limit = input.limit ?? 20;
      const sessions = items.slice(0, limit).map((item) => ({
        sessionId: item.conversationId,
        cwd,
        ...(item.title ? { title: item.title } : {}),
        ...(item.lastActivityAt ? { updatedAt: new Date(item.lastActivityAt).toISOString() } : {}),
      }));
      return { sessions, nextCursor: null };
    },
  };

  const server = new AcpServer(process.stdin, process.stdout, {
    factory,
    agentName: 'Kapibala',
    agentVersion: CLI_VERSION,
    defaultCwd,
    eventLogger: acpLogger,
    isProjectTrusted: (cwd) => {
      try {
        const root = detectProjectRoot(fs.realpathSync.native(cwd));
        return isProjectTrusted(loadSettings({ homeDir, includeProject: false }).settings, root);
      } catch {
        return false;
      }
    },
    mcpServerStatus: (mcpServer, cwd) => {
      try {
        const config = toServerConfig(mcpServer, fs.realpathSync.native(cwd));
        return approvalStoreFor(cwd).status({ name: mcpServer.name, source: 'project', config })
          .approved
          ? 'approved'
          : 'ask';
      } catch {
        return 'ask';
      }
    },
    onMcpApproval: (mcpServer, outcome, cwd) => {
      if (outcome !== 'allow_always') return;
      approvalStoreFor(cwd).approve({
        name: mcpServer.name,
        source: 'project',
        config: toServerConfig(mcpServer, fs.realpathSync.native(cwd)),
      });
    },
  });

  await new Promise<void>((resolve) => {
    const finish = () => resolve();
    process.stdin.once('end', finish);
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });
  await server.close();
}
