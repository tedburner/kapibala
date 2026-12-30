import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type AgentMetadata,
  AgentRegistry,
  CrossProjectSessionCatalog,
  type ImageMediaType,
  type QuestionResolution,
  SessionManager,
  SessionReferenceReader,
  isSamePath,
} from '@kiturone/kapibala';
import { loadBuiltinSqlite } from '@kiturone/kapibala-host/host';
import {
  BlobStore,
  CheckpointService,
  ExecutionRootCoordinator,
  ExternalSessionService,
  HooksConfigService,
  HostObservabilityHub,
  LspService,
  PermissionsConfigService,
  PluginsService,
  ProjectMemoryStore,
  WorktreeError,
  WorktreeService,
  detectProjectRoot,
  getCliAgentRoots,
  importAgents,
  isProjectTrusted,
  loadSettings,
  scanImportableAgents,
  v0117HostApi,
} from '@kiturone/kapibala-host/internal';
import {
  DEFAULT_LIMITS,
  type JsonValue,
  type PendingApproval,
  SERVER_CAPABILITIES,
  type WireRequest,
  negotiateProtocol,
} from '@kiturone/kapibala-host/protocol';
import { RpcPeer } from '@kiturone/kapibala-host/transport';
import type { LocalTransport } from '@kiturone/kapibala-host/transport';
import { describeApproval } from './approval-description.js';
import { RpcApprovalChannel } from './approval.js';
import { LocalBotMethods, isBotMethod } from './bots.js';
import { LocalHostError } from './errors.js';
import { projectLiveEventsForClient } from './events.js';
import {
  toExternalHarnessWire,
  toExternalProbeWire,
  toExternalSessionWire,
  toExternalSnapshotWire,
  toExternalTemplateWire,
} from './external-wire.js';
import { createHostInsightsService } from './insights.js';
import { projectCaps, projectSummary } from './project-summary.js';
import { redactText, sanitizeDisplayText } from './redaction.js';
import { type RegisteredSession, SessionRegistry } from './registry.js';
import { loadCredentialSecrets } from './resources.js';
import { SnapshotPager } from './snapshots.js';
import { isSwarmRead, isSwarmRequest, swarmRequest } from './swarm.js';
import type { ResourceFactory } from './types.js';
import {
  createLocalHostCollaborationService,
  handleReferenceCandidates,
  handleReferenceRead,
  handleReferenceSearch,
  handleV0116Method,
} from './v0116-handlers.js';
import { handleV019LocalRpc } from './v019.js';
import { projectWatchListItems } from './watch-projection.js';
/** socket 必须提供 token；stdio 依赖父进程管道，不能公开到网络。 */
export interface LocalHostOptions extends ResourceFactory {
  token?: string;
  homeDir?: string;
  observability?: HostObservabilityHub;
  external?: ExternalSessionService;
  checkpoints?: CheckpointService;
  worktrees?: WorktreeService;
  onShutdown?(): void;
}

/** 相对工作区会隐式依赖宿主 cwd，直接按参数错误拒绝，避免身份漂移。 */
function requireAbsolute(value: string): void {
  if (!path.isAbsolute(value)) throw new Error('INVALID_PARAMS');
}

/** 将客户端传入的任意子目录或工作区路径统一解析为物理 Git 主仓根路径（Windows 8.3 短名经 native realpath 归一）。 */
function resolveCanonicalProjectRoot(rawRoot: string | undefined): string | undefined {
  if (!rawRoot) return undefined;
  try {
    return detectProjectRoot(fs.realpathSync.native(rawRoot));
  } catch {
    return detectProjectRoot(rawRoot);
  }
}

/** 来源身份摘要；协议与日志只暴露摘要，绝不透传绝对路径。 */
function agentSourceDigest(sourceRef: string): string {
  return createHash('sha256').update(sourceRef).digest('hex');
}

/** 抹除诊断中的物理路径，防止设置页或日志泄漏宿主目录。 */
function scrubAgentText(
  value: string,
  replacements: ReadonlyArray<readonly [string, string]>,
): string {
  let text = value;
  for (const [from, to] of replacements) {
    if (from) text = text.split(from).join(to);
  }
  return text.replace(/(?:[A-Za-z]:)?[\\/][^\s:'"]+/g, '<path>');
}

/** 装配设置页所需的代理目录；项目根与信任实时读取，不冻结启动期快照。 */
async function loadAgentDirectory(options: {
  homeDir: string;
  workspaceRoot?: string;
}) {
  const { settings } = loadSettings({ homeDir: options.homeDir });
  const projectRoot =
    resolveCanonicalProjectRoot(options.workspaceRoot) ?? detectProjectRoot(process.cwd());
  const projectTrusted = isProjectTrusted(settings, projectRoot);
  const registry = new AgentRegistry(
    getCliAgentRoots(settings, { homeDir: options.homeDir, projectRoot }),
  );
  await registry.refresh();
  return { settings, projectRoot, projectTrusted, registry };
}

/** 将代理元数据映射为 Wire 摘要；只保留来源类型，不暴露文件路径或正文。 */
function toWireAgent(agent: AgentMetadata, projectRoot: string) {
  const replacements: Array<readonly [string, string]> = [[projectRoot, '<project>']];
  return {
    name: agent.name,
    description: agent.description,
    mode: agent.mode,
    role: agent.role,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.tools ? { tools: [...agent.tools] } : {}),
    ...(agent.disallowedTools ? { disallowedTools: [...agent.disallowedTools] } : {}),
    ...(agent.skills ? { skills: [...agent.skills] } : {}),
    scope: agent.scope,
    origin: agent.provenance?.origin ?? 'kapibala',
    available: agent.available,
    ...(agent.unavailableReason
      ? { unavailableReason: scrubAgentText(agent.unavailableReason, replacements) }
      : {}),
    diagnostics: agent.available
      ? []
      : [
          {
            code: 'AGENT_UNAVAILABLE',
            level: 'warn' as const,
            message: scrubAgentText(agent.unavailableReason ?? '代理当前不可用', replacements),
          },
        ],
  };
}

/** 单连接并发分片上传 `media/stageBlob` 的最大在途条目数（防内存耗尽）。 */
const MAX_PENDING_MEDIA_UPLOADS_PER_CLIENT = 8;
/** 守护进程全局在途分片上传字符总预算（64 MiB，防多连接协同耗尽内存）。 */
const MAX_GLOBAL_STAGED_UPLOAD_CHARS = 64 * 1024 * 1024;
/** 单次分片上传会话最大保留时间（60s），超期自动清理。 */
const MEDIA_UPLOAD_TTL_MS = 60_000;
/** 单次分片重组 Base64 字符硬上限（覆盖 10 MiB 栅格图 + data URL 头）。 */
const MAX_MEDIA_UPLOAD_BASE64_CHARS = 14_000_000;
/** `media/readBlob` 未指定 `limit` 时的默认分片字符上限（512 KiB，严守 1 MiB 帧限）。 */
const DEFAULT_READ_BLOB_CHUNK_CHARS = 512_000;
/** `media/readBlob` 未指定 `offset` 时允许单帧直返的 Data URL 最大字符长度。 */
const SINGLE_FRAME_DATA_URL_MAX_CHARS = 700_000;
/** `media/readBlob` 编码结果短时 LRU 缓存条目上限与过期时间，避免分片读取反复整文件重读。 */
const READ_BLOB_CACHE_MAX_ENTRIES = 4;
const READ_BLOB_CACHE_TTL_MS = 30_000;
/** 守护进程允许同时挂起的 OAuth 环回回调监听上限，防端口与内存泄漏。 */
const MAX_CONCURRENT_OAUTH_FLOWS = 4;

interface PendingMediaUpload {
  readonly chunks: Array<string | undefined>;
  readonly totalChunks: number;
  receivedCount: number;
  totalChars: number;
  name?: string;
  sourcePath?: string;
  readonly createdAt: number;
}

/** 统一投影原生与外部会话的检查点摘要列表。 */
function mapCheckpointItems(
  items: ReadonlyArray<{
    readonly ordinal: number;
    readonly createdAt: number;
    readonly startTree: string;
    readonly endTree: string;
    readonly additions: number;
    readonly deletions: number;
    readonly changedFilesCount: number;
    readonly label?: string | null;
  }>,
) {
  return {
    items: items.map((item) => ({
      ordinal: item.ordinal,
      createdAt: item.createdAt,
      startTree: item.startTree,
      endTree: item.endTree,
      additions: item.additions,
      deletions: item.deletions,
      changedFilesCount: item.changedFilesCount,
      label: item.label ?? null,
    })),
  };
}

/** 统一投影原生与外部会话的检查点差异明细。 */
function mapCheckpointDiff(diff: {
  readonly available: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly truncated: boolean;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly status: string;
    readonly originalPath?: string | null;
    readonly additions: number;
    readonly deletions: number;
    readonly binary: boolean;
    readonly patch: string;
    readonly truncated: boolean;
  }>;
}) {
  return {
    available: diff.available,
    additions: diff.additions,
    deletions: diff.deletions,
    truncated: diff.truncated,
    files: diff.files.map((f) => ({
      path: f.path,
      status: f.status,
      originalPath: f.originalPath ?? null,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
      patch: f.patch,
      truncated: f.truncated,
    })),
  };
}

/** 统一投影原生与外部会话的检查点回滚结果。 */
function mapCheckpointRestoreOutcome(
  outcome:
    | { readonly status: 'conflict'; readonly conflicts: readonly string[] }
    | {
        readonly status: string;
        readonly restoredFiles: readonly string[];
        readonly deletedFiles: readonly string[];
      },
) {
  if ('conflicts' in outcome) {
    return {
      status: 'conflict' as const,
      restoredFiles: [],
      deletedFiles: [],
      conflicts: [...outcome.conflicts],
    };
  }
  return {
    status: outcome.status,
    restoredFiles: [...outcome.restoredFiles],
    deletedFiles: [...outcome.deletedFiles],
    conflicts: [],
  };
}

/** 判定客户端是否声明了任一 v0.1.6 协议能力（用于对 v0.1.4/v0.1.5 客户端隐藏新增结构属性）。 */
function hasV016Capability(caps: ReadonlySet<string>): boolean {
  return (
    caps.has('references') || caps.has('retry') || caps.has('worktree') || caps.has('checkpoint')
  );
}

