import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { SessionLock, type SessionManager, resolveSessionProject } from '@kiturone/kapibala';
import type { createDefaultCommandDispatcher } from '@kiturone/kapibala-cli/commands';
import {
  BlobStore,
  HostObservabilityHub,
  createManagedSession,
} from '@kiturone/kapibala-host/host';
import {
  BotRuntime,
  CheckpointService,
  ExecutionRootCoordinator,
  ExternalSessionService,
  HooksConfigService,
  PermissionsConfigService,
  TeamRuntime,
  WorktreeService,
} from '@kiturone/kapibala-host/internal';
import { OperationLedger } from '../daemon/operation-ledger.js';
import type { Method, Notification, Output, Params } from '../shared/contracts.js';
import type { Lane } from '../shared/wire-peer.js';
import { BrowserBinding } from './browser-binding.js';
import { DesktopCollaborationBridge } from './collaboration-bridge.js';
import { V0118HostController } from './handlers/browser-steer.js';
import { startV0115ChannelBridges, stopV0115ChannelBridges } from './handlers/channels-privacy.js';
import { dispatchExternalDiagnosticsRpc } from './handlers/dispatch-external-diagnostics.js';
import { dispatchSessionMediaRpc } from './handlers/dispatch-session-media.js';
import {
  UNHANDLED,
  dispatchWorkspaceResourceRpc,
} from './handlers/dispatch-workspace-resources.js';
import { dispatchWorktreeTerminalRpc } from './handlers/dispatch-worktree-terminal.js';
import * as historyOps from './handlers/history-files-ops.js';
import { toImageAttachmentDto } from './handlers/host-utils.js';
import * as wtOps from './handlers/worktree-checkpoint-ops.js';
import type { LatestSnapshot } from './latest-snapshot.js';
import { ProjectTools } from './project-tools.js';
import { RemoteGrantStore } from './remote/grants.js';
import { RemoteHistory } from './remote/history.js';
import {
  type RemoteAuthorizer,
  RemoteHostEndpoint,
  type RemoteHostEndpointCallbacks,
  RemoteMethodTable,
} from './remote/host-endpoint.js';
import { RemoteService } from './remote/service.js';
import { ResourceService } from './resource-service.js';
import { DesktopSessionKernel } from './session-kernel/session-kernel.js';
import { SettingsService } from './settings-service.js';
import { TerminalService } from './terminal-service.js';
import { Workspaces } from './workspaces.js';

export class DesktopHost {
  bots?: BotRuntime;
  teams?: TeamRuntime;
  readonly workspaces: Workspaces;
  readonly observability: HostObservabilityHub;
  readonly settings: SettingsService;
  readonly resources: ResourceService;
  readonly checkpoints: CheckpointService;
  readonly worktrees: WorktreeService;
  readonly external: ExternalSessionService;
  readonly collaboration: DesktopCollaborationBridge;
  readonly v0118: V0118HostController;
  readonly v0119: ProjectTools;
  readonly terminals: TerminalService;
  readonly blobStore: BlobStore;
  readonly pendingBlobUploads = new Map<
    string,
    {
      chunks: Array<string | undefined>;
      received: Set<number>;
      totalChars: number;
      total: number;
      name?: string;
      sourcePath?: string;
      updatedAt: number;
    }
  >();
  readonly executionCoordinator: ExecutionRootCoordinator;
  readonly clientErrorWindowMs = 60_000;
  readonly clientErrorMaxPerWindow = 20;
  readonly clientErrorTimestamps: number[] = [];
  readonly externalStreams = new Map<
    string,
    {
      readonly sessionId: string;
      readonly stream: LatestSnapshot<Output<'external.snapshot'>>;
      readonly unsubscribe: () => void;
    }
  >();
  /**
   * 有界内存 LRU 缓存（上限 8 条、15s TTL），避免客户端分片拉取大图 `dataUrl` 时
   * 重复从磁盘读取并重新 Base64 编码同一个 Blob。
   */
  readonly blobDataUrlCache = new Map<
    string,
    { readonly dataUrl: string; readonly expiresAt: number }
  >();
  readonly blobDataUrlCacheMax = 8;
  readonly blobDataUrlCacheTtlMs = 15_000;
  readonly operationLedger: OperationLedger;

