import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type AgentMetadata,
  AgentRegistry,
  CrossProjectSessionCatalog,
  type QuestionResolution,
  SessionManager,
  SessionReferenceReader,
  computeProjectKey,
  isSamePath,
} from '@kiturone/kapibala';
import {
  BUILTIN_PROFILES,
  BlobStore,
  CheckpointService,
  ExecutionRootCoordinator,
  ExternalSessionService,
  HooksConfigService,
  HostObservabilityHub,
  InsightsService,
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
} from '@kiturone/kapibala-host/internal';
import {
  DEFAULT_LIMITS,
  type JsonValue,
  type PendingApproval,
  type WireRequest,
  negotiateProtocol,
} from '@kiturone/kapibala-host/protocol';
import { RpcPeer } from '@kiturone/kapibala-host/transport';
import type { LocalTransport } from '@kiturone/kapibala-host/transport';
import { describeApproval } from './approval-description.js';
import { RpcApprovalChannel } from './approval.js';
import { LocalHostError } from './errors.js';
import { projectLiveEventsForClient } from './events.js';
import {
  toExternalHarnessWire,
  toExternalProbeWire,
  toExternalSessionWire,
  toExternalSnapshotWire,
  toExternalTemplateWire,
} from './external-wire.js';
import { redactText, sanitizeDisplayText } from './redaction.js';
import { type RegisteredSession, SessionRegistry } from './registry.js';
import { loadCredentialSecrets } from './resources.js';
import { SnapshotPager } from './snapshots.js';
import type { ResourceFactory } from './types.js';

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
/** 单次分片上传会话最大保留时间（60s），超期自动清理。 */
const MEDIA_UPLOAD_TTL_MS = 60_000;
/** 单次分片重组 Base64 字符硬上限（覆盖 10 MiB 栅格图 + data URL 头）。 */
const MAX_MEDIA_UPLOAD_BASE64_CHARS = 14_000_000;
/** `media/readBlob` 未指定 `limit` 时的默认分片字符上限（512 KiB，严守 1 MiB 帧限）。 */
const DEFAULT_READ_BLOB_CHUNK_CHARS = 512_000;
/** `media/readBlob` 未指定 `offset` 时允许单帧直返的 Data URL 最大字符长度。 */
const SINGLE_FRAME_DATA_URL_MAX_CHARS = 700_000;

interface PendingMediaUpload {
  readonly chunks: Array<string | undefined>;
  readonly totalChunks: number;
  receivedCount: number;
  totalChars: number;
  name?: string;
  sourcePath?: string;
  readonly createdAt: number;
}

/** 判定客户端是否声明了任一 v0.1.6 协议能力（用于对 v0.1.4/v0.1.5 客户端隐藏新增结构属性）。 */
function hasV016Capability(caps: ReadonlySet<string>): boolean {
  return (
    caps.has('references') || caps.has('retry') || caps.has('worktree') || caps.has('checkpoint')
  );
}