/** 双向服务入口；同一注册表服务多个连接，所有业务调用均先完成初始化。 */
export class LocalHostServer {
  private readonly botMethods = new LocalBotMethods();
  /** 固定协议清单包含可选能力。连接只能请求本机可执行的子集，缺少 SQLite 不影响基础会话。 */
  readonly capabilities: readonly string[] = Object.freeze(
    SERVER_CAPABILITIES.filter(
      (cap) => cap !== 'sqlite_memory_index' || Boolean(loadBuiltinSqlite()),
    ),
  );
  readonly registry: SessionRegistry;
  readonly observability: HostObservabilityHub;
  readonly external: ExternalSessionService;
  readonly checkpoints: CheckpointService;
  readonly worktrees: WorktreeService;
  readonly blobStore: BlobStore;
  private readonly peers = new Map<string, RpcPeer>();
  private readonly peerCapabilities = new Map<string, ReadonlySet<string>>();
  /** 按项目真实路径缓存的 LSP 服务；熔断与批准状态必须跨请求保持。 */
  private readonly approvals = new Map<string, RpcApprovalChannel>();
  /** 挂起中的结构化提问（sessionId -> requestId -> 待决处理器）；仅声明 `'question'` 的活跃控制连接可挂起与应答。 */
  private readonly pendingQuestions = new Map<
    string,
    Map<string, { clientId: string; resolve: (res: QuestionResolution) => void }>
  >();
  /** 外部会话单控制者登记（sessionId -> clientId），防止非控制连接抢答审批或越权关闭。 */
  private readonly externalControllers = new Map<string, string>();
  /** 活跃 OAuth 环回回调服务集合（全局上限 4），停机时统一释放监听套接字。 */
  private readonly activeOAuthCallbacks = new Set<{ close(): void }>();
  /** 各活跃连接的会话订阅与分页器清理回调，供 `worktree/remove` 联动释放已关闭会话的残余状态。 */
  private readonly peerSessionCleanups = new Map<string, (sessionId: string) => void>();
  /** 全守护进程在途分片上传集合与字符总预算，配合 unref 定时器回收孤儿分片。 */
  private readonly clientStagedUploads = new Set<Map<string, PendingMediaUpload>>();
  private totalStagedUploadChars = 0;
  private uploadSweepTimer?: ReturnType<typeof setInterval>;
  /** `media/readBlob` 短时编码缓存（最多 4 项、30s TTL），消除分片读取引发的 O(N²) 磁盘重读。 */
  private readonly readBlobCache = new Map<string, { dataUrl: string; expiresAt: number }>();
  private readonly collaborationServices = new Map<
    string,
    ReturnType<typeof createLocalHostCollaborationService>
  >();
  private stopping = false;
  private stopped = false;
  private stoppedNotified = false;
  private shutdownTask?: Promise<void>;

  constructor(private readonly options: LocalHostOptions) {
    this.observability =
      options.observability ??
      new HostObservabilityHub({
        homeDir: options.homeDir,
        process: 'daemon',
      });
    const coordinator = options.worktrees?.coordinator ?? new ExecutionRootCoordinator();
    this.checkpoints =
      options.checkpoints ??
      new CheckpointService({
        homeDir: options.homeDir,
        eventLogger: this.observability.forDomain('host.checkpoint'),
      });
    this.worktrees =
      options.worktrees ??
      new WorktreeService({
        homeDir: options.homeDir,
        coordinator,
        eventLogger: this.observability.forDomain('host.worktree'),
      });
    this.external =
      options.external ??
      new ExternalSessionService({
        homeDir: options.homeDir,
        checkpoints: this.checkpoints,
        worktrees: this.worktrees,
        executionCoordinator: coordinator,
        eventLogger: this.observability.forDomain('host.external'),
      });
    this.blobStore = new BlobStore({
      homeDir: options.homeDir,
      eventLogger: this.observability.forDomain('core.media'),
    });
    this.registry = new SessionRegistry({
      create: options.create,
      approval: (entry) => {
        let channel = this.approvals.get(entry.sessionId);
        if (!channel) {
          channel = new RpcApprovalChannel({
            identity: (request) =>
              entry.controller
                ? {
                    sessionId: entry.sessionId,
                    streamEpoch: entry.streamEpoch,
                    controlEpoch: entry.controller.epoch,
                    runId: entry.active?.id ?? request?.subagentOrigin?.agentId ?? 'background',
                  }
                : undefined,
            describe: (request) => describeApproval(request, entry.resources.redact),
            redact: entry.resources.redact,
            includeSubagentOrigin: () => {
              const controllerId = entry.controller?.clientId;
              const caps = controllerId ? this.peerCapabilities.get(controllerId) : undefined;
              return Boolean(caps && hasV016Capability(caps));
            },
            includePermissionRules: () => {
              const controllerId = entry.controller?.clientId;
              const caps = controllerId ? this.peerCapabilities.get(controllerId) : undefined;
              return Boolean(caps?.has('permission-rules'));
            },
            closed: (approvalId) =>
              entry.feed.publish({
                type: 'approval_closed',
                payload: { approvalId },
                ...(entry.active ? { runId: entry.active.id } : {}),
              }),
            request: (prompt, signal) => {
              const peer = entry.controller && this.peers.get(entry.controller.clientId);
              if (!peer) throw new Error('CONTROL_REQUIRED');
              return peer.call('approval/request', prompt, signal);
            },
          });
          this.approvals.set(entry.sessionId, channel);
        }
        return channel;
      },
      question: (entry) => (request, signal) => {
        const controllerId = entry.controller?.clientId;
        const caps = controllerId ? this.peerCapabilities.get(controllerId) : undefined;
        if (!controllerId || !caps?.has('question') || !this.peers.has(controllerId)) {
          return Promise.resolve({ status: 'unavailable', answers: {} });
        }
        if (signal?.aborted) {
          return Promise.resolve({ status: 'skipped', answers: {} });
        }
        return new Promise<QuestionResolution>((resolve) => {
          let sessionMap = this.pendingQuestions.get(entry.sessionId);
          if (!sessionMap) {
            sessionMap = new Map();
            this.pendingQuestions.set(entry.sessionId, sessionMap);
          }
          const finish = (resolution: QuestionResolution) => {
            sessionMap?.delete(request.requestId);
            if (sessionMap && sessionMap.size === 0) {
              this.pendingQuestions.delete(entry.sessionId);
            }
            if (onAbort && signal) {
              signal.removeEventListener('abort', onAbort);
            }
            resolve(resolution);
          };
          const onAbort = signal ? () => finish({ status: 'skipped', answers: {} }) : undefined;
          if (onAbort && signal) {
            signal.addEventListener('abort', onAbort, { once: true });
          }
          sessionMap.set(request.requestId, {
            clientId: controllerId,
            resolve: finish,
          });
        });
      },
    });
  }