  constructor(
    home: string,
    readonly notify: (event: Notification, lane?: Lane) => Promise<void>,
    readonly assemble = createManagedSession,
    externalHostEnv?: NodeJS.ProcessEnv,
    timeline?: import('../daemon/timeline/source.js').TimelineSource,
    observability?: HostObservabilityHub,
  ) {
    this.workspaces = new Workspaces(home, (id) => this.remoteService?.workspaceListChanged(id));
    this.observability =
      observability ??
      new HostObservabilityHub({
        homeDir: this.workspaces.home,
        process: 'daemon',
      });
    this.blobStore = new BlobStore({
      homeDir: this.workspaces.home,
      eventLogger: this.observability.forDomain('core.media', 'desktop-media'),
      sessionId: 'desktop-media',
    });
    this.settings = new SettingsService(this.workspaces);
    this.resources = new ResourceService(
      this.workspaces,
      this.observability.forDomain('host.mcp', 'desktop-resources'),
    );
    this.executionCoordinator = new ExecutionRootCoordinator();
    this.checkpoints = new CheckpointService({
      homeDir: this.workspaces.home,
      hostEnv: externalHostEnv,
      eventLogger: this.observability.forDomain('host.checkpoint', 'desktop-checkpoint'),
    });
    this.worktrees = new WorktreeService({
      homeDir: this.workspaces.home,
      coordinator: this.executionCoordinator,
      hostEnv: externalHostEnv,
      eventLogger: this.observability.forDomain('host.worktree', 'desktop-worktree'),
    });
    this.v0118 = new V0118HostController({
      homeDir: this.workspaces.home,
      logger: this.observability.logger,
      enqueueSteer: async (p) => {
        const byId = this.kernel.session(p.sessionId);
        const slot =
          byId && byId.scope.workspaceId === p.workspaceId
            ? byId
            : this.kernel.findSlot(p.workspaceId, p.sessionId);
        if (!slot || slot.closing || slot.run?.phase !== 'running' || slot.run.runId !== p.runId)
          return false;
        return slot.handle.session.submitSteer(p.messageId, p.input);
      },
    });
    this.v0119 = new ProjectTools(
      this.workspaces,
      this.observability,
      () => this.kernel,
      (workspaceId) => {
        if (!this.kernel.dead)
          void this.notify({ type: 'project.changed', workspaceId }, 'control').catch(() => {});
      },
    );
    this.terminals = new TerminalService({
      hostEnv: externalHostEnv,
      eventLogger: this.observability.forDomain('host.terminal', 'desktop-terminal'),
      onEvent: (evt) => {
        if (this.kernel.dead) return;
        if (evt.type === 'data') {
          void this.notify(
            {
              type: 'terminal.data',
              workspaceId: evt.workspaceId,
              sessionKey: evt.sessionKey,
              terminalId: evt.terminalId,
              data: evt.data,
            },
            'data',
          ).catch(() => {});
        } else {
          void this.notify(
            {
              type: 'terminal.exit',
              workspaceId: evt.workspaceId,
              sessionKey: evt.sessionKey,
              terminalId: evt.terminalId,
              exitCode: evt.exitCode,
            },
            'control',
          ).catch(() => {});
        }
      },
    });
    this.external = new ExternalSessionService({
      homeDir: this.workspaces.home,
      hostEnv: externalHostEnv,
      checkpoints: this.checkpoints,
      worktrees: this.worktrees,
      executionCoordinator: this.executionCoordinator,
      eventLogger: this.observability.forDomain('host.external', 'desktop-external'),
      onSessionClosed: timeline ? (id) => timeline.detachExternal(id) : undefined,
      onDelta: timeline ? (delta) => timeline.push(delta) : undefined,
      onAttentionEvent: (evt) => {
        if (this.kernel.dead) return;
        const ownerRoot = evt.session.worktree?.projectRoot ?? evt.session.workspaceRoot;
        const wsId = this.workspaces.findIdByRoot(ownerRoot);
        if (!wsId) return;
        void this.notify(
          {
            type: 'external.attention',
            kind: evt.kind,
            workspaceId: wsId,
            sessionId: evt.session.id,
            title: evt.session.title,
            harnessName: evt.session.harnessName,
          },
          'control',
        ).catch(() => {});
      },
    });
    this.external.subscribeList((workspaceRoot) => {
      if (this.kernel.dead) return;
      const wsId = workspaceRoot ? this.workspaces.findIdByRoot(workspaceRoot) : undefined;
      if (wsId) this.remoteService?.workspaceSummaryChanged(wsId);
      void this.notify(
        {
          type: 'external.listChanged',
          ...(wsId ? { workspaceId: wsId } : {}),
        },
        'control',
      ).catch(() => {});
    });
    this.collaboration = new DesktopCollaborationBridge({
      workspaces: this.workspaces,
      external: this.external,
      observability: this.observability,
      captureRedactor: (workspaceId) => this.settings.captureRedactor(workspaceId),
      notify: (event, lane) => this.handleNotify(event, lane),
      dispatchNativeFix: async ({ workspaceId, sessionId, prompt }) => {
        const slot = this.kernel.slot({ workspaceId, sessionId });
        await this.kernel.runs.start({
          workspaceId,
          sessionId,
          operationId: randomUUID(),
          input: prompt,
        });
        await slot.running;
      },
    });
    // 启动清扫：进程异常退出遗留的死锁会让归档/恢复/删除以 SESSION_LOCKED 永久失败。
    // 只清「持有者确认死亡」与超宽限期的损坏锁；存活的锁（含本进程与并行实例的）一律不动。
    void SessionLock.sweepStaleDead(path.join(home, '.kapibala', 'sessions')).catch(() => {});
    // 若用户已在 ~/.kapibala/channels.json 中启用飞书或 Slack 外部通道，重启后自动恢复长连接（未启用则零开销跳过）。
    void startV0115ChannelBridges({
      homeDir: this.workspaces.home,
      logger: this.observability.logger,
    }).catch(() => {});
    // 内核在全部服务就绪后装配：会话打开、运行准入、审批结算与本地展示订阅统一交给它，本类只做请求校验与接线。
    this.kernel = new DesktopSessionKernel(
      {
        projectTools: this.v0119,
        workspaces: this.workspaces,
        timeline,
        settings: this.settings,
        terminals: this.terminals,
        checkpoints: this.checkpoints,
        worktrees: this.worktrees,
        external: this.external,
        executionCoordinator: this.executionCoordinator,
        observability: this.observability,
        blobStore: this.blobStore,
        notify: (event, lane) => this.handleNotify(event, lane),
      },
      assemble,
    );
    this.operationLedger = new OperationLedger({
      persistFile: path.join(home, '.kapibala', 'remote', 'operations.sqlite'),
    });
    // 远程业务层在装配阶段一次性登记白名单；事件出口交给端点，未接入端口时调用会被端点静默丢弃。
    this.remoteService = new RemoteService({
      timeline,
      ledger: this.operationLedger,
      workspaces: this.workspaces,
      settings: this.settings,
      kernel: this.kernel,
      grants: this.remoteGrants,
      history: new RemoteHistory(this.workspaces),
      external: this.external,
      bots: () => {
        this.bots ??= new BotRuntime({
          homeDirectory: this.workspaces.home,
          leaseCoordinator: this.kernel.leases,
          logger: this.observability.logger,
        });
        return this.bots;
      },
      teams: () => this.ensureTeams(),
      renameSession: (workspaceId, conversationId, title) =>
        historyOps.renameConversation(this, workspaceId, conversationId, title),
      pinSession: (workspaceId, conversationId, pinned) =>
        historyOps.pinConversation(this, workspaceId, conversationId, pinned),
      deleteSession: (workspaceId, conversationId) =>
        historyOps.mutateSession(this, workspaceId, conversationId, 'session.delete'),
      archiveSession: (workspaceId, conversationId) =>
        historyOps.mutateSession(this, workspaceId, conversationId, 'session.archive'),
      listFiles: (workspaceId, query, worktreeId) =>
        historyOps.listFiles(this, workspaceId, query, worktreeId),
      readFile: (workspaceId, targetPath, worktreeId) =>
        historyOps.readFile(this, workspaceId, targetPath, worktreeId),
      stageBlob: async (base64, name) =>
        toImageAttachmentDto(
          await this.blobStore.stageBase64(base64, { ...(name ? { name } : {}) }),
        ) as unknown as Record<string, unknown>,
      stageWorkspaceFile: async (workspaceId, relativePath) =>
        (await this.dispatch('media.stageWorkspaceFile', {
          workspaceId,
          relativePath,
        })) as Record<string, unknown>,
      referenceCandidates: (workspaceId, limit) =>
        this.dispatch('reference.candidates', { workspaceId, ...(limit ? { limit } : {}) }),
      referenceSearch: (workspaceId, query, limit) =>
        this.dispatch('reference.search', { workspaceId, query, ...(limit ? { limit } : {}) }),
      listCheckpoints: (p) =>
        wtOps.listCheckpointsRpc(this, {
          workspaceId: p.workspaceId,
          ...(p.sessionId ? { sessionId: p.sessionId } : {}),
          ...(p.conversationId ? { conversationId: p.conversationId } : {}),
          ...(p.externalSessionId ? { externalSessionId: p.externalSessionId } : {}),
        }),
      // 参数与返回值均直接采用宿主契约类型，不再经 `as` 断言中转：远程 schema 与宿主契约一旦漂移会在类型检查阶段暴露。
      diffCheckpoints: async (p) =>
        wtOps.diffCheckpointsRpc(this, {
          workspaceId: p.workspaceId,
          ...(p.sessionId ? { sessionId: p.sessionId } : {}),
          ...(p.conversationId ? { conversationId: p.conversationId } : {}),
          ...(p.externalSessionId ? { externalSessionId: p.externalSessionId } : {}),
          ...(p.ordinal !== undefined ? { ordinal: p.ordinal } : {}),
          ...(p.fromOrdinal !== undefined ? { fromOrdinal: p.fromOrdinal } : {}),
          ...(p.toOrdinal !== undefined ? { toOrdinal: p.toOrdinal } : {}),
          ...(p.includeLiveWorktree !== undefined
            ? { includeLiveWorktree: p.includeLiveWorktree }
            : {}),
        }),
      generation: () => this.remoteEndpoint?.generation ?? { hostInstanceId: '', controlEpoch: 0 },
      logger: this.observability.forDomain('host.remote', 'desktop-remote'),
      emit: (event, lane) => this.remoteEndpoint?.emit(event, lane) ?? Promise.resolve(false),
    });
    this.remoteService.register(this.remoteMethods);
  }