/** 双向服务入口；同一注册表服务多个连接，所有业务调用均先完成初始化。 */
export class LocalHostServer {
  readonly registry: SessionRegistry;
  readonly observability: HostObservabilityHub;
  readonly external: ExternalSessionService;
  readonly checkpoints: CheckpointService;
  readonly worktrees: WorktreeService;
  readonly blobStore: BlobStore;
  private readonly peers = new Map<string, RpcPeer>();
  private readonly peerCapabilities = new Map<string, ReadonlySet<string>>();
  /** 按项目真实路径缓存的 LSP 服务；熔断与批准状态必须跨请求保持。 */
  private readonly lspServices = new Map<string, LspService>();
  private readonly approvals = new Map<string, RpcApprovalChannel>();
  /** 挂起中的结构化提问（sessionId -> requestId -> 待决处理器）；仅声明 `'question'` 的活跃控制连接可挂起与应答。 */
  private readonly pendingQuestions = new Map<
    string,
    Map<string, { clientId: string; resolve: (res: QuestionResolution) => void }>
  >();
  /** 外部会话单控制者登记（sessionId -> clientId），防止非控制连接抢答审批或越权关闭。 */
  private readonly externalControllers = new Map<string, string>();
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
    const pruneExpiredUploads = (): void => {
      const now = Date.now();
      for (const [key, item] of stagedUploads) {
        if (now - item.createdAt > MEDIA_UPLOAD_TTL_MS) {
          stagedUploads.delete(key);
        }
      }
    };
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
    const requireExternalCapability = (): void => {
      if (!negotiatedCapabilities.has('external-session')) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    };
    const requireReferencesCapability = (): void => {
      if (!negotiatedCapabilities.has('references')) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    };
    const requireCheckpointCapability = (): void => {
      if (!negotiatedCapabilities.has('checkpoint')) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    };
    const requireWorktreeCapability = (): void => {
      if (!negotiatedCapabilities.has('worktree')) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    };
    const requireContextInspectCapability = (): void => {
      if (!negotiatedCapabilities.has('context-inspect')) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    };
    const requireQuestionCapability = (): void => {
      if (!negotiatedCapabilities.has('question')) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    };
    const requireMultimodalCapability = (): void => {
      if (!negotiatedCapabilities.has('multimodal')) {
        throw new Error('PROTOCOL_MISMATCH');
      }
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
        if (!protocol.ok) throw new Error('PROTOCOL_MISMATCH');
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
      switch (request.method) {
        case 'ping':
          return { alive: true, serverInstanceId: this.registry.serverInstanceId };
        case 'session/create': {
          requireAbsolute(request.params.workspaceRoot);
          if (request.params.worktree !== undefined) {
            requireWorktreeCapability();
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
            requireReferencesCapability();
          }
          if (request.params.attachments && request.params.attachments.length > 0) {
            requireMultimodalCapability();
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
          requireMultimodalCapability();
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
            pruneExpiredUploads();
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
            if (pending.totalChars + base64.length > MAX_MEDIA_UPLOAD_BASE64_CHARS) {
              stagedUploads.delete(uploadId);
              throw new LocalHostError('RESOURCE_LIMIT');
            }
            pending.chunks[chunkIndex] = base64;
            pending.receivedCount += 1;
            pending.totalChars += base64.length;
            if (pending.receivedCount < pending.totalChunks) {
              return {
                staged: false,
                uploadId,
                receivedChunks: pending.receivedCount,
                totalChunks: pending.totalChunks,
              } as unknown as JsonValue;
            }
            stagedUploads.delete(uploadId);
            fullBase64 = pending.chunks.join('');
            finalName = pending.name;
            finalSourcePath = pending.sourcePath;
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
          requireMultimodalCapability();
          const dataUrl = await this.blobStore.readDataUrl(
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
        case 'run/cancel':
          await this.registry.cancel(request.params, clientId, request.params.runId);
          return { cancellationRequested: true };
        case 'run/answerQuestion': {
          requireQuestionCapability();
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
        case 'reference/candidates': {
          requireReferencesCapability();
          const { root, home, secrets } = this.resolveTrustedWorkspace(
            request.params.workspaceRoot,
          );
          const reader = new SessionReferenceReader({ homeDirectory: home });
          const candidates = await reader.listCandidates({
            projectRoot: root,
            ...(request.params.limit !== undefined ? { limit: request.params.limit } : {}),
          });
          return {
            items: candidates.map((item) => ({
              sessionId: item.sessionId,
              title: sanitizeDisplayText(redactText(item.title, secrets), 200) ?? '',
              lastActivityAt: item.lastActivityAt,
              messageCount: item.messageCount,
              ...(item.delegation ? { isDelegation: true } : {}),
            })),
          };
        }
        case 'reference/search': {
          requireReferencesCapability();
          const { root, home, secrets } = this.resolveTrustedWorkspace(
            request.params.workspaceRoot,
          );
          const rawQuery = request.params.query;
          const sanitizedQuery = rawQuery.trim().startsWith('re:')
            ? rawQuery
            : rawQuery.replace(/\bproject:\S+/gi, '').trim();
          if (!sanitizedQuery) return { hits: [] };
          const catalog = new CrossProjectSessionCatalog({ homeDirectory: home });
          const bucketKey = computeProjectKey(root);
          const bucketEntries = await catalog.scanSessions({
            projectKey: bucketKey,
            projectRoot: root,
          });
          const titleBySession = new Map(
            bucketEntries.map((entry) => [
              entry.conversationId,
              sanitizeDisplayText(redactText(entry.title, secrets), 200) ??
                entry.conversationId.slice(0, 8),
            ]),
          );
          const searchResult = await catalog.search(sanitizedQuery, {
            project: root,
            limit: request.params.limit ?? 20,
          });
          return {
            hits: searchResult.hits
              .filter((hit) => isSamePath(hit.projectRoot, root))
              .map((hit) => ({
                sessionId: hit.conversationId,
                title: titleBySession.get(hit.conversationId) ?? hit.conversationId.slice(0, 8),
                recordId: hit.recordId,
                branchId: hit.branchId,
                role: hit.role,
                snippet: sanitizeDisplayText(redactText(hit.snippet, secrets), 400) ?? '',
                timestamp: hit.timestamp,
              })),
          };
        }
        case 'reference/read': {
          requireReferencesCapability();
          const { root, home, secrets } = this.resolveTrustedWorkspace(
            request.params.workspaceRoot,
          );
          const reader = new SessionReferenceReader({ homeDirectory: home });
          const readResult = await reader.read({
            projectRoot: root,
            sessionId: request.params.sessionId,
            ...(request.params.recordIds ? { recordIds: request.params.recordIds } : {}),
            ...(request.params.branchId !== undefined ? { branchId: request.params.branchId } : {}),
            ...(request.params.limit !== undefined ? { limit: request.params.limit } : {}),
          });
          const title = readResult.title
            ? sanitizeDisplayText(redactText(readResult.title, secrets), 200)
            : undefined;
          return {
            sessionId: readResult.sessionId,
            ...(title ? { title } : {}),
            branchId: readResult.branchId,
            records: readResult.records.map((rec) => ({
              recordId: rec.recordId,
              role: rec.role,
              branchId: rec.branchId,
              timestamp: rec.timestamp,
              text: redactText(rec.text, secrets),
              truncated: rec.truncated,
            })),
            ...(readResult.partial ? { partial: readResult.partial } : {}),
          };
        }
        case 'checkpoint/list': {
          requireCheckpointCapability();
          if (request.params.external) {
            requireExternalCapability();
            const items = await this.external.listSessionCheckpoints(request.params.sessionId);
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
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.resources.checkpoints) throw new LocalHostError('INVALID_REQUEST');
          const items = await entry.resources.checkpoints();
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
        case 'checkpoint/diff': {
          requireCheckpointCapability();
          const { ordinal, fromOrdinal, toOrdinal, includeLiveWorktree } = request.params;
          if (request.params.external) {
            requireExternalCapability();
            const diff = await this.external.diffSessionCheckpoints({
              sessionId: request.params.sessionId,
              ...(ordinal !== undefined ? { ordinal } : {}),
              ...(fromOrdinal !== undefined ? { fromOrdinal } : {}),
              ...(toOrdinal !== undefined ? { toOrdinal } : {}),
              ...(includeLiveWorktree !== undefined ? { includeLiveWorktree } : {}),
            });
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
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.resources.checkpointDiff) throw new LocalHostError('INVALID_REQUEST');
          const diff = await entry.resources.checkpointDiff({
            ...(ordinal !== undefined ? { ordinal } : {}),
            ...(fromOrdinal !== undefined ? { fromOrdinal } : {}),
            ...(toOrdinal !== undefined ? { toOrdinal } : {}),
            ...(includeLiveWorktree !== undefined ? { includeLiveWorktree } : {}),
          });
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
        case 'checkpoint/restore': {
          requireCheckpointCapability();
          if (request.params.external) {
            requireExternalCapability();
            const resolvedId = this.attachOrVerifyExternalController(
              request.params.sessionId,
              clientId,
            );
            const outcome = await this.external.restoreSessionCheckpoint({
              sessionId: resolvedId,
              targetOrdinal: request.params.targetOrdinal,
              ...(request.params.force !== undefined ? { force: request.params.force } : {}),
            });
            if (outcome.status === 'conflict') {
              return {
                status: 'conflict',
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
          const outcome = await entry.resources.restoreCheckpoint(
            request.params.targetOrdinal,
            request.params.force,
          );
          if (outcome.status === 'conflict') {
            return {
              status: 'conflict',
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
        case 'worktree/list': {
          requireWorktreeCapability();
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
          requireWorktreeCapability();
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
          requireWorktreeCapability();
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
          requireWorktreeCapability();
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
          requireWorktreeCapability();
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
          requireWorktreeCapability();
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
          requireWorktreeCapability();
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
          // 兼容 v0.1.6 等未协商 process-watch/hooks/permission-rules 能力的 Wire v2 客户端：过滤掉旧版校验器不认识的 process_exit 监视项。
          const includeProcessExit =
            negotiatedCapabilities.has('process-watch') ||
            negotiatedCapabilities.has('hooks') ||
            negotiatedCapabilities.has('permission-rules');
          return {
            items: (entry.resources.watches?.list() ?? [])
              .filter((item) => includeProcessExit || item.kind !== 'process_exit')
              .map((item) => ({
                watchId: item.watchId,
                kind: item.kind,
                target: item.target,
                state: item.state,
                armedAt: item.armedAt,
                deadlineAt: item.deadlineAt,
                closedAt: item.closedAt ?? null,
                detail: item.detail ?? null,
              })),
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
          requireContextInspectCapability();
          if (request.params.external) {
            requireExternalCapability();
            return this.external.inspectContext(request.params.sessionId) as unknown as JsonValue;
          }
          if (!subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
          const entry = this.registry.get(request.params.sessionId);
          if (!entry.resources.inspectContext) throw new LocalHostError('INVALID_REQUEST');
          return (await entry.resources.inspectContext()) as unknown as JsonValue;
        }
        case 'external/harnesses': {
          requireExternalCapability();
          const { harnesses, templates } = this.external.listHarnesses();
          return {
            harnesses: harnesses.map(toExternalHarnessWire),
            templates: templates.map(toExternalTemplateWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessSave': {
          requireExternalCapability();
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
          requireExternalCapability();
          return {
            harnesses: this.external
              .resetBuiltinOverride(request.params.id)
              .map(toExternalHarnessWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessToggle': {
          requireExternalCapability();
          return {
            harnesses: this.external
              .toggleHarness(request.params.id, request.params.enabled)
              .map(toExternalHarnessWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessDelete': {
          requireExternalCapability();
          return {
            harnesses: this.external
              .deleteCustomHarness(request.params.id)
              .map(toExternalHarnessWire),
          } as unknown as JsonValue;
        }
        case 'external/harnessTest': {
          requireExternalCapability();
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
          requireExternalCapability();
          requireAbsolute(request.params.workspaceRoot);
          const extWireOpts = {
            includeWorktree: negotiatedCapabilities.has('worktree'),
            includeDiffSummary: negotiatedCapabilities.has('checkpoint'),
          };
          return {
            items: this.external
              .listSessions(request.params.workspaceRoot)
              .map((item) => toExternalSessionWire(item, extWireOpts)),
          } as unknown as JsonValue;
        }
        case 'external/open': {
          requireExternalCapability();
          requireAbsolute(request.params.workspaceRoot);
          const extWireOpts = {
            includeWorktree: negotiatedCapabilities.has('worktree'),
            includeDiffSummary: negotiatedCapabilities.has('checkpoint'),
          };
          if (request.params.worktree !== undefined) {
            requireWorktreeCapability();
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
          requireExternalCapability();
          const extWireOpts = {
            includeWorktree: negotiatedCapabilities.has('worktree'),
            includeDiffSummary: negotiatedCapabilities.has('checkpoint'),
          };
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
          requireExternalCapability();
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
          requireExternalCapability();
          const extWireOpts = {
            includeWorktree: negotiatedCapabilities.has('worktree'),
            includeDiffSummary: negotiatedCapabilities.has('checkpoint'),
          };
          return toExternalSnapshotWire(
            this.external.getSnapshot(request.params.sessionId),
            extWireOpts,
          ) as unknown as JsonValue;
        }
        case 'external/prompt': {
          requireExternalCapability();
          const extWireOpts = {
            includeWorktree: negotiatedCapabilities.has('worktree'),
            includeDiffSummary: negotiatedCapabilities.has('checkpoint'),
          };
          const resolvedId = this.attachOrVerifyExternalController(
            request.params.sessionId,
            clientId,
          );
          const snap = await this.external.promptSession({
            sessionId: resolvedId,
            text: request.params.text,
          });
          return toExternalSnapshotWire(snap, extWireOpts) as unknown as JsonValue;
        }
        case 'external/approve': {
          requireExternalCapability();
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
          requireExternalCapability();
          const resolvedId = this.external.resolveSessionId(request.params.sessionId);
          const owner = this.externalControllers.get(resolvedId);
          if (owner !== undefined && owner !== clientId) {
            throw new Error('CONTROL_REQUIRED');
          }
          await this.external.cancelSession(resolvedId);
          return { cancellationRequested: true };
        }
        case 'external/close': {
          requireExternalCapability();
          const resolvedId = this.attachOrVerifyExternalController(
            request.params.sessionId,
            clientId,
          );
          await this.external.closeSession(resolvedId);
          this.externalControllers.delete(resolvedId);
          return { closed: true };
        }
        case 'external/delete': {
          requireExternalCapability();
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
          if (!negotiatedCapabilities.has('logs')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          const items = await this.observability.query(request.params);
          return { items } as unknown as JsonValue;
        }
        case 'logs/stats': {
          if (!negotiatedCapabilities.has('logs')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          return (await this.observability.stats()) as unknown as JsonValue;
        }
        case 'permissions/list': {
          if (!negotiatedCapabilities.has('permission-rules')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          if (entry?.resources.permissions) {
            return entry.resources.permissions.list() as unknown as JsonValue;
          }
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          );
          const service = new PermissionsConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.permission',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          return service.getSnapshot() as unknown as JsonValue;
        }
        case 'permissions/upsert': {
          if (!negotiatedCapabilities.has('permission-rules')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireControlledSession({
                sessionId: request.params.sessionId,
                streamEpoch: request.params.streamEpoch,
                controlEpoch: request.params.controlEpoch,
              })
            : undefined;
          if (entry?.resources.permissions) {
            return (await entry.resources.permissions.upsert(
              request.params.scope,
              request.params.rule,
            )) as unknown as JsonValue;
          }
          if (request.params.scope === 'session') {
            throw new LocalHostError('SESSION_NOT_FOUND', '写入会话级规则必须提供 sessionId');
          }
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          );
          const service = new PermissionsConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.permission',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          await service.upsertRule(request.params.scope, request.params.rule);
          if (request.params.rule.effect === 'deny') {
            this.registry.clearAllApprovalCaches();
          }
          return service.getSnapshot() as unknown as JsonValue;
        }
        case 'permissions/remove': {
          if (!negotiatedCapabilities.has('permission-rules')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireControlledSession({
                sessionId: request.params.sessionId,
                streamEpoch: request.params.streamEpoch,
                controlEpoch: request.params.controlEpoch,
              })
            : undefined;
          if (entry?.resources.permissions) {
            return (await entry.resources.permissions.remove(
              request.params.scope,
              request.params.ruleId,
            )) as unknown as JsonValue;
          }
          if (request.params.scope === 'session') {
            throw new LocalHostError('SESSION_NOT_FOUND', '移除会话级规则必须提供 sessionId');
          }
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          );
          const service = new PermissionsConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.permission',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          await service.removeRule(request.params.scope, request.params.ruleId);
          this.registry.clearAllApprovalCaches();
          return service.getSnapshot() as unknown as JsonValue;
        }
        case 'permissions/approveProject': {
          if (!negotiatedCapabilities.has('permission-rules')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          if (request.params.projectRoot !== undefined) {
            requireAbsolute(request.params.projectRoot);
          }
          const entry = request.params.sessionId
            ? requireControlledSession({
                sessionId: request.params.sessionId,
                streamEpoch: request.params.streamEpoch,
                controlEpoch: request.params.controlEpoch,
              })
            : undefined;
          if (entry?.resources.permissions) {
            return (await entry.resources.permissions.approveProject(
              request.params.sha256,
            )) as unknown as JsonValue;
          }
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.projectRoot ??
              request.params.workspaceRoot ??
              entry?.projectRoot ??
              entry?.workspaceRoot,
          );
          const service = new PermissionsConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.permission',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          return (await service.approveProject(request.params.sha256)) as unknown as JsonValue;
        }
        case 'hooks/list': {
          if (!negotiatedCapabilities.has('hooks')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          );
          const service = new HooksConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.hook',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          return service.getSnapshot() as unknown as JsonValue;
        }
        case 'hooks/toggle': {
          if (!negotiatedCapabilities.has('hooks')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireControlledSession({
                sessionId: request.params.sessionId,
                streamEpoch: request.params.streamEpoch,
                controlEpoch: request.params.controlEpoch,
              })
            : undefined;
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          );
          const service = new HooksConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.hook',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          return (await service.setHookEnabled(
            request.params.hookId,
            request.params.enabled,
            request.params.scope,
          )) as unknown as JsonValue;
        }
        case 'hooks/approveProject': {
          if (!negotiatedCapabilities.has('hooks')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          if (request.params.projectRoot !== undefined) {
            requireAbsolute(request.params.projectRoot);
          }
          const entry = request.params.sessionId
            ? requireControlledSession({
                sessionId: request.params.sessionId,
                streamEpoch: request.params.streamEpoch,
                controlEpoch: request.params.controlEpoch,
              })
            : undefined;
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.projectRoot ??
              request.params.workspaceRoot ??
              entry?.projectRoot ??
              entry?.workspaceRoot,
          );
          const service = new HooksConfigService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.hook',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          return (await service.approveProject(request.params.sha256)) as unknown as JsonValue;
        }
        case 'plugins/list': {
          if (!negotiatedCapabilities.has('plugins')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          );
          const service = new PluginsService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.plugin',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          const snap = service.getSnapshot();
          return {
            projectTrusted: snap.projectTrusted,
            summaries: snap.summaries,
            diagnostics: snap.diagnostics,
          } as unknown as JsonValue;
        }
        case 'plugins/toggle': {
          if (!negotiatedCapabilities.has('plugins')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireControlledSession({
                sessionId: request.params.sessionId,
                streamEpoch: request.params.streamEpoch,
                controlEpoch: request.params.controlEpoch,
              })
            : undefined;
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          );
          const service = new PluginsService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.plugin',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          const snap = service.togglePlugin(
            request.params.pluginId,
            request.params.scope,
            request.params.enabled,
          );
          return {
            projectTrusted: snap.projectTrusted,
            summaries: snap.summaries,
            diagnostics: snap.diagnostics,
          } as unknown as JsonValue;
        }
        case 'plugins/approveProject': {
          if (!negotiatedCapabilities.has('plugins')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          if (request.params.projectRoot !== undefined) {
            requireAbsolute(request.params.projectRoot);
          }
          const entry = request.params.sessionId
            ? requireControlledSession({
                sessionId: request.params.sessionId,
                streamEpoch: request.params.streamEpoch,
                controlEpoch: request.params.controlEpoch,
              })
            : undefined;
          const targetRoot = resolveCanonicalProjectRoot(
            request.params.projectRoot ??
              request.params.workspaceRoot ??
              entry?.projectRoot ??
              entry?.workspaceRoot,
          );
          const service = new PluginsService({
            homeDir: this.options.homeDir,
            ...(targetRoot ? { projectRoot: targetRoot } : {}),
            eventLogger: this.observability.forDomain(
              'host.plugin',
              request.params.sessionId ?? 'local-host',
            ),
            sessionId: request.params.sessionId ?? 'local-host',
          });
          const snap = service.approveProjectPlugin(request.params.pluginId, request.params.sha256);
          return {
            projectTrusted: snap.projectTrusted,
            summaries: snap.summaries,
            diagnostics: snap.diagnostics,
          } as unknown as JsonValue;
        }
        case 'agents/list': {
          if (!negotiatedCapabilities.has('custom-agents')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const directory = await loadAgentDirectory({
            homeDir: this.options.homeDir ?? os.homedir(),
            workspaceRoot:
              request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          });
          const replacements: Array<readonly [string, string]> = [
            [directory.projectRoot, '<project>'],
            [path.join(this.options.homeDir ?? os.homedir(), '.kapibala'), '<home>'],
          ];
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
          if (!negotiatedCapabilities.has('custom-agents')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const directory = await loadAgentDirectory({
            homeDir: this.options.homeDir ?? os.homedir(),
            workspaceRoot:
              request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          });
          const agent = directory.registry.get(request.params.name);
          if (!agent) throw new Error('AGENT_NOT_FOUND');
          const loaded = await directory.registry.load(request.params.name).catch(() => undefined);
          return {
            agent: toWireAgent(agent, directory.projectRoot),
            ...(loaded ? { instructionsPreview: loaded.body.slice(0, 4_000) } : {}),
          } as unknown as JsonValue;
        }
        case 'agents/importScan': {
          if (!negotiatedCapabilities.has('custom-agents')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const directory = await loadAgentDirectory({
            homeDir: this.options.homeDir ?? os.homedir(),
            workspaceRoot:
              request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          });
          const replacements: Array<readonly [string, string]> = [
            [directory.projectRoot, '<project>'],
            [path.join(this.options.homeDir ?? os.homedir(), '.kapibala'), '<home>'],
          ];
          if (request.params.scope === 'project' && !directory.projectTrusted) {
            throw new Error('PROJECT_NOT_TRUSTED');
          }
          const scan = await scanImportableAgents({
            homeDir: this.options.homeDir ?? os.homedir(),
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
          if (!negotiatedCapabilities.has('custom-agents')) {
            throw new Error('PROTOCOL_MISMATCH');
          }
          if (request.params.workspaceRoot !== undefined) {
            requireAbsolute(request.params.workspaceRoot);
          }
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const directory = await loadAgentDirectory({
            homeDir: this.options.homeDir ?? os.homedir(),
            workspaceRoot:
              request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot,
          });
          if (request.params.scope === 'project' && !directory.projectTrusted) {
            throw new Error('PROJECT_NOT_TRUSTED');
          }
          const preview = await scanImportableAgents({
            homeDir: this.options.homeDir ?? os.homedir(),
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
            homeDir: this.options.homeDir ?? os.homedir(),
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
            ? requireSubscribedSession(request.params.sessionId)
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
          const insights = this.createInsightsService();
          const snapshot =
            request.method === 'insights/rebuild'
              ? insights.rebuild()
              : insights.snapshot(request.params.days ?? 7);
          return snapshot as unknown as JsonValue;
        }
        case 'lsp/status':
        case 'lsp/approve':
        case 'lsp/revoke': {
          const entry = request.params.sessionId
            ? requireSubscribedSession(request.params.sessionId)
            : undefined;
          const workspaceRoot =
            request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
          if (!workspaceRoot) throw new Error('INVALID_PARAMS');
          const { root, home } = this.resolveTrustedWorkspace(workspaceRoot);
          const service = this.lspFor(root, home);
          if (request.method === 'lsp/approve')
            return service.approve(request.params.languageId) as unknown as JsonValue;
          if (request.method === 'lsp/revoke')
            return service.revoke(request.params.languageId) as unknown as JsonValue;
          return service.snapshot() as unknown as JsonValue;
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
        stagedUploads.clear();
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

  /** 按项目真实路径复用 LSP 服务，保证熔断计数与批准状态跨请求一致。 */
  private lspFor(projectRoot: string, home: string): LspService {
    const existing = this.lspServices.get(projectRoot);
    if (existing) return existing;
    const service = new LspService({
      homeDirectory: home,
      projectRoot,
      eventLogger: this.observability.forDomain('host.lsp'),
    });
    this.lspServices.set(projectRoot, service);
    return service;
  }

  /** 按工作区根创建项目记忆存储；记忆路径由宿主统一解析，客户端只传摘要。 */
  private createMemoryStore(workspaceRoot: string): ProjectMemoryStore {
    return new ProjectMemoryStore({
      homeDirectory: this.options.homeDir ?? os.homedir(),
      workspaceRoot,
      eventLogger: this.observability.forDomain('host.memory'),
    });
  }

  /** 构造全局洞察服务：扫描用户级会话根，单价来自内置目录与用户配置。 */
  private createInsightsService(): InsightsService {
    const home = this.options.homeDir ?? os.homedir();
    const { settings } = loadSettings({ homeDir: home });
    const pricing = new Map(
      [...BUILTIN_PROFILES, ...settings.profiles]
        .filter((profile) => profile.pricing)
        .map((profile) => [profile.id, profile.pricing!]),
    );
    return new InsightsService({
      homeDirectory: home,
      sessionsDirectory: path.join(home, '.kapibala', 'sessions'),
      resolvePricing: (modelId) => pricing.get(modelId),
      eventLogger: this.observability.forDomain('host.insights'),
    });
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

  /**
   * 首次调用创建可复用的清理任务；失败后清除任务，允许 host/shutdown 重试。
   * 成功后保持 stopping，除 ping/shutdown 外的业务请求继续返回 SHUTTING_DOWN。
   */
  private stopRegistry(): Promise<void> {
    this.stopping = true;
    this.shutdownTask ??= (async () => {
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