  /** 认证超时、慢连接或断线都撤销审批并等待该控制者运行清理。 */
  async accept(transport: LocalTransport): Promise<void> {
    if (this.stopping || this.peers.size >= DEFAULT_LIMITS.maxConnections) {
      await transport.close();
      return;
    }
    const clientId = randomUUID();
    let initialized = false;
    const negotiatedCapabilities = new Set<string>();
    const subscriptions = new Map<string, () => void>();
    const externalSubscriptions = new Map<string, () => void>();
    const stagedUploads = new Map<string, PendingMediaUpload>();
    const pager = new SnapshotPager();
    this.clientStagedUploads.add(stagedUploads);
    this.peerSessionCleanups.set(clientId, (sessionId) => {
      subscriptions.get(sessionId)?.();
      subscriptions.delete(sessionId);
      pager.forget(sessionId);
    });
    const requireSubscribedSession = (sessionId: string): RegisteredSession => {
      const entry = this.registry.get(sessionId);
      if (!subscriptions.has(sessionId)) {
        throw new LocalHostError('CONTROL_REQUIRED');
      }
      return entry;
    };
    const requireControlledSession = (params: {
      sessionId: string;
      streamEpoch?: string;
      controlEpoch?: string;
    }): RegisteredSession => {
      const entry = this.registry.get(params.sessionId);
      if (params.streamEpoch !== undefined && params.controlEpoch !== undefined) {
        const controlled = this.registry.control(params.sessionId, clientId, {
          sessionId: params.sessionId,
          streamEpoch: params.streamEpoch,
          controlEpoch: params.controlEpoch,
        });
        if (!subscriptions.has(controlled.sessionId)) {
          throw new LocalHostError('STALE_CONTROL');
        }
        return controlled;
      }
      if (!entry.controller || entry.controller.clientId !== clientId) {
        throw new LocalHostError('CONTROL_REQUIRED');
      }
      if (
        entry.closing ||
        !subscriptions.has(entry.sessionId) ||
        (params.streamEpoch !== undefined && params.streamEpoch !== entry.streamEpoch) ||
        (params.controlEpoch !== undefined && params.controlEpoch !== entry.controller.epoch)
      ) {
        throw new LocalHostError('STALE_CONTROL');
      }
      return entry;
    };
    const requireCapability = (capability: string): void => {
      if (!negotiatedCapabilities.has(capability)) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    };
    const getExtWireOpts = () => ({
      includeWorktree: negotiatedCapabilities.has('worktree'),
      includeDiffSummary: negotiatedCapabilities.has('checkpoint'),
    });
    /**
     * 统一校验 `permissions/*`、`hooks/*`、`plugins/*` 的会话授权与项目信任边界：
     * - 提供 `sessionId` 时读需已订阅、写需活跃控制权；
     * - 项目级写操作（`scope === 'project'`、`approveProject`）或无会话指定 `workspaceRoot` 的写操作均强制复核 `resolveTrustedWorkspace`。
     */
    const resolveConfigTarget = (
      params: {
        readonly sessionId?: string;
        readonly streamEpoch?: string;
        readonly controlEpoch?: string;
        readonly workspaceRoot?: string;
        readonly projectRoot?: string;
      },
      mode: 'read' | 'write',
      options?: { readonly requireProjectTrust?: boolean },
    ): { readonly entry?: RegisteredSession; readonly targetRoot?: string } => {
      if (params.workspaceRoot !== undefined) requireAbsolute(params.workspaceRoot);
      if (params.projectRoot !== undefined) requireAbsolute(params.projectRoot);
      const entry = params.sessionId
        ? mode === 'write'
          ? requireControlledSession({
              sessionId: params.sessionId,
              streamEpoch: params.streamEpoch,
              controlEpoch: params.controlEpoch,
            })
          : requireSubscribedSession(params.sessionId)
        : undefined;
      const rawRoot =
        params.projectRoot ?? params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
      if (mode === 'write') {
        if (options?.requireProjectTrust) {
          if (!rawRoot) throw new Error('INVALID_PARAMS');
          return { entry, targetRoot: this.resolveTrustedWorkspace(rawRoot).root };
        }
        if (!params.sessionId && rawRoot !== undefined) {
          return { entry, targetRoot: this.resolveTrustedWorkspace(rawRoot).root };
        }
      }
      return { entry, targetRoot: resolveCanonicalProjectRoot(rawRoot) };
    };
    /** 统一校验 `agents/*` 能力、会话权限与目录装配；写操作 `agents/importRun` 必须持有控制权并在项目域复核信任。 */
    const resolveAgentContext = async (
      params: {
        readonly sessionId?: string;
        readonly streamEpoch?: string;
        readonly controlEpoch?: string;
        readonly workspaceRoot?: string;
      },
      options: { readonly write?: boolean; readonly projectScope?: boolean } = {},
    ) => {
      requireCapability('custom-agents');
      if (params.workspaceRoot !== undefined) requireAbsolute(params.workspaceRoot);
      const entry = params.sessionId
        ? options.write
          ? requireControlledSession({
              sessionId: params.sessionId,
              streamEpoch: params.streamEpoch,
              controlEpoch: params.controlEpoch,
            })
          : requireSubscribedSession(params.sessionId)
        : undefined;
      const rawRoot = params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
      const trustedRoot =
        options.write && options.projectScope
          ? this.resolveTrustedWorkspace(rawRoot ?? detectProjectRoot(process.cwd())).root
          : rawRoot;
      const homeDir = this.options.homeDir ?? os.homedir();
      const directory = await loadAgentDirectory({ homeDir, workspaceRoot: trustedRoot });
      const replacements: Array<readonly [string, string]> = [
        [directory.projectRoot, '<project>'],
        [path.join(homeDir, '.kapibala'), '<home>'],
      ];
      return { homeDir, directory, replacements };
    };

    const timer = setTimeout(() => {
      void peer.close();
    }, DEFAULT_LIMITS.initializationTimeoutMs);
    const handle = async (request: WireRequest): Promise<JsonValue> => {
      if (request.method === 'initialize') {
        if (initialized) throw new Error('UNAUTHORIZED');
        if (this.options.token !== undefined) {
          const actual = Buffer.from(request.params.token ?? '');
          const expected = Buffer.from(this.options.token);
          if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
            throw new Error('UNAUTHORIZED');
        }
        const protocol = negotiateProtocol(request.params);
        if (
          !protocol.ok ||
          protocol.value.capabilities.some((cap) => !this.capabilities.includes(cap))
        )
          throw new Error('PROTOCOL_MISMATCH');
        initialized = true;
        for (const cap of protocol.value.capabilities) negotiatedCapabilities.add(cap);
        this.peerCapabilities.set(clientId, negotiatedCapabilities);
        clearTimeout(timer);
        return {
          ...protocol.value,
          serverInstanceId: this.registry.serverInstanceId,
          clientId,
          limits: { ...DEFAULT_LIMITS },
        };
      }
      if (!initialized) throw new Error('UNAUTHORIZED');
      if (this.stopping && request.method !== 'ping' && request.method !== 'host/shutdown')
        throw new Error('SHUTTING_DOWN');
      if (isBotMethod(request.method))
        return this.botMethods.call(
          request,
          negotiatedCapabilities,
          this.observability.logger,
          this.options.homeDir,
        );
      if (isSwarmRequest(request)) {
        requireCapability('swarm');
        const p = request.params;
        const readOnly = isSwarmRead(request);
        return swarmRequest(request, () => {
          const entry = readOnly
            ? requireSubscribedSession(p.sessionId)
            : this.registry.control(p.sessionId, clientId, p);
          this.resolveTrustedWorkspace(entry.projectRoot);
          return entry;
        });
      }
      switch (request.method) {
        case 'ping':
          return { alive: true, serverInstanceId: this.registry.serverInstanceId };
        case 'session/create': {
          requireAbsolute(request.params.workspaceRoot);
          if (request.params.worktree !== undefined) {
            requireCapability('worktree');
          }
          if (request.params.worktree?.enabled) {
            const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
            const created = await this.worktrees.create({
              projectRoot: root,
              ...(request.params.worktree.branch ? { branch: request.params.worktree.branch } : {}),
              ...(request.params.worktree.baseRef
                ? { baseRef: request.params.worktree.baseRef }
                : {}),
            });
            try {
              const opened = await this.registry.open(root, undefined, {
                worktree: created.binding,
              });
              if (!negotiatedCapabilities.has('worktree') && opened.worktree !== undefined) {
                const { worktree: _omitted, ...legacy } = opened;
                return legacy as unknown as JsonValue;
              }
              return opened as unknown as JsonValue;
            } catch (openErr) {
              await this.worktrees.remove({ id: created.record.id, force: true }).catch(() => {});
              throw openErr;
            }
          }
          const opened = await this.registry.open(request.params.workspaceRoot);
          if (!negotiatedCapabilities.has('worktree') && opened.worktree !== undefined) {
            const { worktree: _omitted, ...legacy } = opened;
            return legacy as unknown as JsonValue;
          }
          return opened as unknown as JsonValue;
        }
        case 'session/open': {
          requireAbsolute(request.params.workspaceRoot);
          const opened = await this.registry.open(
            request.params.workspaceRoot,
            request.params.conversationId,
          );
          if (!negotiatedCapabilities.has('worktree') && opened.worktree !== undefined) {
            const { worktree: _omitted, ...legacy } = opened;
            return legacy as unknown as JsonValue;
          }
          return opened as unknown as JsonValue;
        }
        case 'session/list': {
          requireAbsolute(request.params.workspaceRoot);
          const cursor = request.params.cursor;
          const page =
            cursor === undefined ? 1 : /^[1-9][0-9]*$/.test(cursor) ? Number(cursor) : Number.NaN;
          const limit = request.params.limit ?? 20;
          if (
            !Number.isSafeInteger(page) ||
            !Number.isSafeInteger(limit) ||
            limit < 1 ||
            limit > 50
          )
            throw new Error('INVALID_PARAMS');
          const manager = new SessionManager({
            workspaceRoot: request.params.workspaceRoot,
            homeDirectory: this.options.homeDir,
          });
          const result = await manager.list(page, { pageSize: limit });
          // 标题源自首条用户消息，与历史/审批共用同一套凭据替换与单行化规则。
          const secrets = loadCredentialSecrets(request.params.workspaceRoot, this.options.homeDir);
          const includeDelegation = hasV016Capability(negotiatedCapabilities);
          return {
            items: result.items.map((item) => {
              const parentTitle = item.delegation?.parentTitle
                ? sanitizeDisplayText(redactText(item.delegation.parentTitle, secrets), 200)
                : undefined;
              return {
                conversationId: item.conversationId,
                title: sanitizeDisplayText(redactText(item.title, secrets), 200) ?? '',
                ...(includeDelegation && item.delegation
                  ? {
                      delegation: {
                        parentSessionId: item.delegation.parentSessionId,
                        ...(parentTitle ? { parentTitle } : {}),
                        taskName:
                          sanitizeDisplayText(redactText(item.delegation.taskName, secrets), 200) ??
                          '',
                      },
                    }
                  : {}),
              };
            }),
            cursor: page < result.pages ? String(page + 1) : null,
          };
        }
        case 'session/attach': {
          if (
            request.params.serverInstanceId &&
            request.params.serverInstanceId !== this.registry.serverInstanceId
          )
            throw new Error('RESYNC_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (entry.active && !entry.live?.complete) throw new Error('RESYNC_REQUIRED');
          const includeRetry = negotiatedCapabilities.has('retry');
          const includeQuestion = negotiatedCapabilities.has('question');
          // 先捕获唯一可能失败的快照，再授予控制权；任何失败都不能让会话被本次连接占住。
          const page = pager.capture(entry.sessionId, {
            history: entry.resources.history(),
            live: entry.active
              ? projectLiveEventsForClient(
                  entry.live?.rawEvents ?? [],
                  {
                    includeRetry,
                    includeQuestion,
                  },
                  entry.live?.baseSeqByMask,
                )
              : [],
          });
          const newlyGranted = request.params.mode === 'control' && !entry.controller;
          try {
            const snapshot = this.registry.attach(
              request.params.sessionId,
              clientId,
              request.params.mode,
              this.pendingApprovals(entry.sessionId),
              { includeRetry, includeQuestion, capabilities: negotiatedCapabilities },
            );
            subscriptions.get(entry.sessionId)?.();
            subscriptions.set(
              entry.sessionId,
              entry.feed.subscribe((event) => peer.notify(event), {
                includeRetry,
                includeQuestion,
              }),
            );
            return { ...snapshot, ...page };
          } catch (error) {
            pager.forget(entry.sessionId);
            if (newlyGranted && entry.controller?.clientId === clientId)
              entry.controller = undefined;
            throw error;
          }
        }
        case 'session/snapshot': {
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          if (request.params.cursor)
            return { ...pager.read(request.params.sessionId, request.params.cursor) };
          const entry = this.registry.get(request.params.sessionId);
          if (entry.active && !entry.live?.complete) throw new Error('RESYNC_REQUIRED');
          const includeRetry = negotiatedCapabilities.has('retry');
          const includeQuestion = negotiatedCapabilities.has('question');
          const page = pager.capture(entry.sessionId, {
            history: entry.resources.history(),
            live: entry.active
              ? projectLiveEventsForClient(
                  entry.live?.rawEvents ?? [],
                  {
                    includeRetry,
                    includeQuestion,
                  },
                  entry.live?.baseSeqByMask,
                )
              : [],
          });
          return {
            ...this.registry.snapshot(entry, clientId, this.pendingApprovals(entry.sessionId), {
              includeRetry,
              includeQuestion,
            }),
            ...page,
          };
        }
        case 'session/detach': {
          subscriptions.get(request.params.sessionId)?.();
          subscriptions.delete(request.params.sessionId);
          pager.forget(request.params.sessionId);
          this.clearPendingQuestionsForSession(request.params.sessionId, clientId);
          // detach 控制者不能保留无人观察的写任务。
          await this.registry.disconnect(clientId, request.params.sessionId);
          return { detached: true };
        }
        case 'session/close': {
          // 先通过控制权与 idle 校验并完成关闭，再清理待答问题与订阅，避免关闭失败（如 SESSION_BUSY）误取消原轮次待答问题。
          await this.registry.close(request.params, clientId);
          this.clearPendingQuestionsForSession(request.params.sessionId);
          subscriptions.get(request.params.sessionId)?.();
          subscriptions.delete(request.params.sessionId);
          pager.forget(request.params.sessionId);
          this.approvals.get(request.params.sessionId)?.dispose();
          this.approvals.delete(request.params.sessionId);
          return { closed: true };
        }
        case 'run/start':
          if (request.params.references && request.params.references.length > 0) {
            requireCapability('references');
          }
          if (request.params.attachments && request.params.attachments.length > 0) {
            requireCapability('multimodal');
          }
          return this.registry.start(
            request.params,
            clientId,
            request.params.clientOperationId,
            request.params.input,
            request.params.references,
            request.params.attachments,
          );
        case 'media/stageBlob': {
          requireCapability('multimodal');
          const { base64, name, sourcePath, uploadId, chunkIndex, totalChunks } = request.params;
          const hasAnyChunkField =
            uploadId !== undefined || chunkIndex !== undefined || totalChunks !== undefined;
          let fullBase64 = base64;
          let finalName = name;
          let finalSourcePath = sourcePath;

          if (hasAnyChunkField) {
            if (
              uploadId === undefined ||
              chunkIndex === undefined ||
              totalChunks === undefined ||
              chunkIndex < 0 ||
              chunkIndex >= totalChunks ||
              totalChunks < 1 ||
              totalChunks > 64
            ) {
              throw new LocalHostError('INVALID_PARAMS');
            }
            this.pruneAllExpiredUploads();
            let pending = stagedUploads.get(uploadId);
            if (!pending) {
              if (stagedUploads.size >= MAX_PENDING_MEDIA_UPLOADS_PER_CLIENT) {
                throw new LocalHostError('RESOURCE_LIMIT');
              }
              pending = {
                chunks: new Array<string | undefined>(totalChunks),
                totalChunks,
                receivedCount: 0,
                totalChars: 0,
                name,
                sourcePath,
                createdAt: Date.now(),
              };
              stagedUploads.set(uploadId, pending);
            } else {
              if (pending.totalChunks !== totalChunks || pending.chunks[chunkIndex] !== undefined) {
                throw new LocalHostError('INVALID_PARAMS');
              }
              if (name !== undefined && pending.name === undefined) pending.name = name;
              if (sourcePath !== undefined && pending.sourcePath === undefined) {
                pending.sourcePath = sourcePath;
              }
            }
            if (
              pending.totalChars + base64.length > MAX_MEDIA_UPLOAD_BASE64_CHARS ||
              this.totalStagedUploadChars + base64.length > MAX_GLOBAL_STAGED_UPLOAD_CHARS
            ) {
              this.totalStagedUploadChars = Math.max(
                0,
                this.totalStagedUploadChars - pending.totalChars,
              );
              stagedUploads.delete(uploadId);
              this.stopUploadSweepTimerIfEmpty();
              throw new LocalHostError('RESOURCE_LIMIT');
            }
            pending.chunks[chunkIndex] = base64;
            pending.receivedCount += 1;
            pending.totalChars += base64.length;
            this.totalStagedUploadChars += base64.length;
            if (pending.receivedCount < pending.totalChunks) {
              this.ensureUploadSweepTimer();
              return {
                staged: false,
                uploadId,
                receivedChunks: pending.receivedCount,
                totalChunks: pending.totalChunks,
              } as unknown as JsonValue;
            }
            this.totalStagedUploadChars = Math.max(
              0,
              this.totalStagedUploadChars - pending.totalChars,
            );
            stagedUploads.delete(uploadId);
            this.stopUploadSweepTimerIfEmpty();
            fullBase64 = pending.chunks.join('');
            finalName = pending.name;
            finalSourcePath = pending.sourcePath;
          } else if (fullBase64.length > MAX_MEDIA_UPLOAD_BASE64_CHARS) {
            throw new LocalHostError('RESOURCE_LIMIT');
          }

          const staged = await this.blobStore.stageBase64(fullBase64, {
            name: finalName,
            sourcePath: finalSourcePath,
          });
          return {
            blobSha256: staged.blobSha256!,
            mediaType: staged.mediaType,
            byteLength: staged.byteLength,
            ...(staged.width !== undefined ? { width: staged.width } : {}),
            ...(staged.height !== undefined ? { height: staged.height } : {}),
            ...(staged.name !== undefined ? { name: staged.name } : {}),
            ...(staged.sourcePath !== undefined ? { sourcePath: staged.sourcePath } : {}),
          } as unknown as JsonValue;
        }
        case 'media/readBlob': {
          requireCapability('multimodal');
          const dataUrl = await this.readCachedBlobDataUrl(
            request.params.blobSha256,
            request.params.mediaType,
          );
          if (!dataUrl) {
            return { dataUrl: null } as unknown as JsonValue;
          }
          const { offset, limit } = request.params;
          if (offset !== undefined) {
            if (offset > dataUrl.length) {
              throw new LocalHostError('INVALID_PARAMS');
            }
            const chunkLimit = limit ?? DEFAULT_READ_BLOB_CHUNK_CHARS;
            const slice = dataUrl.slice(offset, offset + chunkLimit);
            const end = offset + slice.length;
            return {
              dataUrl: slice,
              totalLength: dataUrl.length,
              nextOffset: end < dataUrl.length ? end : null,
            } as unknown as JsonValue;
          }
          if (dataUrl.length <= SINGLE_FRAME_DATA_URL_MAX_CHARS) {
            return { dataUrl } as unknown as JsonValue;
          }
          const chunkLimit = limit ?? DEFAULT_READ_BLOB_CHUNK_CHARS;
          const slice = dataUrl.slice(0, chunkLimit);
          return {
            dataUrl: slice,
            totalLength: dataUrl.length,
            nextOffset: slice.length < dataUrl.length ? slice.length : null,
          } as unknown as JsonValue;
        }
        case 'session/setPermissionMode': {
          requireCapability('plan_mode');
          const p = request.params;
          if (p.permissionMode === 'plan') requireCapability('question');
          const entry = this.registry.control(p.sessionId, clientId, p);
          if (!entry.resources.setPlanMode) throw new Error('PROTOCOL_MISMATCH');
          if (entry.active) throw new Error('SESSION_BUSY');
          await entry.resources.setPlanMode(p.permissionMode);
          return { permissionMode: p.permissionMode };
        }
        case 'boards/list':
        case 'lsp/diagnosticsGet':
        case 'memory/indexStats':
        case 'memory/indexRebuild': {
          requireCapability(projectCaps[request.method]);
          const p = request.params;
          const entry = this.registry.control(p.sessionId, clientId, p);
          this.resolveTrustedWorkspace(entry.projectRoot);
          const home = this.options.homeDir ?? os.homedir();
          return projectSummary(request.method, entry, home, this.observability);
        }
        case 'run/steer': {
          requireCapability('queue_steer');
          const p = request.params;
          const entry = this.registry.control(p.sessionId, clientId, p);
          return {
            accepted:
              entry.active?.id === p.runId &&
              !!(await entry.resources.submitSteer?.(p.messageId, p.input)),
          };
        }
        case 'gtd/stateGet':
        case 'gtd/statePatch': {
          requireCapability('gtd_inbox');
          const ledger = new v0117HostApi.GtdLedgerService({
            homeDir: this.options.homeDir,
            logger: this.observability.logger,
          });
          if (request.method === 'gtd/stateGet') return ledger.getState() as unknown as JsonValue;
          const { sessionId, ...patch } = request.params;
          return { entry: ledger.patchSession(sessionId, patch) ?? null } as unknown as JsonValue;
        }
        case 'run/cancel':
          await this.registry.cancel(request.params, clientId, request.params.runId);
          return { cancellationRequested: true };
        case 'run/answerQuestion': {
          requireCapability('question');
          this.registry.control(request.params.sessionId, clientId, request.params);
          const pending = this.pendingQuestions
            .get(request.params.sessionId)
            ?.get(request.params.requestId);
          if (!pending || pending.clientId !== clientId) {
            throw new LocalHostError('INVALID_REQUEST');
          }
          pending.resolve(request.params.resolution);
          return { resolved: true };
        }
        case 'reference/candidates':
          return handleReferenceCandidates(
            this.v0116Ctx(requireCapability, clientId, subscriptions),
            request.params,
          );
        case 'reference/search':
          return handleReferenceSearch(
            this.v0116Ctx(requireCapability, clientId, subscriptions),
            request.params,
          );
        case 'reference/read':
          return handleReferenceRead(
            this.v0116Ctx(requireCapability, clientId, subscriptions),
            request.params,
          );
        case 'reference/readFile':
        case 'external/rename':
        case 'collaboration/start':
        case 'collaboration/get':
        case 'collaboration/report':
        case 'collaboration/resume':
        case 'collaboration/cancel':
          return handleV0116Method(
            this.v0116Ctx(requireCapability, clientId, subscriptions),
            request.method,
            request.params as never,
          );
        case 'checkpoint/list': {
          requireCapability('checkpoint');
          if (request.params.external) {
            requireCapability('external-session');
            return mapCheckpointItems(
              await this.external.listSessionCheckpoints(request.params.sessionId),
            );
          }
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.resources.checkpoints) throw new LocalHostError('INVALID_REQUEST');
          return mapCheckpointItems(await entry.resources.checkpoints());
        }
        case 'checkpoint/diff': {
          requireCapability('checkpoint');
          const { ordinal, fromOrdinal, toOrdinal, includeLiveWorktree } = request.params;
          const diffOpts = {
            ...(ordinal !== undefined ? { ordinal } : {}),
            ...(fromOrdinal !== undefined ? { fromOrdinal } : {}),
            ...(toOrdinal !== undefined ? { toOrdinal } : {}),
            ...(includeLiveWorktree !== undefined ? { includeLiveWorktree } : {}),
          };
          if (request.params.external) {
            requireCapability('external-session');
            return mapCheckpointDiff(
              await this.external.diffSessionCheckpoints({
                sessionId: request.params.sessionId,
                ...diffOpts,
              }),
            );
          }
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.resources.checkpointDiff) throw new LocalHostError('INVALID_REQUEST');
          return mapCheckpointDiff(await entry.resources.checkpointDiff(diffOpts));
        }
        case 'checkpoint/restore': {
          requireCapability('checkpoint');
          if (request.params.external) {
            requireCapability('external-session');
            const resolvedId = this.attachOrVerifyExternalController(
              request.params.sessionId,
              clientId,
            );
            return mapCheckpointRestoreOutcome(
              await this.external.restoreSessionCheckpoint({
                sessionId: resolvedId,
                targetOrdinal: request.params.targetOrdinal,
                ...(request.params.force !== undefined ? { force: request.params.force } : {}),
              }),
            );
          }
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.controller || entry.controller.clientId !== clientId) {
            throw new Error('CONTROL_REQUIRED');
          }
          const maybeEpochs = request.params as {
            streamEpoch?: string;
            controlEpoch?: string;
          };
          if (
            entry.closing ||
            !entry.streamEpoch ||
            !entry.controller.epoch ||
            !subscriptions.has(entry.sessionId) ||
            (maybeEpochs.streamEpoch !== undefined &&
              maybeEpochs.streamEpoch !== entry.streamEpoch) ||
            (maybeEpochs.controlEpoch !== undefined &&
              maybeEpochs.controlEpoch !== entry.controller.epoch)
          ) {
            throw new Error('STALE_CONTROL');
          }
          if (entry.active || entry.needsCleanup) throw new Error('SESSION_BUSY');
          if (!entry.resources.restoreCheckpoint) throw new LocalHostError('INVALID_REQUEST');
          return mapCheckpointRestoreOutcome(
            await entry.resources.restoreCheckpoint(
              request.params.targetOrdinal,
              request.params.force,
            ),
          );
        }
        case 'worktree/list': {
          requireCapability('worktree');
          const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
          const items = this.worktrees.list(root).map((rec) => ({
            id: rec.id,
            projectRoot: rec.projectRoot,
            worktreePath: rec.worktreePath,
            branch: rec.branch,
            baseRef: rec.baseRef,
            baseCommit: rec.baseCommit,
            createdAt: rec.createdAt,
          }));
          return { items };
        }
        case 'worktree/create': {
          requireCapability('worktree');
          const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
          const created = await this.worktrees.create({
            projectRoot: root,
            ...(request.params.name ? { name: request.params.name } : {}),
            ...(request.params.branch ? { branch: request.params.branch } : {}),
            ...(request.params.baseRef ? { baseRef: request.params.baseRef } : {}),
          });
          return {
            id: created.binding.id,
            projectRoot: created.binding.projectRoot,
            worktreePath: created.binding.worktreePath,
            branch: created.binding.branch,
            baseRef: created.binding.baseRef,
            baseCommit: created.binding.baseCommit,
            createdAt: created.binding.createdAt,
          };
        }
        case 'worktree/status': {
          requireCapability('worktree');
          const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
          this.requireOwnedWorktree(request.params.id, root);
          const status = await this.worktrees.status(request.params.id);
          return {
            id: status.id,
            projectRoot: status.projectRoot,
            worktreePath: status.worktreePath,
            branch: status.branch,
            baseRef: status.baseRef,
            baseCommit: status.baseCommit,
            headCommit: status.headCommit ?? null,
            exists: status.exists,
            linkVerified: status.linkVerified,
            dirty: status.dirty,
            untrackedCount: status.untrackedCount,
            aheadCount: status.aheadCount,
            behindCount: status.behindCount,
            additions: status.additions,
            deletions: status.deletions,
            changedFiles: status.changedFiles.map((f) => ({
              path: f.path,
              status: f.status,
              oldPath: f.oldPath ?? null,
              additions: f.additions,
              deletions: f.deletions,
              binary: f.binary,
            })),
          };
        }
        case 'worktree/diff': {
          requireCapability('worktree');
          const { root, secrets } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
          this.requireOwnedWorktree(request.params.id, root);
          const diff = await this.worktrees.diff(request.params.id);
          return {
            id: diff.id,
            branch: diff.branch,
            baseCommit: diff.baseCommit,
            headCommit: diff.headCommit,
            additions: diff.additions,
            deletions: diff.deletions,
            truncated: diff.truncated,
            files: diff.files.map((f) => ({
              path: redactText(f.path, secrets),
              status: f.status,
              originalPath: f.oldPath ? redactText(f.oldPath, secrets) : null,
              additions: f.additions,
              deletions: f.deletions,
              binary: f.binary,
              patch: redactText(f.patch, secrets),
              truncated: f.truncated,
            })),
          };
        }
        case 'worktree/previewMerge': {
          requireCapability('worktree');
          const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
          this.requireOwnedWorktree(request.params.id, root);
          const preview = await this.worktrees.previewMerge(request.params.id);
          return {
            worktreeId: preview.id,
            branch: preview.branch,
            baseRef: preview.targetBranch,
            aheadCount: preview.aheadCount,
            behindCount: preview.behindCount,
            worktreeDirty: preview.worktreeDirty,
            mainDirty: preview.mainDirty,
            canApply: preview.canApply,
            blockingReason: preview.blockingReason ?? null,
            additions: preview.additions,
            deletions: preview.deletions,
            previewToken: preview.previewToken,
            changedFiles: preview.changedFiles.map((f) => ({
              path: f.path,
              status: f.status,
              additions: f.additions,
              deletions: f.deletions,
            })),
          };
        }
        case 'worktree/applyMerge': {
          requireCapability('worktree');
          const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
          this.requireOwnedWorktree(request.params.id, root);
          const outcome = await this.worktrees.applyMerge({
            id: request.params.id,
            previewToken: request.params.previewToken,
            ...(request.params.commitMessage
              ? { commitMessage: request.params.commitMessage }
              : {}),
          });
          if (outcome.status === 'conflict') {
            return {
              status: 'conflict',
              mergedCommit: null,
              targetBranch: null,
              conflictedFiles: [...outcome.conflictedFiles],
            };
          }
          return {
            status: 'merged',
            mergedCommit: outcome.mergedCommit,
            targetBranch: outcome.targetBranch,
            conflictedFiles: [],
          };
        }
        case 'worktree/remove': {
          requireCapability('worktree');
          const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
          this.requireOwnedWorktree(request.params.id, root);
          const outcome = await this.worktrees.remove({
            id: request.params.id,
            ...(request.params.force !== undefined ? { force: request.params.force } : {}),
            onBeforeRemove: async (rec) => {
              const closedSessionIds = await this.registry.closeIdleSessionsInWorktree(
                rec.worktreePath,
              );
              for (const sessionId of closedSessionIds) {
                this.clearPendingQuestionsForSession(sessionId);
                for (const cleanup of this.peerSessionCleanups.values()) {
                  cleanup(sessionId);
                }
                this.approvals.get(sessionId)?.dispose();
                this.approvals.delete(sessionId);
              }
              const matchingExternal = this.external
                .listSessions(root)
                .filter(
                  (ext) =>
                    ext.status === 'idle' &&
                    ext.worktree &&
                    isSamePath(ext.worktree.worktreePath, rec.worktreePath),
                );
              for (const ext of matchingExternal) {
                await this.external.closeSession(ext.id, root).catch(() => {});
                this.externalControllers.delete(ext.id);
              }
            },
          });
          if (!outcome.removed) {
            return {
              removed: false,
              reason: outcome.reason,
              details: [...outcome.details],
            };
          }
          return {
            removed: true,
            reason: null,
            details: [],
          };
        }
        case 'watch/list': {
          // 与 session/snapshot 同门禁：先 attach 才允许读取该会话的观察面。
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          return {
            items: projectWatchListItems(
              entry.resources.watches?.list() ?? [],
              negotiatedCapabilities,
            ),
          };
        }
        case 'watch/cancel': {
          const entry = this.registry.control(request.params.sessionId, clientId, request.params);
          const watches = entry.resources.watches;
          // 未布置触发源的宿主明确拒绝，避免客户端把空操作当成已取消。
          if (!watches) throw new LocalHostError('INVALID_REQUEST');
          await watches.cancel(request.params.watchId);
          return { cancelled: true };
        }
        case 'evidence/read': {
          // 与 watch/list 同门禁：先 attach 才允许读取该会话的观察面。
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.resources.evidence) throw new LocalHostError('INVALID_REQUEST');
          // ViewEvidence 全部由 JSON 原生值组成；readonly 只是编译期约束，不改变 wire 形状。
          return (await entry.resources.evidence()) as unknown as JsonValue;
        }
        case 'context/inspect': {
          requireCapability('context-inspect');
          if (request.params.external) {
            requireCapability('external-session');
            return this.external.inspectContext(request.params.sessionId) as unknown as JsonValue;
          }
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.resources.inspectContext) throw new LocalHostError('INVALID_REQUEST');
          return (await entry.resources.inspectContext()) as unknown as JsonValue;
        }
        case 'external/harnesses': {
          requireCapability('external-session');
          const { harnesses, templates } = this.external.listHarnesses();
          return {
            harnesses: harnesses.map(toExternalHarnessWire),
            templates: templates.map(toExternalTemplateWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessSave': {
          requireCapability('external-session');
          const p = request.params;
          const harnesses = p.builtin
            ? this.external.saveBuiltinOverride(p.id, {
                ...(p.command !== undefined ? { command: p.command } : {}),
                ...(p.args !== undefined ? { args: p.args } : {}),
                ...(p.envFrom !== undefined ? { envFrom: p.envFrom } : {}),
                ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
              })
            : this.external.saveCustomHarness({
                id: p.id,
                name: p.name ?? p.id,
                command: p.command ?? '',
                args: p.args ?? [],
                ...(p.registryId ? { registryId: p.registryId } : {}),
                ...(p.envFrom ? { envFrom: p.envFrom } : {}),
                enabled: p.enabled ?? true,
              });
          return {
            harnesses: harnesses.map(toExternalHarnessWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessReset': {
          requireCapability('external-session');
          return {
            harnesses: this.external
              .resetBuiltinOverride(request.params.id)
              .map(toExternalHarnessWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessToggle': {
          requireCapability('external-session');
          return {
            harnesses: this.external
              .toggleHarness(request.params.id, request.params.enabled)
              .map(toExternalHarnessWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessDelete': {
          requireCapability('external-session');
          return {
            harnesses: this.external
              .deleteCustomHarness(request.params.id)
              .map(toExternalHarnessWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessTest': {
          requireCapability('external-session');
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const probe = await this.external.testHarness(
            request.params.id,
            request.params.workspaceRoot,
          );
          return toExternalProbeWire(probe) as unknown as JsonValue;
        }
        case 'external/list': {
          requireCapability('external-session');
          requireAbsolute(request.params.workspaceRoot);
          const extWireOpts = getExtWireOpts();
          return {
            items: this.external
              .listSessions(request.params.workspaceRoot)
              .map((item) => toExternalSessionWire(item, extWireOpts)),
          } as unknown as JsonValue;
        }
        case 'external/open': {
          requireCapability('external-session');
          requireAbsolute(request.params.workspaceRoot);
          const extWireOpts = getExtWireOpts();
          if (request.params.worktree !== undefined) {
            requireCapability('worktree');
          }
          if (request.params.worktree?.enabled) {
            const { root } = this.resolveTrustedWorkspace(request.params.workspaceRoot);
            const created = await this.worktrees.create({
              projectRoot: root,
              ...(request.params.title ? { name: request.params.title } : {}),
              ...(request.params.worktree.branch ? { branch: request.params.worktree.branch } : {}),
              ...(request.params.worktree.baseRef
                ? { baseRef: request.params.worktree.baseRef }
                : {}),
            });
            try {
              const snap = await this.external.openSession({
                projectRoot: root,
                workspaceRoot: created.binding.worktreePath,
                worktree: created.binding,
                harnessId: request.params.harnessId,
                ...(request.params.title ? { title: request.params.title } : {}),
              });
              this.externalControllers.set(snap.session.id, clientId);
              return toExternalSnapshotWire(snap, extWireOpts) as unknown as JsonValue;
            } catch (openErr) {
              await this.worktrees.remove({ id: created.record.id, force: true }).catch(() => {});
              throw openErr;
            }
          }
          const { worktree: _unusedWorktreeOpt, ...openParams } = request.params;
          const snap = await this.external.openSession(openParams);
          this.externalControllers.set(snap.session.id, clientId);
          return toExternalSnapshotWire(snap, extWireOpts) as unknown as JsonValue;
        }
        case 'external/attach': {
          requireCapability('external-session');
          const extWireOpts = getExtWireOpts();
          const snap = this.external.getSnapshot(request.params.sessionId);
          const resolvedId = snap.session.id;
          if (!this.externalControllers.has(resolvedId)) {
            this.externalControllers.set(resolvedId, clientId);
          }
          externalSubscriptions.get(resolvedId)?.();
          externalSubscriptions.set(
            resolvedId,
            this.external.subscribeSession(resolvedId, (nextSnap) => {
              peer.notifyExternal({
                sessionId: resolvedId,
                sequence: nextSnap.sequence,
                snapshot: toExternalSnapshotWire(nextSnap, extWireOpts),
              });
            }),
          );
          return toExternalSnapshotWire(snap, extWireOpts) as unknown as JsonValue;
        }
        case 'external/detach': {
          requireCapability('external-session');
          const resolvedId = this.external.resolveSessionId(request.params.sessionId);
          externalSubscriptions.get(resolvedId)?.();
          externalSubscriptions.delete(resolvedId);
          if (this.externalControllers.get(resolvedId) === clientId) {
            this.externalControllers.delete(resolvedId);
            await this.external.cancelSession(resolvedId).catch(() => {});
          }
          return { detached: true };
        }
        case 'external/snapshot': {
          requireCapability('external-session');
          return toExternalSnapshotWire(
            this.external.getSnapshot(request.params.sessionId),
            getExtWireOpts(),
          ) as unknown as JsonValue;
        }
        case 'external/prompt': {
          requireCapability('external-session');
          const resolvedId = this.attachOrVerifyExternalController(
            request.params.sessionId,
            clientId,
          );
          const snap = await this.external.promptSession({
            sessionId: resolvedId,
            text: request.params.text,
          });
          return toExternalSnapshotWire(snap, getExtWireOpts()) as unknown as JsonValue;
        }
        case 'external/approve': {
          requireCapability('external-session');
          const resolvedId = this.attachOrVerifyExternalController(
            request.params.sessionId,
            clientId,
          );
          await this.external.approveSession({
            ...request.params,
            sessionId: resolvedId,
          });
          return { resolved: true };
        }
        case 'external/cancel': {
          requireCapability('external-session');
          const resolvedId = this.external.resolveSessionId(request.params.sessionId);
          const owner = this.externalControllers.get(resolvedId);
          if (owner !== undefined && owner !== clientId) {
            throw new Error('CONTROL_REQUIRED');
          }
          await this.external.cancelSession(resolvedId);
          return { cancellationRequested: true };
        }
        case 'external/close': {
          requireCapability('external-session');
          const resolvedId = this.attachOrVerifyExternalController(
            request.params.sessionId,
            clientId,
          );
          await this.external.closeSession(resolvedId);
          this.externalControllers.delete(resolvedId);
          return { closed: true };
        }
        case 'external/delete': {
          requireCapability('external-session');
          const resolvedId = this.attachOrVerifyExternalController(
            request.params.sessionId,
            clientId,
          );
          externalSubscriptions.get(resolvedId)?.();
          externalSubscriptions.delete(resolvedId);
          const deleted = await this.external.deleteSession(resolvedId);
          this.externalControllers.delete(resolvedId);
          return { deleted };
        }
        case 'logs/query': {
          requireCapability('logs');
          const items = await this.observability.query(request.params);
          return { items } as unknown as JsonValue;
        }
        case 'logs/stats': {
          requireCapability('logs');
          return (await this.observability.stats()) as unknown as JsonValue;
        }
        case 'permissions/list':
        case 'permissions/upsert':
        case 'permissions/remove':
        case 'permissions/approveProject': {
          requireCapability('permission-rules');
          const isRead = request.method === 'permissions/list';
          const isProjectScope =
            request.method === 'permissions/approveProject' ||
            (request.method !== 'permissions/list' && request.params.scope === 'project');
          const { entry, targetRoot } = resolveConfigTarget(
            request.params,
            isRead ? 'read' : 'write',
            { requireProjectTrust: isProjectScope },
          );
          if (entry?.resources.permissions) {
            if (request.method === 'permissions/list') {
              return entry.resources.permissions.list() as unknown as JsonValue;
            }
            if (request.method === 'permissions/upsert') {
              return (await entry.resources.permissions.upsert(
                request.params.scope,
                request.params.rule,
              )) as unknown as JsonValue;
            }
            if (request.method === 'permissions/remove') {
              return (await entry.resources.permissions.remove(
                request.params.scope,
                request.params.ruleId,
              )) as unknown as JsonValue;
            }
            return (await entry.resources.permissions.approveProject(
              request.params.sha256,
            )) as unknown as JsonValue;
          }
          if (
            (request.method === 'permissions/upsert' || request.method === 'permissions/remove') &&
            request.params.scope === 'session'
          ) {
            throw new LocalHostError(
              'SESSION_NOT_FOUND',
              request.method === 'permissions/upsert'
                ? '写入会话级规则必须提供 sessionId'
                : '移除会话级规则必须提供 sessionId',
            );
          }
          const sessionKey = request.params.sessionId ?? 'local-host';
          const service = new PermissionsConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain('host.permission', sessionKey),
            sessionId: sessionKey,
          });
          if (request.method === 'permissions/list') {
            return service.getSnapshot() as unknown as JsonValue;
          }
          if (request.method === 'permissions/upsert') {
            if (request.params.scope === 'session') {
              throw new LocalHostError('SESSION_NOT_FOUND', '写入会话级规则必须提供 sessionId');
            }
            await service.upsertRule(request.params.scope, request.params.rule);
            if (request.params.rule.effect === 'deny') {
              this.registry.clearAllApprovalCaches();
            }
            return service.getSnapshot() as unknown as JsonValue;
          }
          if (request.method === 'permissions/remove') {
            if (request.params.scope === 'session') {
              throw new LocalHostError('SESSION_NOT_FOUND', '移除会话级规则必须提供 sessionId');
            }
            await service.removeRule(request.params.scope, request.params.ruleId);
            this.registry.clearAllApprovalCaches();
            return service.getSnapshot() as unknown as JsonValue;
          }
          return (await service.approveProject(request.params.sha256)) as unknown as JsonValue;
        }
        case 'hooks/list':
        case 'hooks/toggle':
        case 'hooks/approveProject': {
          requireCapability('hooks');
          const isRead = request.method === 'hooks/list';
          const requireProjectTrust =
            request.method === 'hooks/approveProject' ||
            (request.method === 'hooks/toggle' && request.params.scope === 'project');
          const { targetRoot } = resolveConfigTarget(request.params, isRead ? 'read' : 'write', {
            requireProjectTrust,
          });
          const sessionKey = request.params.sessionId ?? 'local-host';
          const service = new HooksConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain('host.hook', sessionKey),
            sessionId: sessionKey,
          });
          if (request.method === 'hooks/list') {
            return service.getSnapshot() as unknown as JsonValue;
          }
          if (request.method === 'hooks/toggle') {
            return (await service.setHookEnabled(
              request.params.hookId,
              request.params.enabled,
              request.params.scope,
            )) as unknown as JsonValue;
          }
          return (await service.approveProject(request.params.sha256)) as unknown as JsonValue;
        }
        case 'plugins/list':
        case 'plugins/toggle':
        case 'plugins/approveProject': {
          requireCapability('plugins');
          const isRead = request.method === 'plugins/list';
          const requireProjectTrust =
            request.method === 'plugins/approveProject' ||
            (request.method === 'plugins/toggle' && request.params.scope === 'project');
          const { targetRoot } = resolveConfigTarget(request.params, isRead ? 'read' : 'write', {
            requireProjectTrust,
          });
          const sessionKey = request.params.sessionId ?? 'local-host';
          const service = new PluginsService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain('host.plugin', sessionKey),
            sessionId: sessionKey,
          });
          const snap =
            request.method === 'plugins/list'
              ? service.getSnapshot()
              : request.method === 'plugins/toggle'
                ? service.togglePlugin(
                    request.params.pluginId,
                    request.params.scope,
                    request.params.enabled,
                  )
                : service.approveProjectPlugin(request.params.pluginId, request.params.sha256);
          return {
            projectTrusted: snap.projectTrusted,
            summaries: snap.summaries,
            diagnostics: snap.diagnostics,
          } as unknown as JsonValue;
        }
        case 'agents/list': {
          const { directory, replacements } = await resolveAgentContext(request.params);
          return {
            projectTrusted: directory.projectTrusted,
            agents: directory.registry
              .list({ includeUnavailable: true })
              .map((agent) => toWireAgent(agent, directory.projectRoot)),
            diagnostics: directory.registry.diagnostics.map((diagnostic) => ({
              code: diagnostic.code,
              level: diagnostic.level,
              message: scrubAgentText(diagnostic.message, replacements),
            })),
          } as unknown as JsonValue;
        }
        case 'agents/inspect': {
          const { directory } = await resolveAgentContext(request.params);
          const agent = directory.registry.get(request.params.name);
          if (!agent) throw new Error('AGENT_NOT_FOUND');
          const loaded = await directory.registry.load(request.params.name).catch(() => undefined);
          return {
            agent: toWireAgent(agent, directory.projectRoot),
            ...(loaded ? { instructionsPreview: loaded.body.slice(0, 4_000) } : {}),
          } as unknown as JsonValue;
        }
        case 'agents/importScan': {
          const { homeDir, directory, replacements } = await resolveAgentContext(request.params);
          if (request.params.scope === 'project' && !directory.projectTrusted) {
            throw new Error('PROJECT_NOT_TRUSTED');
          }
          const scan = await scanImportableAgents({
            homeDir,
            projectRoot: directory.projectRoot,
            projectTrusted: directory.projectTrusted,
            scope: request.params.scope,
          });
          return {
            scope: request.params.scope,
            candidates: scan.candidates.map((candidate) => ({
              harness: candidate.harness,
              name: candidate.name,
              description: candidate.description,
              mode: candidate.mode,
              origin: candidate.origin,
              files: candidate.files,
              bytes: candidate.bytes,
              strippedFields: [...candidate.strippedFields],
              conflict: candidate.conflict,
              sourceDigest: agentSourceDigest(candidate.sourceRef),
              ...(candidate.unpublished ? { unpublished: candidate.unpublished } : {}),
            })),
            diagnostics: scan.diagnostics.map((diagnostic) => ({
              code: diagnostic.code,
              level: diagnostic.level,
              message: scrubAgentText(diagnostic.message, replacements),
            })),
            partial: scan.partial,
          } as unknown as JsonValue;
        }
        case 'agents/importRun': {
          const { homeDir, directory } = await resolveAgentContext(request.params, {
            write: true,
            projectScope: request.params.scope === 'project',
          });
          const preview = await scanImportableAgents({
            homeDir,
            projectRoot: directory.projectRoot,
            projectTrusted: directory.projectTrusted,
            scope: request.params.scope,
          });
          const byDigest = new Map(
            preview.candidates.map((candidate) => [
              `${candidate.harness}:${candidate.name}:${agentSourceDigest(candidate.sourceRef)}`,
              candidate.sourceRef,
            ]),
          );
          const items = request.params.items.map((item) => ({
            harness: item.harness,
            name: item.name,
            expectedSourceRef:
              byDigest.get(`${item.harness}:${item.name}:${item.sourceDigest}`) ?? '<missing>',
          }));
          const result = await importAgents({
            homeDir,
            projectRoot: directory.projectRoot,
            projectTrusted: directory.projectTrusted,
            scope: request.params.scope,
            items,
            overwrite: request.params.overwrite === true,
          });
          return {
            scope: result.scope,
            items: result.items.map((item) => ({
              harness: item.harness,
              name: item.name,
              status: item.status,
              ...(item.message ? { message: item.message } : {}),
              ...(item.strippedFields ? { strippedFields: [...item.strippedFields] } : {}),
            })),
            imported: result.imported,
            unchanged: result.unchanged,
            skippedConflict: result.skippedConflict,
            skippedLimit: result.skippedLimit,
            failed: result.failed,
          } as unknown as JsonValue;
        }
        case 'memory/state': {
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const workspaceRoot =
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
          if (!workspaceRoot) throw new Error('INVALID_PARAMS');
          // 裸 workspaceRoot 与 session 推导根都必须实时复核信任态，避免跨桶读取未信任项目记忆。
          const root = this.resolveTrustedWorkspace(workspaceRoot).root;
          const state = await this.createMemoryStore(root).readIndex();
          return {
            path: state.path,
            content: state.content,
            bytes: state.bytes,
            lines: state.lines,
            truncated: state.truncated,
            exists: state.exists,
            maxLines: state.maxLines,
            maxBytes: state.maxBytes,
            files: state.files.map((file) => ({ ...file })),
          } as JsonValue;
        }
        case 'memory/write': {
          const entry = request.params.sessionId
            ? requireControlledSession({ sessionId: request.params.sessionId })
            : undefined;
          const workspaceRoot =
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
          if (!workspaceRoot) throw new Error('INVALID_PARAMS');
          const root = this.resolveTrustedWorkspace(workspaceRoot).root;
          const store = this.createMemoryStore(root);
          if (request.params.delete === true) {
            const removed = await store.remove(request.params.path ?? store.indexPath);
            if (!removed) throw new Error('MEMORY_NOT_FOUND');
            return {
              path: request.params.path ?? store.indexPath,
              bytes: 0,
              lines: 0,
              deleted: true,
            } as JsonValue;
          }
          if (typeof request.params.content !== 'string')
            throw new Error('MEMORY_CONTENT_REQUIRED');
          const written = await store.write(
            request.params.path ?? store.indexPath,
            request.params.content,
          );
          return {
            path: request.params.path ?? store.indexPath,
            bytes: written.bytes,
            lines: written.lines,
            deleted: false,
          } as JsonValue;
        }
        case 'insights/snapshot':
        case 'insights/rebuild': {
          const insights = createHostInsightsService({
            ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
            observability: this.observability,
          });
          const snapshot =
            request.method === 'insights/rebuild'
              ? insights.rebuild()
              : insights.snapshot(request.params.days ?? 7);
          return snapshot as unknown as JsonValue;
        }
        case 'lsp/status':
        case 'lsp/approve':
        case 'lsp/revoke': {
          const isMutation = request.method !== 'lsp/status';
          const entry = request.params.sessionId
            ? isMutation
              ? requireControlledSession({ sessionId: request.params.sessionId })
              : requireSubscribedSession(request.params.sessionId)
            : undefined;
          const workspaceRoot =
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
          if (!workspaceRoot) throw new Error('INVALID_PARAMS');
          const { root, home } = this.resolveTrustedWorkspace(workspaceRoot);
          const service = LspService.forProject({
            homeDirectory: home,
            projectRoot: root,
            eventLogger: this.observability.forDomain('host.lsp'),
          });
          if (request.method === 'lsp/approve')
            return service.approve(request.params.languageId) as unknown as JsonValue;
          if (request.method === 'lsp/revoke')
            return service.revoke(request.params.languageId) as unknown as JsonValue;
          return service.snapshot() as unknown as JsonValue;
        }
        case 'sandbox/status':
        case 'automation/list':
        case 'automation/create':
        case 'automation/update':
        case 'automation/delete':
        case 'automation/runNow':
        case 'automation/history':
        case 'mcp/oauthStatus':
        case 'mcp/oauthLogin':
        case 'mcp/oauthLogout': {
          return await handleV019LocalRpc(request, {
            ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
            observability: this.observability,
            requireCapability: (capability) => this.requireClientCapability(clientId, capability),
            resolveTrustedWorkspace: (workspaceRoot) => this.resolveTrustedWorkspace(workspaceRoot),
            assertOAuthCallbackCapacity: () => this.assertOAuthCallbackCapacity(),
            trackOAuthCallback: (callback) => this.trackOAuthCallback(callback),
          });
        }
        case 'host/shutdown':
          await this.stopRegistry();
          return { stopped: true };
        default:
          throw new Error('UNAUTHORIZED');
      }
    };
    const peer = new RpcPeer(transport, {
      prefix: 's',
      request: handle,
      responded: (request) => {
        if (request.method === 'host/shutdown') this.notifyStopped();
      },
      closed: async () => {
        clearTimeout(timer);
        for (const item of stagedUploads.values()) {
          this.totalStagedUploadChars = Math.max(0, this.totalStagedUploadChars - item.totalChars);
        }
        stagedUploads.clear();
        this.clientStagedUploads.delete(stagedUploads);
        this.stopUploadSweepTimerIfEmpty();
        this.peerSessionCleanups.delete(clientId);
        for (const unsubscribe of subscriptions.values()) unsubscribe();
        subscriptions.clear();
        for (const unsubscribe of externalSubscriptions.values()) unsubscribe();
        externalSubscriptions.clear();
        const ownedExternalIds: string[] = [];
        for (const [extId, ownerId] of this.externalControllers) {
          if (ownerId === clientId) {
            this.externalControllers.delete(extId);
            ownedExternalIds.push(extId);
          }
        }
        this.peers.delete(clientId);
        this.peerCapabilities.delete(clientId);
        this.clearPendingQuestionsForClient(clientId);
        await Promise.all([
          this.registry.disconnect(clientId),
          ...ownedExternalIds.map((extId) => this.external.cancelSession(extId).catch(() => {})),
        ]);
        // 响应可能因对端断开而未送达；清理成功后仍要通知宿主退出。
        if (this.stopping) {
          await this.shutdownTask?.catch(() => {});
          this.notifyStopped();
        }
      },
    });
    this.peers.set(clientId, peer);
    await peer.done.catch(() => {});
  }

  /** 按工作区根创建项目记忆存储；记忆路径由宿主统一解析，客户端只传摘要。 */
  private createMemoryStore(workspaceRoot: string): ProjectMemoryStore {
    return new ProjectMemoryStore({
      homeDirectory: this.options.homeDir ?? os.homedir(),
      workspaceRoot,
      eventLogger: this.observability.forDomain('host.memory'),
    });
  }

  /** 会话级能力声明门禁：客户端未在 `initialize` 中声明对应能力时拒绝新切片 RPC。 */
  private requireClientCapability(clientId: string, capability: string): void {
    const caps = this.peerCapabilities.get(clientId);
    if (!caps?.has(capability)) throw new Error('FORBIDDEN');
  }

  /**
   * 规范化跨会话引用目标目录并强制核查项目信任态，杜绝经只读引用接口探测未信任工作区或跨桶历史。
   */
  private resolveTrustedWorkspace(workspaceRoot: string): {
    root: string;
    home: string;
    secrets: string[];
  } {
    requireAbsolute(workspaceRoot);
    let physicalRoot: string;
    try {
      physicalRoot = detectProjectRoot(fs.realpathSync.native(workspaceRoot));
    } catch {
      throw new Error('INVALID_PARAMS');
    }
    const home = fs.realpathSync.native(this.options.homeDir ?? os.homedir());
    const loaded = loadSettings({ cwd: physicalRoot, homeDir: home, includeProject: false });
    if (!isProjectTrusted(loaded.settings, physicalRoot)) {
      throw new Error('TRUST_REQUIRED');
    }
    return {
      root: physicalRoot,
      home,
      secrets: loadCredentialSecrets(physicalRoot, home),
    };
  }

  /**
   * 校验目标工作树记录归属当前已信任工作区根，阻断跨项目通过 worktreeId 越权读取或合并。
   */
  private requireOwnedWorktree(id: string, projectRoot: string): void {
    const rec = this.worktrees.get(id);
    if (!rec || !isSamePath(rec.projectRoot, projectRoot)) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `Worktree '${id}' not found in workspace`);
    }
  }

  /**
   * 校验当前连接是否持有外部会话控制权（无活跃控制者时自动授予当前连接），
   * 杜绝非控制连接抢答审批或越权关闭他人正在运行的外部会话。
   */
  private attachOrVerifyExternalController(sessionIdOrPrefix: string, clientId: string): string {
    const resolvedId = this.external.resolveSessionId(sessionIdOrPrefix);
    const owner = this.externalControllers.get(resolvedId);
    if (owner !== undefined && owner !== clientId) {
      throw new Error('CONTROL_REQUIRED');
    }
    if (owner === undefined) {
      this.externalControllers.set(resolvedId, clientId);
    }
    return resolvedId;
  }

  /** 回收所有连接的超期在途分片并扣减全局预算；全部清空后自动停止清扫定时器。 */
  private pruneAllExpiredUploads(): void {
    const now = Date.now();
    for (const uploads of this.clientStagedUploads) {
      for (const [key, item] of uploads) {
        if (now - item.createdAt > MEDIA_UPLOAD_TTL_MS) {
          this.totalStagedUploadChars = Math.max(0, this.totalStagedUploadChars - item.totalChars);
          uploads.delete(key);
        }
      }
    }
    this.stopUploadSweepTimerIfEmpty();
  }

  /** 在存在在途分片上传时启动 unref 周期清理定时器，防止断线前的残片常驻内存。 */
  private ensureUploadSweepTimer(): void {
    if (this.uploadSweepTimer) return;
    this.uploadSweepTimer = setInterval(
      () => this.pruneAllExpiredUploads(),
      Math.floor(MEDIA_UPLOAD_TTL_MS / 2),
    );
    this.uploadSweepTimer.unref();
  }

  /** 全部在途分片清空后释放清扫定时器，避免空闲守护进程维持多余句柄。 */
  private stopUploadSweepTimerIfEmpty(): void {
    if (!this.uploadSweepTimer) return;
    for (const uploads of this.clientStagedUploads) {
      if (uploads.size > 0) return;
    }
    clearInterval(this.uploadSweepTimer);
    this.uploadSweepTimer = undefined;
  }

  /** 带短时 LRU 缓存读取 Blob Data URL，使 `media/readBlob` 多次分片仅读盘并编码一次。 */
  private async readCachedBlobDataUrl(
    blobSha256: string,
    mediaType: ImageMediaType,
  ): Promise<string | undefined> {
    const cacheKey = `${blobSha256}:${mediaType}`;
    const now = Date.now();
    const cached = this.readBlobCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        this.readBlobCache.delete(cacheKey);
        this.readBlobCache.set(cacheKey, cached);
        return cached.dataUrl;
      }
      this.readBlobCache.delete(cacheKey);
    }
    const dataUrl = await this.blobStore.readDataUrl(blobSha256, mediaType);
    if (!dataUrl) return undefined;
    for (const [k, v] of this.readBlobCache) {
      if (v.expiresAt <= now) this.readBlobCache.delete(k);
    }
    while (this.readBlobCache.size >= READ_BLOB_CACHE_MAX_ENTRIES) {
      const oldestKey = this.readBlobCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.readBlobCache.delete(oldestKey);
    }
    this.readBlobCache.set(cacheKey, { dataUrl, expiresAt: now + READ_BLOB_CACHE_TTL_MS });
    return dataUrl;
  }

  /** 预检活跃 OAuth 环回回调数量是否达到并发上限。 */
  private assertOAuthCallbackCapacity(): void {
    if (this.activeOAuthCallbacks.size >= MAX_CONCURRENT_OAUTH_FLOWS) {
      throw new LocalHostError('RESOURCE_LIMIT');
    }
  }

  /** 登记活跃 OAuth 环回回调服务并返回幂等释放函数；超限时拒绝登记。 */
  private trackOAuthCallback(callback: { close(): void }): () => void {
    this.assertOAuthCallbackCapacity();
    this.activeOAuthCallbacks.add(callback);
    return () => {
      this.activeOAuthCallbacks.delete(callback);
    };
  }

  /**
   * 首次调用创建可复用的清理任务；失败后清除任务，允许 host/shutdown 重试。
   * 成功后保持 stopping，除 ping/shutdown 外的业务请求继续返回 SHUTTING_DOWN。
   */
  private stopRegistry(): Promise<void> {
    this.stopping = true;
    this.shutdownTask ??= (async () => {
      if (this.uploadSweepTimer) {
        clearInterval(this.uploadSweepTimer);
        this.uploadSweepTimer = undefined;
      }
      this.readBlobCache.clear();
      for (const callback of this.activeOAuthCallbacks) {
        try {
          callback.close();
        } catch {
          /* 单个 OAuth 环回监听关闭失败不阻塞其余停机清理。 */
        }
      }
      this.activeOAuthCallbacks.clear();
      for (const approval of this.approvals.values()) approval.dispose();
      for (const sessionId of [...this.pendingQuestions.keys()]) {
        this.clearPendingQuestionsForSession(sessionId);
      }
      await Promise.all([this.registry.shutdown(), this.external.dispose()]);
      this.stopped = true;
    })().catch((error) => {
      this.shutdownTask = undefined;
      throw error;
    });
    return this.shutdownTask;
  }

  /** 审批通道按会话惰性创建；通道不存在即表示没有待审批。 */
  private pendingApprovals(sessionId: string): PendingApproval[] {
    return this.approvals.get(sessionId)?.pendingApprovals() ?? [];
  }

  private clearPendingQuestionsForSession(sessionId: string, onlyClientId?: string): void {
    const map = this.pendingQuestions.get(sessionId);
    if (!map) return;
    for (const [reqId, entry] of [...map.entries()]) {
      if (onlyClientId !== undefined && entry.clientId !== onlyClientId) continue;
      map.delete(reqId);
      entry.resolve({ status: 'unavailable', answers: {} });
    }
    if (map.size === 0) {
      this.pendingQuestions.delete(sessionId);
    }
  }

  private clearPendingQuestionsForClient(clientId: string): void {
    for (const sessionId of [...this.pendingQuestions.keys()]) {
      this.clearPendingQuestionsForSession(sessionId, clientId);
    }
  }

  /** 仅在资源清理成功后通知一次；响应未送达时由连接关闭路径补发。 */
  private notifyStopped(): void {
    if (!this.stopped || this.stoppedNotified) return;
    this.stoppedNotified = true;
    this.options.onShutdown?.();
  }

  private v0116Ctx(
    requireCapability: (cap: string) => void,
    clientId: string,
    subscriptions: ReadonlyMap<string, () => void>,
  ) {
    return {
      external: this.external,
      resolveTrustedWorkspace: this.resolveTrustedWorkspace.bind(this),
      requireCapability,
      verifyExternalControl: (sessionId: string) => {
        const isLive = this.external
          .listSessions()
          .some(
            (s) =>
              s.id === sessionId &&
              (s.status === 'running' || s.status === 'idle' || s.status === 'waiting_approval'),
          );
        if (isLive) this.attachOrVerifyExternalController(sessionId, clientId);
      },
      verifySessionControl: (sessionId: string, isExternal?: boolean) => {
        if (isExternal) {
          this.attachOrVerifyExternalController(sessionId, clientId);
          return;
        }
        try {
          this.registry.get(sessionId);
        } catch {
          return;
        }
        if (!subscriptions.has(sessionId)) throw new Error('CONTROL_REQUIRED');
      },
      broadcastCollaborationUpdate: (event: Parameters<RpcPeer['notifyCollaboration']>[0]) => {
        for (const [id, peer] of this.peers) {
          if (this.peerCapabilities.get(id)?.has('collaboration_review')) {
            peer.notifyCollaboration(event);
          }
        }
      },
      getCollaborationService: (homeDir: string) => {
        let svc = this.collaborationServices.get(homeDir);
        if (!svc) {
          svc = createLocalHostCollaborationService({
            homeDir,
            external: this.external,
            onUpdate: (event) => {
              for (const [id, peer] of this.peers) {
                if (this.peerCapabilities.get(id)?.has('collaboration_review')) {
                  peer.notifyCollaboration(event);
                }
              }
            },
          });
          this.collaborationServices.set(homeDir, svc);
        }
        return svc;
      },
    };
  }

  /** 显式关闭全部连接与资源；单步失败不跳过其余清理，全部尝试后传播首个错误。 */
  async shutdown(): Promise<void> {
    this.stopping = true;
    const failures: unknown[] = [];
    try {
      await this.stopRegistry();
    } catch (error) {
      failures.push(error);
    }
    const results = await Promise.allSettled([...this.peers.values()].map((peer) => peer.close()));
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
    this.approvals.clear();
    if (failures.length) throw failures[0];
  }
}