  /** 通知出口：远程事件先于本地投递，避免本地渲染阻塞时远程订阅错过审批与运行状态。 */
  handleNotify(event: Notification, lane?: Lane): Promise<void> {
    this.remoteService?.onNotification(event);
    return this.notify(event, lane);
  }

  /** 斜杠命令分发器（与 CLI 同一装配源）；首次使用时装配，进程内单例。 */
  commandDispatcher?: ReturnType<typeof createDefaultCommandDispatcher>;
  /** 会话内核：统一持有已打开会话、在途打开、运行回执与待结算交互。 */
  splitView?: { id: string; release: () => void };
  readonly browser = new BrowserBinding();
  readonly kernel: DesktopSessionKernel;
  /** 远程业务方法白名单；本地与远程处理器共用同一内核，方法只能在装配阶段登记。 */
  readonly remoteMethods = new RemoteMethodTable();
  /** 设备授权镜像：真源在主进程，agent-host 只消费推送来的快照。 */
  private readonly remoteGrants = new RemoteGrantStore();
  /** 远程授权判定；共享未开启或设备未登记时一律拒绝，保证共享默认关闭。 */
  private readonly remoteAuthorizer: RemoteAuthorizer = this.remoteGrants;
  /** 远程业务实现：会话订阅、历史分页、远程发送与审批都经同一内核。 */
  private remoteService!: RemoteService;
  private remoteEndpoint?: RemoteHostEndpoint;

