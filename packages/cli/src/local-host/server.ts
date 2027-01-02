import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ImageMediaType, type QuestionResolution, isSamePath } from '@kiturone/kapibala';
import { loadBuiltinSqlite } from '@kiturone/kapibala-host/host';
import {
  BlobStore,
  CheckpointService,
  ExecutionRootCoordinator,
  ExternalSessionService,
  HostObservabilityHub,
  ProjectMemoryStore,
  WorktreeError,
  WorktreeService,
  detectProjectRoot,
  isProjectTrusted,
  loadSettings,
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
import { projectCaps } from './project-summary.js';
import { type RegisteredSession, SessionRegistry } from './registry.js';
import { loadCredentialSecrets } from './resources.js';
import type { createLocalHostCollaborationService } from './routes/collaboration.js';
import {
  buildCollaborationRouteContext,
  createConnectionTargetResolvers,
  dispatchLocalHostRoute,
  ensureUploadSweepTimerHelper,
  pruneExpiredUploadsHelper,
  readCachedBlobDataUrlHelper,
  stopLocalHostResources,
  stopUploadSweepTimerHelper,
} from './routes/context-helpers.js';
import {
  type LocalHostConnectionContext,
  MAX_CONCURRENT_OAUTH_FLOWS,
  type PendingMediaUpload,
  ROUTE_UNHANDLED,
  hasV016Capability,
  requireAbsolute,
} from './routes/helpers.js';
import { SnapshotPager } from './snapshots.js';
import { isSwarmRead, isSwarmRequest, swarmRequest } from './swarm.js';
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
  readonly peers = new Map<string, RpcPeer>();
  readonly peerCapabilities = new Map<string, ReadonlySet<string>>();
  /** 按项目真实路径缓存的 LSP 服务；熔断与批准状态必须跨请求保持。 */
  readonly approvals = new Map<string, RpcApprovalChannel>();
  /** 挂起中的结构化提问（sessionId -> requestId -> 待决处理器）；仅声明 `'question'` 的活跃控制连接可挂起与应答。 */
  readonly pendingQuestions = new Map<
    string,
    Map<string, { clientId: string; resolve: (res: QuestionResolution) => void }>
  >();
  /** 外部会话单控制者登记（sessionId -> clientId），防止非控制连接抢答审批或越权关闭。 */
  readonly externalControllers = new Map<string, string>();
  /** 活跃 OAuth 环回回调服务集合（全局上限 4），停机时统一释放监听套接字。 */
  readonly activeOAuthCallbacks = new Set<{ close(): void }>();
  /** 各活跃连接的会话订阅与分页器清理回调，供 `worktree/remove` 联动释放已关闭会话的残余状态。 */
  readonly peerSessionCleanups = new Map<string, (sessionId: string) => void>();
  /** 全守护进程在途分片上传集合与字符总预算，配合 unref 定时器回收孤儿分片。 */
  readonly clientStagedUploads = new Set<Map<string, PendingMediaUpload>>();
  totalStagedUploadChars = 0;
  uploadSweepTimer?: ReturnType<typeof setInterval>;
  /** `media/readBlob` 短时编码缓存（最多 4 项、30s TTL），消除分片读取引发的 O(N²) 磁盘重读。 */
  readonly readBlobCache = new Map<string, { dataUrl: string; expiresAt: number }>();
  readonly collaborationServices = new Map<
    string,
    ReturnType<typeof createLocalHostCollaborationService>
  >();
  private stopping = false;
  private stopped = false;
  private stoppedNotified = false;
  private shutdownTask?: Promise<void>;

  constructor(readonly options: LocalHostOptions) {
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
    const { resolveConfigTarget, resolveAgentContext } = createConnectionTargetResolvers({
      server: this,
      requireSubscribedSession,
      requireControlledSession,
      requireCapability,
    });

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
      if (request.method === 'host/shutdown') {
        await this.stopRegistry();
        return { stopped: true };
      }
      const routeCtx: LocalHostConnectionContext = {
        server: this,
        clientId,
        negotiatedCapabilities,
        subscriptions,
        externalSubscriptions,
        stagedUploads,
        pager,
        getPeer: () => peer,
        requireSubscribedSession,
        requireControlledSession,
        requireCapability,
        getExtWireOpts,
        resolveConfigTarget,
        resolveAgentContext,
      };
      const res = await dispatchLocalHostRoute(request, routeCtx);
      if (res !== ROUTE_UNHANDLED) return res;
      throw new Error('UNAUTHORIZED');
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
  createMemoryStore(workspaceRoot: string): ProjectMemoryStore {
    return new ProjectMemoryStore({
      homeDirectory: this.options.homeDir ?? os.homedir(),
      workspaceRoot,
      eventLogger: this.observability.forDomain('host.memory'),
    });
  }

  /** 会话级能力声明门禁：客户端未在 `initialize` 中声明对应能力时拒绝新切片 RPC。 */
  requireClientCapability(clientId: string, capability: string): void {
    const caps = this.peerCapabilities.get(clientId);
    if (!caps?.has(capability)) throw new Error('FORBIDDEN');
  }

  /**
   * 规范化跨会话引用目标目录并强制核查项目信任态，杜绝经只读引用接口探测未信任工作区或跨桶历史。
   */
  resolveTrustedWorkspace(workspaceRoot: string): {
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

  /** 校验目标工作树记录归属当前已信任工作区根，阻断跨项目越权。 */
  requireOwnedWorktree(id: string, projectRoot: string): void {
    const rec = this.worktrees.get(id);
    if (!rec || !isSamePath(rec.projectRoot, projectRoot)) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `Worktree '${id}' not found in workspace`);
    }
  }

  /**
   * 校验当前连接是否持有外部会话控制权（无活跃控制者时自动授予当前连接），
   * 杜绝非控制连接抢答审批或越权关闭他人正在运行的外部会话。
   */
  attachOrVerifyExternalController(sessionIdOrPrefix: string, clientId: string): string {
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

  pruneAllExpiredUploads(): void {
    pruneExpiredUploadsHelper(this);
  }
  ensureUploadSweepTimer(): void {
    ensureUploadSweepTimerHelper(this);
  }
  stopUploadSweepTimerIfEmpty(): void {
    stopUploadSweepTimerHelper(this);
  }

  /** 带短时 LRU 缓存读取 Blob Data URL，使 `media/readBlob` 多次分片仅读盘并编码一次。 */
  readCachedBlobDataUrl(
    blobSha256: string,
    mediaType: ImageMediaType,
  ): Promise<string | undefined> {
    return readCachedBlobDataUrlHelper(this.blobStore, this.readBlobCache, blobSha256, mediaType);
  }

  /** 预检活跃 OAuth 环回回调数量是否达到并发上限。 */
  assertOAuthCallbackCapacity(): void {
    if (this.activeOAuthCallbacks.size >= MAX_CONCURRENT_OAUTH_FLOWS) {
      throw new LocalHostError('RESOURCE_LIMIT');
    }
  }

  /** 登记活跃 OAuth 环回回调服务并返回幂等释放函数；超限时拒绝登记。 */
  trackOAuthCallback(callback: { close(): void }): () => void {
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
  stopRegistry(): Promise<void> {
    this.stopping = true;
    this.shutdownTask ??= stopLocalHostResources(this)
      .then(() => {
        this.stopped = true;
      })
      .catch((error) => {
        this.shutdownTask = undefined;
        throw error;
      });
    return this.shutdownTask;
  }

  /** 审批通道按会话惰性创建；通道不存在即表示没有待审批。 */
  pendingApprovals(sessionId: string): PendingApproval[] {
    return this.approvals.get(sessionId)?.pendingApprovals() ?? [];
  }

  clearPendingQuestionsForSession(sessionId: string, onlyClientId?: string): void {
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

  v0116Ctx(
    requireCapability: (cap: string) => void,
    clientId: string,
    subscriptions: ReadonlyMap<string, () => void>,
  ) {
    return buildCollaborationRouteContext(this, requireCapability, clientId, subscriptions);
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
