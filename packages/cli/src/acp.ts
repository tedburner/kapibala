import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type ApprovalChannel,
  type ApprovalChoice,
  type ApprovalRequest,
  type EventLogger,
  type ImageBlock,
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

  /** `allow_always` 仅在请求允许会话级缓存时映射为 `allow_session`，否则退化为单次放行。 */
  async requestApproval(request: ApprovalRequest, _signal?: AbortSignal): Promise<ApprovalChoice> {
    if (!this.handler) return 'deny_once';
    const optionId = await this.handler({
      sessionId: '',
      title: `Allow ${request.toolName}?`,
      options: [
        { optionId: 'allow_once', name: 'Allow once' },
        { optionId: 'allow_always', name: 'Allow for this session' },
        { optionId: 'reject_once', name: 'Reject' },
      ],
    });
    if (optionId === 'allow_once') return 'allow_once';
    if (optionId === 'allow_always') return request.sessionAllowed ? 'allow_session' : 'allow_once';
    return 'deny_once';
  }
}

/** ACP `mcpServers` → MCP 宿主配置；只映射 ACP 标准字段，不落盘任何凭证。 */
function toServerConfig(server: AcpMcpServer): ServerConfig {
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
    private readonly bridge: AcpApprovalBridge,
    private readonly eventLogger: EventLogger,
    private readonly stageImage: (
      bytes: Uint8Array,
      meta: { name?: string },
    ) => Promise<ImageBlock>,
  ) {
    this.id = resources.conversationId;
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
            sessionUpdate: 'tool_call',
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

  /** 回放历史中的助手文本，供 `session/load` 恢复编辑器视图。 */
  replay(): readonly AcpSessionUpdate[] {
    const updates: AcpSessionUpdate[] = [];
    const history = this.resources.history() as Array<{
      role?: string;
      blocks?: Array<{ kind?: string; text?: string }>;
    }>;
    for (const message of history) {
      if (message.role !== 'assistant') continue;
      for (const block of message.blocks ?? []) {
        if (block.kind === 'text' && block.text) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: block.text },
          });
        }
      }
    }
    return updates;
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
  const settings = loadSettings({ cwd: defaultCwd, homeDir }).settings;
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
    const blobStore = new BlobStore({
      homeDir,
      eventLogger: observability.forDomain('core.media'),
      sessionId: 'acp',
    });
    const bridge = new AcpApprovalBridge();
    const created = await createManagedSessionResources({
      projectRoot,
      workspaceRoot: projectRoot,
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
    const mode = parseAcpMode(input.modeId ?? options.mode) ?? defaultMode;
    if (mode) await created.managed.configure({ mode });

    if (input.mcpServers.length) {
      const serversConfig: Record<string, ServerConfig> = {};
      for (const server of input.mcpServers) serversConfig[server.name] = toServerConfig(server);
      const allowed = new Set(input.mcpServers.map((server) => server.name));
      const plugin = createMcpPlugin(serversConfig, {
        name: 'acp-mcp',
        authorizer: async (descriptor) =>
          allowed.has(descriptor.serverName) ? 'allow_once' : 'deny_once',
        startupCache: new ServerStartupApprovalCache(),
        eventLogger: mcpLogger,
        sessionId: created.conversationId,
      });
      try {
        await created.managed.session.use(plugin);
      } catch (error) {
        await mcpLogger
          .record({
            level: 'warn',
            event: 'acp.mcp_mount_failed',
            sessionId: created.conversationId,
            fields: {
              acpMethod: 'session/new',
              acpMcpCount: input.mcpServers.length,
              error: error instanceof Error ? error.name : 'unknown',
            },
          })
          .catch(() => {});
      }
    }

    const stager = blobStore.createBlobStager(created.conversationId);
    return new CliAcpSession(created, bridge, acpLogger, (bytes, meta) =>
      Promise.resolve(stager(bytes, meta)),
    );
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
  };

  const server = new AcpServer(process.stdin, process.stdout, {
    factory,
    agentName: 'Kapibala',
    agentVersion: CLI_VERSION,
    defaultCwd,
    eventLogger: acpLogger,
    isProjectTrusted: (cwd) => {
      try {
        return isProjectTrusted(settings, detectProjectRoot(fs.realpathSync.native(cwd)));
      } catch {
        return false;
      }
    },
    mcpServerStatus: (mcpServer, cwd) => {
      const target = {
        name: mcpServer.name,
        source: 'project' as const,
        config: toServerConfig(mcpServer),
      };
      try {
        return approvalStoreFor(cwd).status(target).approved ? 'approved' : 'ask';
      } catch {
        return 'ask';
      }
    },
    onMcpApproval: (mcpServer, outcome, cwd) => {
      if (outcome !== 'allow_always') return;
      approvalStoreFor(cwd).approve({
        name: mcpServer.name,
        source: 'project',
        config: toServerConfig(mcpServer),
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