  /**
   * 对已由外层 `RpcEndpoint.receive()` 完成 Zod 边界校验的请求参数做零开销类型收窄。
   * 前置约束：仅限 `dispatch()` 内部按当前 `case` 的 `method` 字面量调用。
   */
  validatedParams<M extends Method>(_method: M, raw: unknown): Params<M> {
    return raw as Params<M>;
  }

  /**
   * 校验外部代理会话归属当前工作区并返回已验证的工作区与快照。
   * 失败边界：工作区未登记或会话归属不匹配时抛出 `FORBIDDEN`。
   */
  requireOwnedExternalSession(workspaceId: string, sessionId: string) {
    const ws = this.workspaces.get(workspaceId, true);
    const snap = this.external.getSnapshot(sessionId, ws.root);
    if (wtOps.externalOwnerWorkspaceId(this, snap.session) !== ws.id) {
      throw new Error('FORBIDDEN');
    }
    return { ws, snap };
  }

  /** 仅接收 Main 复核过的业务请求；每个分支仍校验当前 Host 内的资源归属。 */

  /**
   * 仅接收 Main 复核过的业务请求；按方法域同步分流给对应处理器（避免在命中前引入额外微任务延迟
   * 导致 `session.create` 与 `disconnect()` 产生时序竞态），每个分支仍校验资源归属。
   */
  async dispatch(method: Method, params: unknown, selection?: string): Promise<unknown> {
    if (this.kernel.dead) throw new Error('HOST_UNAVAILABLE');
    if (
      method.startsWith('workspace.') ||
      (method.startsWith('settings.') &&
        method !== 'settings.getAutoReview' &&
        method !== 'settings.setAutoReview') ||
      method.startsWith('resources.') ||
      method.startsWith('memory.') ||
      method.startsWith('insights.') ||
      method === 'run.swarm' ||
      method === 'run.command' ||
      method === 'run.commandList' ||
      method === 'run.skillCatalog' ||
      method === 'interaction.reply'
    ) {
      const res = await dispatchWorkspaceResourceRpc(this, method, params, selection);
      if (res !== UNHANDLED) return res;
    } else if (
      method.startsWith('session.') ||
      method.startsWith('run.') ||
      method.startsWith('media.') ||
      method.startsWith('split.') ||
      method.startsWith('browser.') ||
      method === 'bots.workbench' ||
      method === 'teams.workbench' ||
      method === 'project.tools' ||
      method.startsWith('gtd.') ||
      method === 'settings.getAutoReview' ||
      method === 'settings.setAutoReview' ||
      method === 'approval.reply' ||
      method.startsWith('reference.') ||
      method.startsWith('collaboration.')
    ) {
      const res = await dispatchSessionMediaRpc(this, method, params);
      if (res !== UNHANDLED) return res;
    } else if (
      method.startsWith('checkpoint.') ||
      method.startsWith('worktree.') ||
      method.startsWith('terminal.') ||
      method.startsWith('presentation.')
    ) {
      const res = await dispatchWorktreeTerminalRpc(this, method, params);
      if (res !== UNHANDLED) return res;
    }
    return dispatchExternalDiagnosticsRpc(this, method, params);
  }

  /** 控制失联先撤销审批再清理全部句柄；任何失败均阻断新控制连接。 */
  async disconnect(): Promise<void> {
    this.splitView?.release();
    this.kernel.beginDisconnect();
    this.v0119.close();
    // 远程入口先于句柄清理关闭：旧代连接不得在清理期间继续提交请求。
    this.remoteService.invalidate('SERVICE_INVALIDATED');
    this.remoteEndpoint?.detach('SERVICE_INVALIDATED');
    this.blobDataUrlCache.clear();
    for (const sub of this.externalStreams.values()) {
      sub.unsubscribe();
      sub.stream.close();
    }
    this.externalStreams.clear();
    // 先等在途打开各奔结果，再并行关闭会话与外部资源：半装配的句柄必须先落地或自行回滚。
    const openings = await this.kernel.settleOpenings();
    const [results, externalRes] = await Promise.all([
      this.kernel.closeAll(),
      Promise.allSettled([
        this.external.dispose(),
        this.terminals.dispose(),
        stopV0115ChannelBridges(this.workspaces.home),
      ]),
    ]);
    this.operationLedger.close();
    if (
      openings.some(
        (item) =>
          item.status === 'rejected' &&
          (!(item.reason instanceof Error) || item.reason.message !== 'HOST_UNAVAILABLE'),
      )
    )
      throw new Error('SESSION_CLEANUP_FAILED');
    if (
      results.some((item) => item.status === 'rejected') ||
      externalRes.some((item) => item.status === 'rejected')
    )
      throw new Error('SESSION_CLEANUP_FAILED');
  }
  /** 为一代服务创建远程专用端点；身份由入口在 attach 时提供，端点随本实例的断连一起收口。 */
  createRemoteEndpoint(
    identity: { hostInstanceId: string; controlEpoch: number },
    callbacks: RemoteHostEndpointCallbacks,
  ): RemoteHostEndpoint {
    const endpoint = new RemoteHostEndpoint(
      identity,
      this.remoteMethods,
      this.remoteAuthorizer,
      this.observability.forDomain('host.remote', 'desktop-remote'),
      {
        onClosed: (reason) => {
          this.remoteService.invalidate(reason);
          callbacks.onClosed(reason);
        },
        onGrants: (grants, active) => {
          const changed = this.remoteGrants.apply(grants);
          this.remoteService.retainConnections(active, changed);
          callbacks.onGrants(grants, active);
        },
        onUnbound: (connectionId) => {
          this.remoteService.releaseConnection(connectionId);
          callbacks.onUnbound(connectionId);
        },
      },
    );
    this.remoteEndpoint = endpoint;
    return endpoint;
  }

  /** 只供测试和监督读取的数字事实，不暴露会话、Provider、原历史或密钥。 */
  counts(): {
    sessions: number;
    runs: number;
    approvals: number;
    operations: number;
  } {
    return this.kernel.counts();
  }

  /** 懒加载本机固定团队运行时并桥接变更事件至远端只读摘要推送。 */
  ensureTeams(): TeamRuntime {
    if (!this.teams) {
      this.teams = new TeamRuntime({
        homeDirectory: this.workspaces.home,
        isProjectTrusted: (pk) =>
          this.workspaces.list().some((ws) => {
            try {
              return (
                resolveSessionProject(this.workspaces.get(ws.id, true).root, 'exact').projectKey ===
                pk
              );
            } catch {
              return false;
            }
          }),
        isBotActive: (botId) => {
          try {
            this.bots ??= new BotRuntime({
              homeDirectory: this.workspaces.home,
              leaseCoordinator: this.kernel.leases,
              logger: this.observability.logger,
            });
            return this.bots.profiles.get(botId).status === 'active';
          } catch {
            return false;
          }
        },
        isBotAllowedInProject: (botId, pk) => {
          try {
            const bot = this.bots?.profiles.get(botId);
            return Boolean(bot && bot.status === 'active' && bot.allowedProjectKeys.includes(pk));
          } catch {
            return false;
          }
        },
        useDefaultExecutors: true,
        logger: this.observability.logger,
      });
      this.teams.onChanged((ev) => this.remoteService.teamsChanged(ev.teamId, ev.projectKey));
    }
    return this.teams;
  }

  /** 列出指定工作区下的受管 Git Worktree 及占用状态。 */
  listWorktrees(workspaceId: string): Promise<Output<'worktree.list'>> {
    return wtOps.listWorktrees(this, workspaceId);
  }
}
