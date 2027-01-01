import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  CrossProjectSessionCatalog,
  KapibalaError,
  PathSandbox,
  SessionLock,
  type SessionManager,
  SessionReferenceReader,
  type SessionWorktreeBinding,
  digestLogPath,
  isSamePath,
  toNativePhysicalPath,
} from '@kiturone/kapibala';
import {
  type CommandContext,
  type CommandOutput,
  type SelectConfig,
  createDefaultCommandDispatcher,
} from '@kiturone/kapibala-cli/commands';
import {
  BlobStore,
  HostObservabilityHub,
  type LoadedSettings,
  createManagedSession,
  loadSettings,
  redactText,
} from '@kiturone/kapibala-host/host';
// 启动任务文本与技能导入门面只在宿主内部约定里共享：投影与直发两处必须同一个常量。
import {
  BotRuntime,
  CheckpointService,
  EXPLICIT_SKILL_KICKOFF,
  ExecutionRootCoordinator,
  ExternalSessionService,
  HooksConfigService,
  PermissionsConfigService,
  WorktreeError,
  WorktreeService,
  importSkills,
  sanitizeDisplayText,
  scanImportableSkills,
  sessionSwarm,
} from '@kiturone/kapibala-host/internal';
import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import {
  LIMITS,
  type Method,
  type Notification,
  type Output,
  type Params,
  RESULTS,
  type RunReceipt,
} from '../shared/contracts.js';
import { buildExternalDelta } from '../shared/external-delta.js';
import { isRemoteAudit } from '../shared/remote-audit.js';
import { splitRows } from '../shared/split-rows.js';
import type { Lane } from '../shared/wire-peer.js';
import { desktopBots } from './bots.js';
import { BrowserBinding } from './browser-binding.js';
import { DesktopCollaborationBridge } from './collaboration-bridge.js';
import { handleDesktopConfigRpc } from './config-handlers.js';
import { handleGitWorkbenchRpc } from './git-handlers.js';
import { LatestSnapshot } from './latest-snapshot.js';
import { ResourceService } from './resource-service.js';
import { SettingsService } from './settings-service.js';
import { swarmWorkbench } from './swarm-workbench.js';
import { TerminalService } from './terminal-service.js';
import {
  handleV0115DesktopRpc,
  startV0115ChannelBridges,
  stopV0115ChannelBridges,
} from './v0115-handlers.js';
import { handleV019DesktopRpc } from './v019-handlers.js';
import { enumerateWorkspaceFiles, readWorkspaceFile } from './workspace-files.js';
import { Workspaces } from './workspaces.js';

/** 单帧 Diff `files` 数组 JSON 序列化总 UTF-8 字节预算（768 KiB），留足 RPC 信封开销以恒低于 `LIMITS.frame`（1 MiB）。 */
const MAX_DESKTOP_DIFF_JSON_BYTES = 768 * 1024;
/**
 * 按 JSON 序列化后 UTF-8 字节预算在安全 Unicode 字符边界截断字符串（不切裂多字节 UTF-8 或 UTF-16 代理对）。
 */
function slicePatchByJsonBytes(patch: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 0 || !patch) return '';
  let lo = 0;
  let hi = patch.length;
  while (lo < hi) {
    let mid = Math.ceil((lo + hi) / 2);
    // 避免切在 UTF-16 高代理码元上造成孤立代理。
    const prevCode = patch.charCodeAt(mid - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && mid > lo + 1) {
      mid -= 1;
    }
    const bytes = Buffer.byteLength(JSON.stringify(patch.slice(0, mid)), 'utf8') - 2;
    if (bytes <= maxJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // 最终再兜底剥离尾部的孤立高代理。
  if (lo > 0) {
    const tailCode = patch.charCodeAt(lo - 1);
    if (tailCode >= 0xd800 && tailCode <= 0xdbff) {
      lo -= 1;
    }
  }
  return patch.slice(0, lo);
}

function clampDesktopDiffFiles(files: readonly ViewFileDiff[]): {
  readonly files: ViewFileDiff[];
  readonly truncated: boolean;
} {
  let remaining = MAX_DESKTOP_DIFF_JSON_BYTES;
  let anyTruncated = false;
  const clamped: ViewFileDiff[] = files.map((file) => {
    if (file.truncated) anyTruncated = true;
    const metaBytes = Buffer.byteLength(JSON.stringify({ ...file, patch: '' }), 'utf8') + 1;
    remaining = Math.max(0, remaining - metaBytes);
    if (!file.patch) return { ...file };
    const jsonPatchBytes = Buffer.byteLength(JSON.stringify(file.patch), 'utf8') - 2;
    if (jsonPatchBytes <= remaining) {
      remaining -= jsonPatchBytes;
      return { ...file };
    }
    anyTruncated = true;
    if (remaining <= 0) {
      return { ...file, patch: '', truncated: true };
    }
    const sliced = slicePatchByJsonBytes(file.patch, remaining);
    remaining = 0;
    return { ...file, patch: sliced, truncated: true };
  });
  return { files: clamped, truncated: anyTruncated };
}

/**
 * 剥离渲染层错误上报中的查询串、锚点与本地目录路径，仅保留末段安全页面名或路由标识符，
 * 杜绝崩溃堆栈或 `file://` URL 把用户本地目录名或临时查询令牌带入系统日志。
 */
function sanitizeClientSurface(raw?: string): string | undefined {
  if (!raw) return undefined;
  const noQuery = raw.split(/[?#]/)[0]?.trim() ?? '';
  if (!noQuery) return undefined;
  const lastSegment = noQuery.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
  const cleaned = lastSegment.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  return cleaned || undefined;
}

function sanitizeClientErrorName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64) || 'ClientError';
}

/**
 * 桌面端不承接的斜杠命令：这些命令把实际工作委托给 CLI 宿主回调（模型切换/退出）
 * 或需要运行收据管线适配（提示词任务），桌面首版未接入对应适配面。
 * 门禁在 dispatch 前拦截并给出明确反馈，`run.commandList` 同步过滤——
 * 绝不允许命令目录展示一个会假成功或静默空操作的条目。
 */
const DESKTOP_UNHANDLED_COMMANDS: ReadonlyMap<string, string> = new Map([
  ['model', '会话内模型切换依赖 CLI 宿主回调，桌面端请在设置面板管理模型。'],
  ['exit', '桌面端没有退出命令；请直接关闭窗口或会话标签。'],
  ['prompt', '提示词任务依赖运行收据管线适配，桌面端暂未开放；可改用该服务的 MCP 工具。'],
  ['external', '桌面端请在新对话输入框选择外部代理，或在设置面板「外部代理」中管理配置。'],
]);

import { OperationLedger } from '../daemon/operation-ledger.js';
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
import { DesktopSessionKernel } from './session-kernel/session-kernel.js';
import type { Slot } from './session-kernel/types.js';
import { V0118HostController } from './v0118-host-handlers.js';

/** 单 utility Host 的资源所有者；所有父子会话显式共享同一个工作区租约协调器。 */
export class DesktopHost {
  private bots?: BotRuntime;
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
  private readonly pendingBlobUploads = new Map<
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
  private readonly executionCoordinator: ExecutionRootCoordinator;
  private readonly clientErrorWindowMs = 60_000;
  private readonly clientErrorMaxPerWindow = 20;
  private readonly clientErrorTimestamps: number[] = [];
  private readonly externalStreams = new Map<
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
  private readonly blobDataUrlCache = new Map<
    string,
    { readonly dataUrl: string; readonly expiresAt: number }
  >();
  private readonly blobDataUrlCacheMax = 8;
  private readonly blobDataUrlCacheTtlMs = 15_000;
  private readonly operationLedger: OperationLedger;

  constructor(
    home: string,
    private readonly notify: (event: Notification, lane?: Lane) => Promise<void>,
    private readonly assemble = createManagedSession,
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
      renameSession: (workspaceId, conversationId, title) =>
        this.renameConversation(workspaceId, conversationId, title),
      pinSession: (workspaceId, conversationId, pinned) =>
        this.pinConversation(workspaceId, conversationId, pinned),
      deleteSession: (workspaceId, conversationId) =>
        this.mutateSession(workspaceId, conversationId, 'session.delete'),
      archiveSession: (workspaceId, conversationId) =>
        this.mutateSession(workspaceId, conversationId, 'session.archive'),
      listFiles: (workspaceId, query, worktreeId) => this.listFiles(workspaceId, query, worktreeId),
      readFile: (workspaceId, targetPath, worktreeId) =>
        this.readFile(workspaceId, targetPath, worktreeId),
      stageBlob: async (base64, name) =>
        this.toImageAttachmentDto(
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
        this.listCheckpointsRpc({
          workspaceId: p.workspaceId,
          ...(p.sessionId ? { sessionId: p.sessionId } : {}),
          ...(p.conversationId ? { conversationId: p.conversationId } : {}),
          ...(p.externalSessionId ? { externalSessionId: p.externalSessionId } : {}),
        }),
      // 参数与返回值均直接采用宿主契约类型，不再经 `as` 断言中转：远程 schema 与宿主契约一旦漂移会在类型检查阶段暴露。
      diffCheckpoints: async (p) =>
        this.diffCheckpointsRpc({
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
  private handleNotify(event: Notification, lane?: Lane): Promise<void> {
    this.remoteService?.onNotification(event);
    return this.notify(event, lane);
  }

  /** 斜杠命令分发器（与 CLI 同一装配源）；首次使用时装配，进程内单例。 */
  private commandDispatcher?: ReturnType<typeof createDefaultCommandDispatcher>;
  /** 会话内核：统一持有已打开会话、在途打开、运行回执与待结算交互。 */
  private splitView?: { id: string; release: () => void };
  readonly browser = new BrowserBinding();
  private readonly kernel: DesktopSessionKernel;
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
  private validatedParams<M extends Method>(_method: M, raw: unknown): Params<M> {
    return raw as Params<M>;
  }

  /** 将 `BlobStore` 暂存结果投影为内容寻址图片附件 DTO（零 Base64）。 */
  private toImageAttachmentDto(staged: {
    readonly blobSha256?: string;
    readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    readonly byteLength: number;
    readonly width?: number;
    readonly height?: number;
    readonly name?: string;
    readonly sourcePath?: string;
  }): Output<'media.stageBlob'> {
    return {
      blobSha256: staged.blobSha256!,
      mediaType: staged.mediaType,
      byteLength: staged.byteLength,
      ...(staged.width !== undefined ? { width: staged.width } : {}),
      ...(staged.height !== undefined ? { height: staged.height } : {}),
      ...(staged.name !== undefined ? { name: staged.name } : {}),
      ...(staged.sourcePath !== undefined ? { sourcePath: staged.sourcePath } : {}),
    };
  }

  /**
   * 校验外部代理会话归属当前工作区并返回已验证的工作区与快照。
   * 失败边界：工作区未登记或会话归属不匹配时抛出 `FORBIDDEN`。
   */
  private requireOwnedExternalSession(workspaceId: string, sessionId: string) {
    const ws = this.workspaces.get(workspaceId, true);
    const snap = this.external.getSnapshot(sessionId, ws.root);
    if (this.externalOwnerWorkspaceId(snap.session) !== ws.id) {
      throw new Error('FORBIDDEN');
    }
    return { ws, snap };
  }

  /** 仅接收 Main 复核过的业务请求；每个分支仍校验当前 Host 内的资源归属。 */
  async dispatch(method: Method, params: unknown, selection?: string): Promise<unknown> {
    if (this.kernel.dead) throw new Error('HOST_UNAVAILABLE');
    switch (method) {
      case 'workspace.openDefault': {
        const res = this.workspaces.openDefault();
        if (res.trusted) this.collaboration.reconcileStartupForWorkspace(res.root);
        return res;
      }
      case 'workspace.pick':
      case 'workspace.openRecent': {
        if (!selection) throw new Error('FORBIDDEN');
        const res = this.workspaces.registerProject(selection, method === 'workspace.pick');
        if (res.trusted) this.collaboration.reconcileStartupForWorkspace(res.root);
        return res;
      }
      case 'workspace.addProject': {
        const p = this.validatedParams(method, params);
        return this.workspaces.addProject(p.workspaceId, p.name, p.trustToken, p.acceptTrust);
      }
      case 'workspace.confirmTrust': {
        const p = this.validatedParams(method, params);
        const res = this.workspaces.confirm(p.workspaceId, p.trustToken, p.accept);
        if (res.trusted) this.collaboration.reconcileStartupForWorkspace(res.root);
        return res;
      }
      case 'workspace.listFiles': {
        const p = this.validatedParams(method, params);
        return this.listFiles(p.workspaceId, p.query, p.worktreeId);
      }
      case 'workspace.readFile': {
        const p = this.validatedParams(method, params);
        return this.readFile(p.workspaceId, p.path, p.worktreeId);
      }
      case 'settings.read':
        return this.settings.read(this.validatedParams(method, params).workspaceId);
      case 'settings.saveProfile': {
        const p = this.validatedParams(method, params);
        return this.settings.saveProfile(p.profile, p.apiKey, p.editId);
      }
      case 'settings.saveProfiles': {
        const p = this.validatedParams(method, params);
        return this.settings.saveProfiles(p.profiles, p.disableIds, p.apiKey);
      }
      case 'settings.listModels': {
        const p = this.validatedParams(method, params);
        return {
          models: await this.settings.listModels(p.baseURL, p.apiKey, p.profileId, p.provider),
        };
      }
      case 'settings.setDefault':
        this.settings.setDefault(this.validatedParams(method, params).profileId);
        return {};
      case 'settings.setPermissionMode':
        this.settings.setPermissionMode(this.validatedParams(method, params).mode);
        return {};
      case 'settings.setEnabled': {
        const p = this.validatedParams(method, params);
        this.settings.setEnabled(p.profileId, p.enabled);
        return {};
      }
      case 'settings.deleteProfile':
        this.settings.deleteProfile(this.validatedParams(method, params).profileId);
        return {};
      case 'settings.testProfile':
        return this.settings.testProfile(this.validatedParams(method, params).profileId);
      case 'settings.setRouting': {
        const p = this.validatedParams(method, params);
        this.settings.setRouting(p.role, p.profileId);
        return {};
      }
      case 'resources.readMcp':
        return this.resources.readMcp(this.validatedParams(method, params).workspaceId);
      case 'resources.saveMcpServer': {
        const p = this.validatedParams(method, params);
        return this.resources.saveMcpServer(p);
      }
      case 'resources.deleteMcpServer': {
        const p = this.validatedParams(method, params);
        return this.resources.deleteMcpServer(p);
      }
      case 'resources.toggleMcpServer': {
        const p = this.validatedParams(method, params);
        return this.resources.toggleMcpServer(p);
      }
      case 'resources.approveMcpServer': {
        const p = this.validatedParams(method, params);
        return await this.resources.approveMcpServer(p);
      }
      case 'resources.revokeMcpServer': {
        const p = this.validatedParams(method, params);
        return await this.resources.revokeMcpServer(p);
      }
      case 'resources.inspectMcpImport': {
        const p = this.validatedParams(method, params);
        return this.resources.inspectMcpImport(p);
      }
      case 'resources.importMcp': {
        const p = this.validatedParams(method, params);
        return this.resources.importMcp(p);
      }
      case 'resources.readSkills': {
        const p = this.validatedParams(method, params);
        return await this.resources.readSkills(p.workspaceId);
      }
      case 'resources.setSkillsEnabled': {
        const p = this.validatedParams(method, params);
        return await this.resources.setSkillsEnabled(p);
      }
      case 'resources.setSkillDisabled': {
        const p = this.validatedParams(method, params);
        return await this.resources.setSkillDisabled(p);
      }
      case 'resources.inspectSkills': {
        const p = this.validatedParams(method, params);
        return await this.resources.inspectSkills(p);
      }
      case 'resources.importSkills': {
        const p = this.validatedParams(method, params);
        return await this.resources.importSkills(p);
      }
      case 'resources.installRemoteSkill': {
        const p = this.validatedParams(method, params);
        return await this.resources.installRemoteSkill(p);
      }
      case 'resources.updateRemoteSkill': {
        const p = this.validatedParams(method, params);
        return await this.resources.updateRemoteSkill(p);
      }
      case 'resources.uninstallRemoteSkill': {
        const p = this.validatedParams(method, params);
        return await this.resources.uninstallRemoteSkill(p);
      }
      case 'resources.readPlugins': {
        const p = this.validatedParams(method, params);
        return this.resources.readPlugins(p.workspaceId);
      }
      case 'resources.togglePlugin': {
        const p = this.validatedParams(method, params);
        return this.resources.togglePlugin(p);
      }
      case 'resources.approveProjectPlugin': {
        const p = this.validatedParams(method, params);
        return this.resources.approveProjectPlugin(p);
      }
      case 'resources.readAgents': {
        const p = this.validatedParams(method, params);
        return this.resources.readAgents(p.workspaceId);
      }
      case 'resources.inspectAgent': {
        const p = this.validatedParams(method, params);
        return this.resources.inspectAgent(p);
      }
      case 'resources.scanAgentImports': {
        const p = this.validatedParams(method, params);
        return this.resources.scanAgentImports(p);
      }
      case 'resources.importAgents': {
        const p = this.validatedParams(method, params);
        return this.resources.importAgents(p);
      }
      case 'memory.state': {
        const p = this.validatedParams(method, params);
        return await this.resources.memoryState(p);
      }
      case 'memory.write': {
        const p = this.validatedParams(method, params);
        return await this.resources.memoryWrite(p);
      }
      case 'memory.read': {
        const p = this.validatedParams(method, params);
        return await this.resources.memoryRead(p);
      }
      case 'insights.snapshot': {
        const p = this.validatedParams(method, params);
        return this.resources.insightsSnapshot(p);
      }
      case 'insights.rebuild': {
        const p = this.validatedParams(method, params);
        return this.resources.rebuildInsights(p);
      }
      case 'run.swarm': {
        const p = this.validatedParams(method, params);
        this.workspaces.get(p.workspaceId, true);
        const slot = this.kernel.slot(p);
        if (slot.handle.snapshot().identity.branchId !== p.branchId)
          throw new Error('STALE_BRANCH');
        const session = slot.handle.session;
        if (p.action.kind !== 'get' && p.action.kind !== 'history') {
          this.kernel.claimLocal(slot);
          if (slot.handle.isBusy() && p.action.kind !== 'stop' && p.action.kind !== 'pause')
            throw new Error('SESSION_BUSY');
          if (
            [
              'start',
              'auto',
              'startWritable',
              'apply',
              'undo',
              'restore',
              'verify',
              'retry',
              'resume',
            ].includes(p.action.kind) &&
            (session.getMode() === 'Plan' || session.getPermissionMode() === 'plan')
          )
            throw new Error('PLAN_MODE');
        }
        return await swarmWorkbench(
          sessionSwarm({ session, worktrees: this.worktrees, homeDir: this.workspaces.home }),
          p.action,
        );
      }
      case 'run.command':
        return await this.command(this.validatedParams(method, params));
      case 'run.commandList':
        return {
          commands: this.commands
            .getDefinitions()
            // 门禁外的命令不进补全目录：展示一个点了会假成功的条目比不展示更糟。
            .filter((definition) => !DESKTOP_UNHANDLED_COMMANDS.has(definition.name))
            .map((definition) => ({
              name: definition.name,
              usage: definition.usage,
              description: definition.description,
              interactionLevel: definition.interactionLevel ?? 'select',
            })),
        };
      case 'run.skillCatalog':
        return this.skillCatalog(this.validatedParams(method, params));
      case 'interaction.reply': {
        const p = this.validatedParams(method, params);
        this.kernel.interactions.replyInteraction(p);
        return {};
      }
      case 'session.runtimeSubscribe': {
        const p = this.validatedParams(method, params);
        const snapshot = this.kernel.subscribeRuntime(p.subscriptionId);
        // 刷新仅补发给本地视图，不能让已连接的远端再次收到审批请求。
        this.kernel.interactions.replayPending(this.notify);
        return snapshot;
      }
      case 'session.runtimeUnsubscribe':
        this.kernel.unsubscribeRuntime(this.validatedParams(method, params).subscriptionId);
        return {};
      case 'session.inspect': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        if (slot.view?.id !== p.subscriptionId) throw new Error('PRESENTATION_STALE');
        return this.kernel.inspect(slot);
      }
      case 'session.list': {
        const p = this.validatedParams(method, params);
        const manager = this.workspaces.manager(p.workspaceId);
        const keyword = p.query?.toLowerCase();
        // 每次列表读取只捕获一次凭证集合，避免搜索每条标题都重新读取配置。
        const redact = this.settings.captureRedactor(p.workspaceId);
        const list = await manager.list(p.page, {
          pageSize: 50,
          // 先脱敏再匹配，避免通过搜索结果推断历史标题中的密钥。
          filter: keyword
            ? (item) => redact(item.title).toLowerCase().includes(keyword)
            : undefined,
        });
        return this.projectHistory(list, redact);
      }
      case 'session.archived': {
        const p = this.validatedParams(method, params);
        const manager = this.workspaces.manager(p.workspaceId);
        const redact = this.settings.captureRedactor(p.workspaceId);
        // 过滤先于分页在 SessionManager 内完成，页码与总数只统计归档项。
        const list = await manager.list(p.page, {
          pageSize: 50,
          includeArchived: true,
          filter: (item) => item.archived === true,
        });
        return this.projectHistory(list, redact);
      }
      case 'session.readArchived': {
        const p = this.validatedParams(method, params);
        return await this.readArchivedConversation(p.workspaceId, p.conversationId);
      }
      case 'session.create': {
        const p = this.validatedParams(method, params);
        return this.kernel.open(p.workspaceId, undefined, p.profileId, p.worktree);
      }
      case 'session.open': {
        const p = this.validatedParams(method, params);
        return this.kernel.open(p.workspaceId, p.conversationId);
      }
      case 'session.close':
        await this.kernel.close(this.kernel.slot(this.validatedParams(method, params)));
        return {};
      case 'session.archive':
      case 'session.restore':
      case 'session.delete': {
        const p = this.validatedParams(method, params);
        await this.mutateSession(p.workspaceId, p.conversationId, method);
        return {};
      }
      case 'session.rename': {
        const p = this.validatedParams(method, params);
        await this.renameConversation(p.workspaceId, p.conversationId, p.title);
        return {};
      }
      case 'session.pin': {
        const p = this.validatedParams(method, params);
        await this.pinConversation(p.workspaceId, p.conversationId, p.pinned);
        return {};
      }
      case 'session.evidence': {
        // 只读聚合：直接复用 managed 会话的同一口径，不在这里另写统计。
        const slot = this.kernel.slot(this.validatedParams(method, params));
        return slot.handle.evidence();
      }
      case 'session.contextInspect': {
        const p = this.validatedParams(method, params);
        if (p.externalSessionId) {
          const ws = this.workspaces.get(p.workspaceId, true);
          const snap = this.external.getSnapshot(p.externalSessionId);
          if (!isSamePath(snap.session.workspaceRoot, ws.root)) {
            const ownedWt = snap.session.worktree;
            if (!ownedWt || !isSamePath(ownedWt.projectRoot, ws.root)) {
              throw new Error('FORBIDDEN');
            }
          }
          return this.external.inspectContext(p.externalSessionId);
        }
        if (!p.sessionId) throw new Error('SESSION_NOT_FOUND');
        const slot = this.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId });
        return await slot.handle.inspectContext();
      }
      case 'session.branchWithSummary': {
        const p = this.validatedParams(method, params);
        return await this.branchConversationWithSummary(
          p.workspaceId,
          p.conversationId,
          p.branchName,
          p.baseRecordId,
        );
      }
      case 'session.answerQuestion': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        this.kernel.interactions.resolveQuestion(slot, p.requestId, p.resolution);
        return { resolved: true as const };
      }
      case 'session.configure': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        this.workspaces.get(p.workspaceId, true);
        if (slot.cleanupFailed) throw new Error('SESSION_CLEANUP_FAILED');
        if (slot.closing) throw new Error('SESSION_BUSY');
        if (p.mode === 'FullAccess' && p.confirmFullAccess !== true) throw new Error('FORBIDDEN');
        await slot.handle.configure({
          profileId: p.profileId,
          role: p.role,
          mode: p.mode,
        });
        return slot.handle.configuration();
      }
      case 'run.start':
        return await this.startWithOptionalRestore(this.validatedParams(method, params));
      case 'media.stageBlob': {
        const p = this.validatedParams(method, params);
        const staged = await this.blobStore.stageBase64(p.base64, {
          name: p.name,
          sourcePath: p.sourcePath,
        });
        return this.toImageAttachmentDto(staged);
      }
      case 'media.stageBlobChunk': {
        const p = this.validatedParams(method, params);
        const now = Date.now();
        // 清理超过 2 分钟的未完成分片暂存，防止内存泄漏。
        for (const [id, entry] of this.pendingBlobUploads) {
          if (now - entry.updatedAt > 120_000) this.pendingBlobUploads.delete(id);
        }
        let upload = this.pendingBlobUploads.get(p.uploadId);
        if (!upload) {
          if (this.pendingBlobUploads.size >= 8) throw new Error('RESOURCE_LIMIT');
          upload = {
            chunks: Array.from({ length: p.total }, () => undefined),
            received: new Set<number>(),
            totalChars: 0,
            total: p.total,
            name: p.name,
            sourcePath: p.sourcePath,
            updatedAt: now,
          };
          this.pendingBlobUploads.set(p.uploadId, upload);
        }
        if (p.index >= upload.total || p.total !== upload.total) {
          this.pendingBlobUploads.delete(p.uploadId);
          throw new Error('INVALID_REQUEST');
        }
        const prevLen = upload.chunks[p.index]?.length ?? 0;
        const nextTotalChars = upload.totalChars - prevLen + p.chunk.length;
        if (nextTotalChars > 14_000_000) {
          this.pendingBlobUploads.delete(p.uploadId);
          throw new Error('RESOURCE_LIMIT');
        }
        upload.chunks[p.index] = p.chunk;
        upload.received.add(p.index);
        upload.totalChars = nextTotalChars;
        upload.updatedAt = now;
        if (upload.received.size < upload.total) {
          return { done: false };
        }
        this.pendingBlobUploads.delete(p.uploadId);
        const staged = await this.blobStore.stageBase64(upload.chunks.join(''), {
          name: upload.name,
          sourcePath: upload.sourcePath,
        });
        return {
          done: true,
          attachment: this.toImageAttachmentDto(staged),
        };
      }
      case 'media.stageWorkspaceFile': {
        const p = this.validatedParams(method, params);
        const root = this.resolveVerifiedExecutionRoot(p.workspaceId, p.worktreeId);
        const sandbox = new PathSandbox({ workspaceRoot: root });
        const safePath = sandbox.resolveSafePath(p.relativePath, { mode: 'read' });
        const staged = await this.blobStore.stageFile(safePath, {
          sourcePath: p.relativePath,
        });
        return this.toImageAttachmentDto(staged);
      }
      case 'media.readBlobDataUrl': {
        const p = this.validatedParams(method, params);
        const dataUrl = await this.readCachedBlobDataUrl(p.blobSha256, p.mediaType);
        if (!dataUrl) return { dataUrl: null };
        const CHUNK_SIZE = 500_000;
        if (dataUrl.length <= CHUNK_SIZE) {
          return { dataUrl };
        }
        const totalChunks = Math.ceil(dataUrl.length / CHUNK_SIZE);
        const idx = p.chunkIndex ?? 0;
        if (idx >= totalChunks) return { dataUrl: null };
        return {
          dataUrl: null,
          totalChunks,
          chunk: dataUrl.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE),
        };
      }
      case 'run.regenerate':
        return await this.regenerate(this.validatedParams(method, params));
      case 'run.cancel': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        return this.kernel.runs.cancel(slot, p.runId);
      }
      case 'split.release': {
        if (this.splitView?.id === this.validatedParams(method, params).subscriptionId) {
          this.splitView?.release();
          this.splitView = undefined;
        }
        return {};
      }
      case 'split.read': {
        const { workspaceId, conversationId, subscriptionId } = this.validatedParams(
          method,
          params,
        );
        this.splitView?.release();
        this.splitView = undefined;
        const slot = this.kernel.findSlot(workspaceId, conversationId);
        if (!slot || slot.closing) return { rows: null };
        // 独立只读监听，不能调用会替换主栏视图的 presentation.subscribe。
        let timer: ReturnType<typeof setTimeout> | undefined;
        const off = slot.handle.subscribeEvents(() => {
          if (!timer)
            timer = setTimeout(() => {
              timer = undefined;
              void this.notify({ type: 'split.changed', subscriptionId }).catch(() => {});
            }, 100);
        });
        this.splitView = {
          id: subscriptionId,
          release: () => {
            clearTimeout(timer);
            off();
          },
        };
        return { rows: splitRows(slot.handle.snapshot().messages) };
      }
      case 'browser.bind':
        return this.browser.bind(
          this.validatedParams(method, params),
          (ws, id) => this.kernel.findSlot(ws, id),
          this.observability.logger,
        );
      case 'browser.execute':
        throw new Error('FORBIDDEN');
      case 'run.steer':
        return this.v0118.handleRunSteer(this.validatedParams(method, params));
      case 'bots.workbench': {
        const p = this.validatedParams(method, params);
        const { root } = this.workspaces.get(p.workspaceId, true);
        this.bots ??= new BotRuntime({
          homeDirectory: this.workspaces.home,
          leaseCoordinator: this.kernel.leases,
          logger: this.observability.logger,
        });
        const view = await desktopBots(this.bots, root, p.action);
        this.workspaces.get(p.workspaceId, true);
        if (p.action.type !== 'read')
          await this.notify({ type: 'project.changed', workspaceId: p.workspaceId }, 'control');
        return view;
      }
      case 'project.tools':
        return this.v0119.handle(this.validatedParams(method, params));
      case 'gtd.getState':
        return this.v0118.handleGtdGetState();
      case 'gtd.patch':
        return this.v0118.handleGtdPatch(this.validatedParams(method, params));
      case 'settings.getAutoReview':
        return this.v0118.handleGetAutoReview();
      case 'settings.setAutoReview':
        return this.v0118.handleSetAutoReview(this.validatedParams(method, params));
      case 'run.status': {
        const slot = this.kernel.slot(this.validatedParams(method, params));
        this.kernel.runs.settleIfDone(slot);
        return slot.run ?? null;
      }
      case 'approval.reply': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        this.kernel.interactions.settleApproval(slot, p);
        return {};
      }
      case 'reference.candidates':
        return await this.collaboration.handleReferenceCandidates(
          this.validatedParams(method, params),
        );
      case 'reference.search':
        return await this.collaboration.handleReferenceSearch(this.validatedParams(method, params));
      case 'reference.read':
        return await this.collaboration.handleReferenceRead(this.validatedParams(method, params));
      case 'reference.readFile':
        return await this.collaboration.handleReferenceReadFile(
          this.validatedParams(method, params),
        );
      case 'reference.resolveFiles':
        return this.collaboration.handleReferenceResolveFiles(this.validatedParams(method, params));
      case 'collaboration.start':
        return await this.collaboration.handleCollaborationStart(
          this.validatedParams(method, params),
        );
      case 'collaboration.get':
        return this.collaboration.handleCollaborationGet(this.validatedParams(method, params));
      case 'collaboration.report':
        return this.collaboration.handleCollaborationReport(this.validatedParams(method, params));
      case 'collaboration.resume':
        return await this.collaboration.handleCollaborationResume(
          this.validatedParams(method, params),
        );
      case 'collaboration.cancel':
        return await this.collaboration.handleCollaborationCancel(
          this.validatedParams(method, params),
        );
      case 'checkpoint.list': {
        const p = this.validatedParams(method, params);
        return await this.listCheckpointsRpc(p);
      }
      case 'checkpoint.diff': {
        const p = this.validatedParams(method, params);
        return await this.diffCheckpointsRpc(p);
      }
      case 'checkpoint.restore': {
        const p = this.validatedParams(method, params);
        return await this.restoreCheckpointRpc(p);
      }
      case 'worktree.list': {
        const p = this.validatedParams(method, params);
        return await this.listWorktrees(p.workspaceId);
      }
      case 'worktree.checkout': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        if (ws.kind !== 'project') throw new Error('WORKSPACE_KIND_INVALID');
        if (this.worktrees.findByPath(ws.root)) throw new Error('WORKTREE_BRANCH_MISMATCH');
        return await checkoutLocalGitBranch(ws.root, p.branch, p.create === true);
      }
      case 'worktree.create': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        const created = await this.worktrees.create({
          projectRoot: ws.root,
          ...(p.name ? { name: p.name } : {}),
          ...(p.branch ? { branch: p.branch } : {}),
          ...(p.baseRef ? { baseRef: p.baseRef } : {}),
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
      case 'worktree.status': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        this.requireOwnedWorktree(p.id, ws.root);
        const st = await this.worktrees.status(p.id);
        return {
          id: st.id,
          projectRoot: st.projectRoot,
          worktreePath: st.worktreePath,
          branch: st.branch,
          baseRef: st.baseRef,
          baseCommit: st.baseCommit,
          ...(st.headCommit ? { headCommit: st.headCommit } : {}),
          exists: st.exists,
          linkVerified: st.linkVerified,
          dirty: st.dirty,
          untrackedCount: st.untrackedCount,
          aheadCount: st.aheadCount,
          behindCount: st.behindCount,
          additions: st.additions,
          deletions: st.deletions,
          changedFiles: st.changedFiles.map((f) => ({
            path: f.path,
            status: f.status,
            ...(f.oldPath ? { oldPath: f.oldPath } : {}),
            additions: f.additions,
            deletions: f.deletions,
            binary: f.binary,
          })),
        };
      }
      case 'worktree.diff': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        this.requireOwnedWorktree(p.id, ws.root);
        const redact = this.settings.captureRedactor(p.workspaceId);
        const diff = await this.worktrees.diff(p.id);
        const mapped: ViewFileDiff[] = diff.files.map((f) => ({
          path: redact(f.path),
          status: f.status,
          ...(f.oldPath ? { originalPath: redact(f.oldPath) } : {}),
          additions: f.additions,
          deletions: f.deletions,
          binary: f.binary,
          patch: redact(f.patch),
          truncated: f.truncated,
        }));
        const clamped = clampDesktopDiffFiles(mapped);
        return {
          id: diff.id,
          branch: diff.branch,
          baseCommit: diff.baseCommit,
          headCommit: diff.headCommit,
          additions: diff.additions,
          deletions: diff.deletions,
          truncated: diff.truncated || clamped.truncated,
          files: clamped.files,
        };
      }
      case 'worktree.previewMerge': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        this.requireOwnedWorktree(p.id, ws.root);
        const preview = await this.worktrees.previewMerge(p.id);
        return {
          worktreeId: preview.id,
          branch: preview.branch,
          baseRef: preview.targetBranch,
          aheadCount: preview.aheadCount,
          behindCount: preview.behindCount,
          worktreeDirty: preview.worktreeDirty,
          mainDirty: preview.mainDirty,
          canApply: preview.canApply,
          ...(preview.blockingReason ? { blockingReason: preview.blockingReason } : {}),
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
      case 'worktree.applyMerge': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        this.requireOwnedWorktree(p.id, ws.root);
        const outcome = await this.worktrees.applyMerge({
          id: p.id,
          previewToken: p.previewToken,
          ...(p.commitMessage ? { commitMessage: p.commitMessage } : {}),
        });
        if (outcome.status === 'conflict') {
          return {
            status: 'conflict',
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
      case 'worktree.remove': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        this.requireOwnedWorktree(p.id, ws.root);
        const outcome = await this.worktrees.remove({
          id: p.id,
          ...(p.force !== undefined ? { force: p.force } : {}),
          onBeforeRemove: async (rec) => {
            await this.closeIdleResourcesInWorktree(ws.id, ws.root, rec.worktreePath);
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
          details: [],
        };
      }
      case 'terminal.listShells': {
        const p = this.validatedParams(method, params);
        this.workspaces.get(p.workspaceId, true);
        return {
          shells: this.terminals.listShells(),
          activeTerminalsCount: this.terminals.liveCount(),
        };
      }
      case 'terminal.ensure': {
        const p = this.validatedParams(method, params);
        const target = await this.resolveTerminalTarget(p.workspaceId, p.sessionKey);
        return await this.terminals.ensure({
          workspaceId: p.workspaceId,
          sessionKey: p.sessionKey,
          cwd: target.cwd,
          cwdLabel: target.cwdLabel,
          ...(p.shellId ? { shellId: p.shellId } : {}),
          ...(p.cols !== undefined ? { cols: p.cols } : {}),
          ...(p.rows !== undefined ? { rows: p.rows } : {}),
        });
      }
      case 'terminal.create': {
        const p = this.validatedParams(method, params);
        const target = await this.resolveTerminalTarget(p.workspaceId, p.sessionKey);
        return await this.terminals.create({
          workspaceId: p.workspaceId,
          sessionKey: p.sessionKey,
          cwd: target.cwd,
          cwdLabel: target.cwdLabel,
          ...(p.shellId ? { shellId: p.shellId } : {}),
          ...(p.replaceTerminalId ? { replaceTerminalId: p.replaceTerminalId } : {}),
          ...(p.cols !== undefined ? { cols: p.cols } : {}),
          ...(p.rows !== undefined ? { rows: p.rows } : {}),
        });
      }
      case 'terminal.write': {
        const p = this.validatedParams(method, params);
        this.workspaces.get(p.workspaceId, true);
        this.terminals.write(p);
        return {};
      }
      case 'terminal.resize': {
        const p = this.validatedParams(method, params);
        this.workspaces.get(p.workspaceId, true);
        this.terminals.resize(p);
        return {};
      }
      case 'terminal.clear': {
        const p = this.validatedParams(method, params);
        this.workspaces.get(p.workspaceId, true);
        this.terminals.clear(p);
        return {};
      }
      case 'terminal.close': {
        const p = this.validatedParams(method, params);
        this.workspaces.get(p.workspaceId, true);
        return await this.terminals.close(p);
      }
      case 'presentation.subscribe':
      case 'presentation.resync': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        // 本地视图即本地持有：远程独占会话从这一刻起不再参与空闲回收。
        this.kernel.claimLocal(slot);
        this.kernel.views.subscribe(slot, p.subscriptionId);
        return {};
      }
      case 'presentation.unsubscribe': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        this.kernel.views.unsubscribe(slot, p.subscriptionId);
        return {};
      }
      case 'presentation.installed': {
        const p = this.validatedParams(method, params);
        const slot = this.kernel.slot(p);
        this.kernel.views.install(slot, p);
        return {};
      }
      case 'external.harnesses': {
        const p = this.validatedParams(method, params);
        if (p.workspaceId) this.workspaces.get(p.workspaceId);
        return this.external.listHarnesses();
      }
      case 'external.quota': {
        const p = this.validatedParams(method, params);
        this.workspaces.get(p.workspaceId, true);
        return await this.external.queryQuota(p.harnessId);
      }
      case 'external.saveHarness': {
        const p = this.validatedParams(method, params);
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
        return { harnesses };
      }
      case 'external.resetHarness': {
        const p = this.validatedParams(method, params);
        return { harnesses: this.external.resetBuiltinOverride(p.id) };
      }
      case 'external.toggleHarness': {
        const p = this.validatedParams(method, params);
        return { harnesses: this.external.toggleHarness(p.id, p.enabled) };
      }
      case 'external.deleteHarness': {
        const p = this.validatedParams(method, params);
        return { harnesses: this.external.deleteCustomHarness(p.id) };
      }
      case 'external.testHarness': {
        const p = this.validatedParams(method, params);
        const wsRoot = p.workspaceId ? this.workspaces.get(p.workspaceId, true).root : undefined;
        if (p.draft) {
          return await this.external.testHarness(
            {
              id: p.id ?? 'draft-probe',
              name: p.draft.name,
              transport: 'acp',
              command: p.draft.command,
              args: p.draft.args,
              ...(p.draft.envFrom ? { envFrom: p.draft.envFrom } : {}),
              enabled: true,
            },
            wsRoot,
          );
        }
        if (!p.id) throw new Error('INVALID_REQUEST');
        return await this.external.testHarness(p.id, wsRoot);
      }
      case 'external.list': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        return { items: this.external.listSessions(ws.root) };
      }
      case 'external.open': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        const initialPrompt = p.prompt?.trim();
        let allocatedWorktree: Awaited<ReturnType<WorktreeService['create']>> | undefined;
        if (p.worktree?.enabled) {
          allocatedWorktree = await this.worktrees.create({
            projectRoot: ws.root,
            ...(p.title || initialPrompt ? { name: p.title || initialPrompt } : {}),
            ...(p.worktree.branch ? { branch: p.worktree.branch } : {}),
            ...(p.worktree.baseRef ? { baseRef: p.worktree.baseRef } : {}),
          });
        }
        let opened: Awaited<ReturnType<ExternalSessionService['openSession']>>;
        try {
          opened = await this.external.openSession({
            workspaceRoot: allocatedWorktree ? allocatedWorktree.binding.worktreePath : ws.root,
            ...(allocatedWorktree
              ? { projectRoot: ws.root, worktree: allocatedWorktree.binding }
              : {}),
            harnessId: p.harnessId,
            ...(p.title ? { title: p.title } : {}),
            ...(p.modelId ? { modelId: p.modelId } : {}),
            ...(p.modeId ? { modeId: p.modeId } : {}),
            ...(p.thoughtLevel ? { thoughtLevel: p.thoughtLevel } : {}),
            ...(initialPrompt ? { requireIdleWorkspace: true } : {}),
          });
        } catch (openErr) {
          if (allocatedWorktree) {
            await this.worktrees
              .remove({ id: allocatedWorktree.record.id, force: true })
              .catch(() => {});
          }
          throw openErr;
        }
        if (initialPrompt) {
          try {
            return await this.external.dispatchPrompt({
              sessionId: opened.session.id,
              text: initialPrompt,
              expectedWorkspaceRoot: ws.root,
              ...(p.handoff ? { handoff: p.handoff } : {}),
              ...(p.references ? { references: p.references } : {}),
              ...(p.collaboration
                ? {
                    onTurnSettled: this.collaboration.createExternalTurnSettledReviewer({
                      workspaceId: p.workspaceId,
                      sessionId: opened.session.id,
                      promptText: initialPrompt,
                      intent: p.collaboration,
                    }),
                  }
                : {}),
            });
          } catch (err) {
            await this.external.deleteSession(opened.session.id, ws.root).catch(() => {});
            if (allocatedWorktree) {
              await this.worktrees
                .remove({ id: allocatedWorktree.record.id, force: true })
                .catch(() => {});
            }
            throw err;
          }
        }
        return opened;
      }
      case 'external.snapshot': {
        const p = this.validatedParams(method, params);
        const { snap } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        return snap;
      }
      case 'external.subscribe': {
        const p = this.validatedParams(method, params);
        const { snap } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        const existing = this.externalStreams.get(p.subscriptionId);
        if (existing) {
          existing.unsubscribe();
          existing.stream.close();
          this.externalStreams.delete(p.subscriptionId);
        }
        let previousSnapshot: Output<'external.snapshot'> | undefined =
          RESULTS['external.snapshot'].parse(snap);
        const stream = new LatestSnapshot<Output<'external.snapshot'>>(
          (subscriptionId, snapshot) => {
            const delta = buildExternalDelta(previousSnapshot, snapshot);
            previousSnapshot = snapshot;
            return this.notify(
              { type: 'external.delta', subscriptionId, sessionId: snap.session.id, ...delta },
              'data',
            );
          },
          (subscriptionId) => {
            const staleSub = this.externalStreams.get(subscriptionId);
            if (staleSub) {
              staleSub.unsubscribe();
              this.externalStreams.delete(subscriptionId);
            }
            if (!this.kernel.dead) {
              void this.notify(
                {
                  type: 'external.snapshotInvalidated',
                  subscriptionId,
                  sessionId: snap.session.id,
                },
                'control',
              ).catch(() => {});
            }
          },
        );
        stream.subscribe(p.subscriptionId);
        const unsubscribe = this.external.subscribeSession(snap.session.id, (nextSnap) => {
          stream.push(RESULTS['external.snapshot'].parse(nextSnap));
        });
        this.externalStreams.set(p.subscriptionId, {
          sessionId: snap.session.id,
          stream,
          unsubscribe,
        });
        return snap;
      }
      case 'external.unsubscribe': {
        const p = this.validatedParams(method, params);
        const sub = this.externalStreams.get(p.subscriptionId);
        if (sub) {
          sub.unsubscribe();
          sub.stream.unsubscribe(p.subscriptionId);
          this.externalStreams.delete(p.subscriptionId);
        }
        return {};
      }
      case 'external.prompt': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        return await this.external.dispatchPrompt({
          sessionId: current.session.id,
          text: p.text,
          expectedWorkspaceRoot: ws.root,
          ...(p.configOverrides ? { configOverrides: p.configOverrides } : {}),
          ...(p.handoff ? { handoff: p.handoff } : {}),
          ...(p.references ? { references: p.references } : {}),
          ...(p.collaboration
            ? {
                onTurnSettled: this.collaboration.createExternalTurnSettledReviewer({
                  workspaceId: p.workspaceId,
                  sessionId: current.session.id,
                  promptText: p.text,
                  intent: p.collaboration,
                }),
              }
            : {}),
        });
      }
      case 'external.rename': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        return await this.external.renameSession({
          sessionId: current.session.id,
          title: p.title,
          expectedWorkspaceRoot: ws.root,
        });
      }
      case 'external.setConfig': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        return await this.external.setSessionConfig({
          sessionId: current.session.id,
          configId: p.configId,
          category: p.category,
          value: p.value,
          expectedWorkspaceRoot: ws.root,
        });
      }
      case 'external.approve': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        await this.external.approveSession({
          sessionId: current.session.id,
          approvalId: p.approvalId,
          ...(p.optionId ? { optionId: p.optionId } : {}),
          ...(p.cancel !== undefined ? { cancel: p.cancel } : {}),
          expectedWorkspaceRoot: ws.root,
        });
        return {};
      }
      case 'external.cancel': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        await this.external.cancelSession(current.session.id, ws.root);
        return {};
      }
      case 'external.close': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        await this.terminals.closeBySession(`external:${current.session.id}`);
        await this.external.closeSession(current.session.id, ws.root);
        return {};
      }
      case 'external.archived': {
        const p = this.validatedParams(method, params);
        const ws = this.workspaces.get(p.workspaceId, true);
        return { items: this.external.listSessions(ws.root, { onlyArchived: true }) };
      }
      case 'external.archive': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        const archived = await this.external.archiveSession(current.session.id, ws.root);
        if (archived) await this.terminals.closeBySession(`external:${current.session.id}`);
        return { archived };
      }
      case 'external.unarchive': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        const restored = await this.external.unarchiveSession(current.session.id, ws.root);
        return { restored };
      }
      case 'external.delete': {
        const p = this.validatedParams(method, params);
        const { ws, snap: current } = this.requireOwnedExternalSession(p.workspaceId, p.sessionId);
        const ownedWorktreeId = current.worktree?.id ?? current.session.worktree?.id;
        await this.terminals.closeBySession(`external:${current.session.id}`);
        for (const [subId, sub] of this.externalStreams) {
          if (sub.sessionId === current.session.id) {
            sub.unsubscribe();
            sub.stream.close();
            this.externalStreams.delete(subId);
          }
        }
        const deleted = await this.external.deleteSession(current.session.id, ws.root);
        if (deleted && ownedWorktreeId) {
          await this.cleanupOrphanedWorktreeAfterSessionDelete(ws.id, ownedWorktreeId);
        }
        return { deleted };
      }
      case 'diagnostics.queryLogs': {
        const p = this.validatedParams(method, params);
        return await this.observability.query(p);
      }
      case 'diagnostics.getLogStats': {
        return await this.observability.stats();
      }
      case 'diagnostics.buildBundle': {
        const p = this.validatedParams(method, params);
        return await this.observability.buildDiagnosticBundle(p);
      }
      case 'diagnostics.recordMainEvent': {
        const p = this.validatedParams(method, params);
        const input = {
          level: p.level,
          process: 'main' as const,
          event: p.event,
          sessionId: p.sessionId ?? 'desktop-main',
          fields: p.fields ?? {},
        };
        if (p.event.startsWith('browser.'))
          await this.observability.logger.recordAudit({ ...input, domain: 'desktop.browser' });
        else if (isRemoteAudit(p.event))
          await this.observability.logger.recordAudit({ ...input, domain: 'host.remote' });
        else await this.observability.logger.record({ ...input, domain: 'desktop.main' });
        return {};
      }
      case 'diagnostics.reportClientError': {
        const p = this.validatedParams(method, params);
        const now = Date.now();
        while (
          this.clientErrorTimestamps.length > 0 &&
          now - (this.clientErrorTimestamps[0] ?? 0) >= this.clientErrorWindowMs
        ) {
          this.clientErrorTimestamps.shift();
        }
        if (this.clientErrorTimestamps.length >= this.clientErrorMaxPerWindow) {
          return {};
        }
        this.clientErrorTimestamps.push(now);
        const surface = sanitizeClientSurface(p.surface);
        const componentStackDigest = p.componentStack ? digestLogPath(p.componentStack) : undefined;
        await this.observability.logger.record({
          level: 'error',
          domain: 'desktop.renderer',
          process: 'renderer',
          event:
            p.source === 'error-boundary'
              ? 'renderer.error_boundary'
              : p.source === 'unhandled-rejection'
                ? 'renderer.unhandled_rejection'
                : 'renderer.uncaught_error',
          sessionId: 'desktop-renderer',
          fields: {
            source: p.source,
            errorName: sanitizeClientErrorName(p.errorName),
            ...(surface ? { surface } : {}),
            ...(componentStackDigest ? { componentStackDigest } : {}),
          },
        });
        return {};
      }
      default: {
        const configRes = await handleDesktopConfigRpc(method, params, {
          homeDir: this.workspaces.home,
          observability: this.observability,
          getWorkspaceRoot: (id) => this.workspaces.get(id).root,
          getSession: (id) => this.kernel.session(id),
        });
        if (configRes.handled) return configRes.result;
        const gitRes = await handleGitWorkbenchRpc(method, params, {
          resolveRoot: this.resolveVerifiedExecutionRoot.bind(this),
          isManaged: (root) => !!this.worktrees.findByPath(root),
          logger: this.observability.logger,
          homeDirectory: this.workspaces.home,
        });
        if (gitRes !== undefined) return gitRes;
        const res = await handleV019DesktopRpc(method, params, {
          homeDir: this.workspaces.home,
          observability: this.observability,
        });
        if (res.handled) return res.result;
        const v0115Res = await handleV0115DesktopRpc(method, params, {
          homeDir: this.workspaces.home,
          logger: this.observability.logger,
          resolveRoot: this.resolveVerifiedExecutionRoot.bind(this),
          getWorkspaceRoot: (id) => this.workspaces.get(id).root,
          isWorkspaceTrusted: (id) => this.workspaces.get(id).trusted,
          getLiveSession: (id) => {
            const slot = this.kernel.session(id);
            if (!slot) return undefined;
            return {
              workspaceId: slot.scope.workspaceId,
              getHistory: () => slot.handle.session.getHistory(),
              getActiveModel: () => slot.handle.session.getActiveProfile().id,
              getSystemPrompt: () => slot.handle.session.getSystemPrompt(),
            };
          },
        });
        if (v0115Res.handled) return v0115Res.result;
        throw new Error('FORBIDDEN');
      }
    }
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

  /** 历史页只投影白名单字段并统一脱敏；归档页与活跃页共用同一投影，避免两处字段漂移。 */
  private projectHistory(
    list: Awaited<ReturnType<SessionManager['list']>>,
    redact: (text: string) => string,
  ): Output<'session.list'> {
    return {
      ...list,
      items: list.items.map((item) => ({
        conversationId: item.conversationId,
        title: redact(item.title),
        messageCount: item.messageCount,
        lastActivityAt: item.lastActivityAt,
        pinned: item.pinned === true,
        unavailableReason: item.unavailableReason,
        ...(item.delegation
          ? {
              delegation: {
                parentSessionId: item.delegation.parentSessionId,
                ...(item.delegation.parentTitle
                  ? { parentTitle: redact(item.delegation.parentTitle) }
                  : {}),
                taskName: redact(item.delegation.taskName),
              },
            }
          : {}),
      })),
    };
  }
  /**
   * 只读读取单条归档（或历史）会话的消息与工具调用摘要：
   * - 全程不修改 `archive_state`，读取完毕立即在 `finally` 释放句柄与管理器，绝不残留写锁；
   * - 将同一轮内的连续助手步骤（`tool_use` + `tool_result` + 回复正文）折叠为单条助手记录并脱敏裁剪至安全帧预算内。
   */
  private async readArchivedConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<Output<'session.readArchived'>> {
    this.workspaces.get(workspaceId, true);
    const redact = this.settings.captureRedactor(workspaceId);
    const manager = this.workspaces.manager(workspaceId);
    try {
      const openedHandle = await manager.open(conversationId, { autoUpgradeLegacy: false });
      try {
        const meta = openedHandle.metadata;
        const canonical = await openedHandle.store.load();
        const toolErrors = new Map<string, boolean>();
        for (const msg of canonical) {
          if (msg.role !== 'tool') continue;
          for (const block of msg.content) {
            if (block.type === 'tool_result') {
              toolErrors.set(block.toolUseId, Boolean(block.isError));
            }
          }
        }

        type PreviewTurn = Output<'session.readArchived'>['items'][number];
        const merged: Array<{
          id: string;
          role: 'user' | 'assistant';
          timestamp: number;
          texts: string[];
          tools: Array<{ name: string; summary: string; isError?: boolean }>;
        }> = [];

        const summarizeToolInput = (rawInput: unknown): string => {
          if (rawInput && typeof rawInput === 'object') {
            const obj = rawInput as Record<string, unknown>;
            const candidate =
              obj.path ??
              obj.filePath ??
              obj.command ??
              obj.CommandLine ??
              obj.url ??
              obj.query ??
              obj.pattern ??
              obj.description;
            if (typeof candidate === 'string' && candidate.trim()) {
              return sanitizeDisplayText(redact(candidate.trim()), 120) ?? '';
            }
          }
          return '';
        };

        for (const msg of canonical) {
          if (msg.role === 'user') {
            const userTexts: string[] = [];
            for (const block of msg.content) {
              if (block.type === 'text' && block.text.trim()) {
                userTexts.push(redact(block.text.trim()));
              }
            }
            if (userTexts.length > 0) {
              merged.push({
                id: msg.id ?? randomUUID(),
                role: 'user',
                timestamp: msg.timestamp ?? meta?.lastActivityAt ?? 0,
                texts: userTexts,
                tools: [],
              });
            }
          } else if (msg.role === 'assistant') {
            const assistantTexts: string[] = [];
            const stepTools: Array<{ name: string; summary: string; isError?: boolean }> = [];
            for (const block of msg.content) {
              if (block.type === 'text' && block.text.trim()) {
                assistantTexts.push(redact(block.text.trim()));
              } else if (block.type === 'tool_use') {
                stepTools.push({
                  name: redact(block.name),
                  summary: summarizeToolInput(block.input),
                  isError: toolErrors.get(block.id) ?? false,
                });
              }
            }
            if (assistantTexts.length === 0 && stepTools.length === 0) continue;
            const prev = merged.at(-1);
            if (prev && prev.role === 'assistant') {
              prev.texts.push(...assistantTexts);
              prev.tools.push(...stepTools);
              if (msg.timestamp && msg.timestamp > prev.timestamp) {
                prev.timestamp = msg.timestamp;
              }
            } else {
              merged.push({
                id: msg.id ?? randomUUID(),
                role: 'assistant',
                timestamp: msg.timestamp ?? meta?.lastActivityAt ?? 0,
                texts: assistantTexts,
                tools: stepTools,
              });
            }
          }
        }

        let truncated = merged.length > 200;
        const tailSlice = truncated ? merged.slice(-200) : merged;
        let remainingBytes = 512 * 1024;
        const items: PreviewTurn[] = [];

        for (let i = tailSlice.length - 1; i >= 0; i -= 1) {
          const entry = tailSlice[i]!;
          let joinedText = entry.texts.join('\n\n');
          if (joinedText.length > 16_000) {
            joinedText = `${joinedText.slice(0, 16_000)}\n…`;
            truncated = true;
          }
          const byteLen = Buffer.byteLength(joinedText, 'utf8') + 256;
          if (byteLen > remainingBytes && items.length > 0) {
            truncated = true;
            break;
          }
          remainingBytes = Math.max(0, remainingBytes - byteLen);
          items.push({
            id: entry.id,
            role: entry.role,
            timestamp: Math.max(0, Math.trunc(entry.timestamp)),
            text: joinedText,
            toolSummaries: entry.tools.slice(0, 64),
          });
        }
        items.reverse();

        const rawTitle = meta?.customTitle ?? meta?.title ?? '';
        return {
          conversationId: openedHandle.conversationId,
          title: sanitizeDisplayText(redact(rawTitle), 200) || '未命名对话',
          archived: meta?.archived ?? true,
          ...(meta?.gitBranch
            ? { gitBranch: sanitizeDisplayText(redact(meta.gitBranch), 120) }
            : {}),
          lastActivityAt: Math.max(0, Math.trunc(meta?.lastActivityAt ?? 0)),
          messageCount: Math.max(0, Math.trunc(meta?.messageCount ?? canonical.length)),
          truncated,
          items,
        };
      } finally {
        await openedHandle.release();
      }
    } finally {
      await manager.close();
    }
  }

  /**
   * 归档/恢复/删除都以「会话文件不被本进程持有」为前提。
   *
   * - 运行中的会话直接拒绝（SESSION_IN_USE）：归档或删除会中断用户任务，不静默代做；
   * - 仅持有空闲句柄时先关闭再交给 SessionManager，否则同进程内的写锁会让操作以 SESSION_LOCKED 失败；
   * - 会话身份只在对应空间的桶内解析，跨空间同名 ID 不会命中别处历史。
   */
  private async mutateSession(
    workspaceId: string,
    conversationId: string,
    method: 'session.archive' | 'session.restore' | 'session.delete',
  ): Promise<void> {
    const slot = this.kernel.findSlot(workspaceId, conversationId);
    let deletedWorktreeId = method === 'session.delete' ? slot?.handle.worktree()?.id : undefined;
    if (slot) {
      if (slot.closing) throw new Error('SESSION_BUSY');
      if (slot.run && slot.run.phase !== 'idle') throw new Error('SESSION_IN_USE');
      await this.kernel.close(slot);
    }
    if (method === 'session.archive' || method === 'session.delete') {
      await this.terminals.closeBySession(`native:${workspaceId}:${conversationId}`);
    }
    const manager = this.workspaces.manager(workspaceId);
    try {
      if (method === 'session.archive') await manager.archiveSession(conversationId);
      else if (method === 'session.restore') await manager.restoreSession(conversationId);
      else {
        if (!deletedWorktreeId) {
          const matched = await manager
            .list(1, {
              pageSize: 1,
              includeArchived: true,
              filter: (item) => item.conversationId === conversationId,
            })
            .catch(() => undefined);
          deletedWorktreeId = matched?.items[0]?.worktree?.id;
        }
        await manager.deleteSession(conversationId);
        for (const openSlot of this.kernel.allSlots()) {
          if (openSlot.scope.workspaceId === workspaceId) {
            openSlot.handle.forgetDelegation(conversationId);
          }
        }
      }
    } finally {
      await manager.close();
    }
    if (method === 'session.delete' && deletedWorktreeId) {
      await this.cleanupOrphanedWorktreeAfterSessionDelete(workspaceId, deletedWorktreeId);
    }
  }
  /**
   * 重命名已打开或未打开的会话。
   *
   * - 句柄在本进程时走打开的 Store：不必抢写锁，运行中也能改名而不打断任务；
   * - 未打开时交给 SessionManager 自己取锁、追加 title 记录并释放；
   * - 两条路径都只写控制记录，不搬动文件、不改正文历史。
   */
  private async renameConversation(
    workspaceId: string,
    conversationId: string,
    title: string,
  ): Promise<void> {
    const slot = this.kernel.findSlot(workspaceId, conversationId);
    if (slot) {
      if (slot.closing) throw new Error('SESSION_BUSY');
      await slot.handle.rename(title);
      return;
    }
    const manager = this.workspaces.manager(workspaceId);
    try {
      await manager.renameSession(conversationId, title);
    } finally {
      await manager.close();
    }
  }
  /** 置顶只改列表次序；与重命名同样优先复用已打开的句柄，不要求先停止任务。 */
  private async pinConversation(
    workspaceId: string,
    conversationId: string,
    pinned: boolean,
  ): Promise<void> {
    const slot = this.kernel.findSlot(workspaceId, conversationId);
    if (slot) {
      if (slot.closing) throw new Error('SESSION_BUSY');
      await slot.handle.setPinned(pinned);
      return;
    }
    const manager = this.workspaces.manager(workspaceId);
    try {
      await manager.pinSession(conversationId, pinned);
    } finally {
      await manager.close();
    }
  }
  /**
   * 工作区或受管 Git Worktree 文件路径枚举（相对路径清单），供 composer `@` 文件补全与右侧工作台 `Files` 树使用。
   * 当传入 `worktreeId` 时强制核验该工作树归属当前工作区且通过四步 `.git` 双向回链校验。
   */
  private listFiles(
    workspaceId: string,
    query?: string,
    worktreeId?: string,
  ): Output<'workspace.listFiles'> {
    const root = this.resolveVerifiedExecutionRoot(workspaceId, worktreeId);
    return enumerateWorkspaceFiles(root, {
      maxFiles: 5000,
      maxDepth: 16,
      ...(query !== undefined ? { query } : {}),
    });
  }

  /**
   * 只读读取工作区或已验真受管工作树内的单个文件（硬禁区拒绝 `.kapibala` 与敏感 `.env*`，512 KiB UTF-8 截断并脱敏）。
   */
  private readFile(
    workspaceId: string,
    targetPath: string,
    worktreeId?: string,
  ): Output<'workspace.readFile'> {
    const root = this.resolveVerifiedExecutionRoot(workspaceId, worktreeId);
    const redact = this.settings.captureRedactor(workspaceId);
    const read = readWorkspaceFile({ root, targetPath });
    return {
      ...read,
      content: read.binary ? '' : redact(read.content),
    };
  }

  private resolveVerifiedExecutionRoot(workspaceId: string, worktreeId?: string): string {
    const workspace = this.workspaces.get(workspaceId, true);
    if (!worktreeId) return workspace.root;
    const rec = this.requireOwnedWorktree(worktreeId, workspace.root);
    if (!fs.existsSync(rec.worktreePath)) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        `Worktree directory missing: '${rec.worktreePath}'`,
      );
    }
    if (!this.worktrees.verifyLink(workspace.root, rec.worktreePath)) {
      throw new WorktreeError(
        'WORKTREE_LINK_INVALID',
        `Worktree link verification failed: '${rec.worktreePath}'`,
      );
    }
    return toNativePhysicalPath(rec.worktreePath);
  }

  /**
   * 列出指定工作区下的受管 Git Worktree，并结合当前空间内未归档本地会话、已打开槽位与外部会话计算占用状态（`inUse` / `prunable`）。
   */
  async listWorktrees(workspaceId: string): Promise<Output<'worktree.list'>> {
    const ws = this.workspaces.get(workspaceId, true);
    const [boundIds, gitInfo] = await Promise.all([
      this.collectBoundWorktreeIds(ws.id, ws.root, { includeArchived: false }),
      readLocalGitBranches(ws.root),
    ]);
    return {
      items: this.worktrees.list(ws.root).map((rec) => {
        const inUse = boundIds.has(rec.id);
        return {
          id: rec.id,
          projectRoot: rec.projectRoot,
          worktreePath: rec.worktreePath,
          branch: rec.branch,
          baseRef: rec.baseRef,
          baseCommit: rec.baseCommit,
          createdAt: rec.createdAt,
          inUse,
          prunable: !inUse,
        };
      }),
      ...(gitInfo.currentBranch ? { currentBranch: gitInfo.currentBranch } : {}),
      branches: gitInfo.branches,
    };
  }

  private async collectBoundWorktreeIds(
    workspaceId: string,
    workspaceRoot: string,
    options?: { readonly includeArchived?: boolean },
  ): Promise<Set<string>> {
    const bound = new Set<string>();
    for (const slot of this.kernel.allSlots()) {
      if (slot.scope.workspaceId !== workspaceId) continue;
      const wtId = slot.handle.worktree()?.id;
      if (wtId) bound.add(wtId);
    }
    const manager = this.workspaces.manager(workspaceId);
    try {
      let page = 1;
      for (;;) {
        const listed = await manager.list(page, {
          pageSize: 100,
          ...(options?.includeArchived ? { includeArchived: true } : {}),
        });
        for (const item of listed.items) {
          if (item.worktree?.id) bound.add(item.worktree.id);
        }
        if (page >= listed.pages) break;
        page += 1;
      }
    } finally {
      await manager.close();
    }
    try {
      for (const ext of this.external.listSessions(workspaceRoot, options)) {
        if (ext.worktree?.id) bound.add(ext.worktree.id);
      }
    } catch {
      // 外部会话目录不可读时不阻塞工作树列举。
    }
    return bound;
  }

  private async cleanupOrphanedWorktreeAfterSessionDelete(
    workspaceId: string,
    worktreeId: string,
  ): Promise<void> {
    try {
      const ws = this.workspaces.get(workspaceId, true);
      const rec = this.worktrees.get(worktreeId);
      if (!rec || !isSamePath(rec.projectRoot, ws.root)) return;
      const remainingRefs = await this.collectBoundWorktreeIds(ws.id, ws.root, {
        includeArchived: true,
      });
      if (remainingRefs.has(worktreeId)) return;
      await this.worktrees
        .remove({
          id: worktreeId,
          force: false,
          onBeforeRemove: async (targetRec) => {
            await this.closeIdleResourcesInWorktree(ws.id, ws.root, targetRec.worktreePath);
          },
        })
        .catch(() => {});
    } catch {
      // 会话删除已完成，工作树非强制回收失败（如存在未提交改动或未合并提交）静默保留目录。
    }
  }

  private requireOwnedWorktree(id: string, projectRoot: string) {
    const rec = this.worktrees.get(id);
    if (!rec || !isSamePath(rec.projectRoot, projectRoot)) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        `Worktree '${id}' does not belong to workspace`,
      );
    }
    return rec;
  }

  private externalOwnerWorkspaceId(session: {
    readonly workspaceRoot: string;
    readonly worktree?: { readonly projectRoot: string };
  }): string | undefined {
    return this.workspaces.findIdByRoot(session.worktree?.projectRoot ?? session.workspaceRoot);
  }

  private async closeIdleResourcesInWorktree(
    workspaceId: string,
    workspaceRoot: string,
    worktreePath: string,
  ): Promise<void> {
    const idleSlots = this.kernel.allSlots().filter((slot) => {
      if (slot.scope.workspaceId !== workspaceId || slot.closing) return false;
      this.kernel.runs.settleIfDone(slot);
      if (slot.run && slot.run.phase !== 'idle') return false;
      const wt = slot.handle.worktree();
      return Boolean(wt && isSamePath(wt.worktreePath, worktreePath));
    });
    for (const slot of idleSlots) {
      await this.kernel.close(slot);
    }
    const idleExternals = this.external
      .listSessions(workspaceRoot)
      .filter(
        (ext) =>
          ext.status === 'idle' &&
          ext.worktree &&
          isSamePath(ext.worktree.worktreePath, worktreePath),
      );
    for (const ext of idleExternals) {
      await this.terminals.closeBySession(`external:${ext.id}`);
      await this.external.closeSession(ext.id, workspaceRoot).catch(() => {});
    }
    await this.terminals.closeByCwd(worktreePath);
  }

  /**
   * 严格在宿主侧校验 `sessionKey` 归属并反解受信任终端工作目录（`worktreePath ?? workspace.root`），
   * 杜绝渲染进程传入任意文件系统路径越界启动交互式 Shell。
   */
  private async resolveTerminalTarget(
    workspaceId: string,
    sessionKey: string,
  ): Promise<{ readonly cwd: string; readonly cwdLabel: string }> {
    const ws = this.workspaces.get(workspaceId, true);
    if (sessionKey.startsWith('native:')) {
      const rest = sessionKey.slice('native:'.length);
      const colonIdx = rest.indexOf(':');
      if (colonIdx <= 0) throw new Error('FORBIDDEN');
      const keyWsId = rest.slice(0, colonIdx);
      const convId = rest.slice(colonIdx + 1);
      if (keyWsId !== workspaceId || !convId) throw new Error('FORBIDDEN');
      const openSlot = this.kernel.findSlot(workspaceId, convId);
      if (openSlot) {
        const wt = openSlot.handle.worktree();
        if (
          wt &&
          fs.existsSync(wt.worktreePath) &&
          this.worktrees.verifyLink(ws.root, wt.worktreePath)
        ) {
          return {
            cwd: toNativePhysicalPath(wt.worktreePath),
            cwdLabel: wt.branch || path.basename(wt.worktreePath),
          };
        }
        return { cwd: ws.root, cwdLabel: path.basename(ws.root) || ws.name };
      }
      const { executionRoot } = await this.resolveClosedConversationTarget(
        workspaceId,
        ws.root,
        convId,
        'fallback_root',
      );
      return { cwd: executionRoot, cwdLabel: path.basename(executionRoot) || ws.name };
    }
    if (sessionKey.startsWith('external:')) {
      const extId = sessionKey.slice('external:'.length);
      if (!extId) throw new Error('FORBIDDEN');
      const snap = this.external.getSnapshot(extId, ws.root);
      if (this.externalOwnerWorkspaceId(snap.session) !== ws.id) {
        throw new Error('FORBIDDEN');
      }
      const wt = snap.worktree;
      if (
        wt &&
        fs.existsSync(wt.worktreePath) &&
        this.worktrees.verifyLink(ws.root, wt.worktreePath)
      ) {
        return {
          cwd: toNativePhysicalPath(wt.worktreePath),
          cwdLabel: wt.branch || path.basename(wt.worktreePath),
        };
      }
      return {
        cwd: snap.session.workspaceRoot,
        cwdLabel: path.basename(snap.session.workspaceRoot) || ws.name,
      };
    }
    throw new Error('FORBIDDEN');
  }

  private async resolveClosedConversationTarget(
    workspaceId: string,
    workspaceRoot: string,
    conversationId: string,
    mode: 'strict_link' | 'fallback_root' = 'strict_link',
  ): Promise<{ readonly executionRoot: string }> {
    const manager = this.workspaces.manager(workspaceId);
    try {
      const openedHandle = await manager.open(conversationId, { autoUpgradeLegacy: false });
      try {
        const persistedWt: SessionWorktreeBinding | undefined = openedHandle.header?.worktree;
        if (!persistedWt) {
          return { executionRoot: workspaceRoot };
        }
        if (fs.existsSync(persistedWt.worktreePath)) {
          if (this.worktrees.verifyLink(workspaceRoot, persistedWt.worktreePath)) {
            return { executionRoot: toNativePhysicalPath(persistedWt.worktreePath) };
          }
          if (mode === 'fallback_root') {
            return { executionRoot: workspaceRoot };
          }
          throw new WorktreeError(
            'WORKTREE_LINK_INVALID',
            `Managed worktree link verification failed: ${persistedWt.worktreePath}`,
          );
        }
        return {
          executionRoot: mode === 'fallback_root' ? workspaceRoot : persistedWt.worktreePath,
        };
      } finally {
        await openedHandle.release();
      }
    } finally {
      await manager.close();
    }
  }

  private resolveExternalIdIfMatch(
    workspaceRoot: string,
    p: {
      readonly sessionId?: string;
      readonly conversationId?: string;
      readonly externalSessionId?: string;
    },
  ): string | undefined {
    if (p.externalSessionId) {
      return this.external.resolveSessionId(p.externalSessionId, workspaceRoot);
    }
    if (!p.conversationId && p.sessionId && !this.kernel.hasSession(p.sessionId)) {
      try {
        return this.external.resolveSessionId(p.sessionId, workspaceRoot);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private async listCheckpointsRpc(
    p: Output<'checkpoint.list'> extends never
      ? never
      : import('../shared/contracts.js').Params<'checkpoint.list'>,
  ): Promise<Output<'checkpoint.list'>> {
    const ws = this.workspaces.get(p.workspaceId, true);
    const extId = this.resolveExternalIdIfMatch(ws.root, p);
    if (extId) {
      return { items: await this.external.listSessionCheckpoints(extId, ws.root) };
    }
    const openSlot = p.sessionId
      ? this.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId })
      : p.conversationId
        ? this.kernel.findSlot(p.workspaceId, p.conversationId)
        : undefined;
    if (openSlot) {
      return { items: await openSlot.handle.checkpoints() };
    }
    if (!p.conversationId) throw new Error('INVALID_REQUEST');
    const { executionRoot } = await this.resolveClosedConversationTarget(
      p.workspaceId,
      ws.root,
      p.conversationId,
    );
    if (!fs.existsSync(executionRoot)) return { items: [] };
    const redact = this.settings.captureRedactor(p.workspaceId);
    const records = await this.checkpoints.listCheckpoints({
      projectRoot: ws.root,
      executionRoot,
      sessionId: p.conversationId,
    });
    return {
      items: records.map((rec) => ({
        ordinal: rec.ordinal,
        createdAt: rec.createdAt,
        startTree: rec.startTree,
        endTree: rec.endTree,
        additions: rec.additions,
        deletions: rec.deletions,
        changedFilesCount: rec.changedFiles.length,
        ...(rec.label ? { label: sanitizeDisplayText(redact(rec.label), 120) } : {}),
      })),
    };
  }

  private async diffCheckpointsRpc(
    p: import('../shared/contracts.js').Params<'checkpoint.diff'>,
  ): Promise<Output<'checkpoint.diff'>> {
    const ws = this.workspaces.get(p.workspaceId, true);
    const extId = this.resolveExternalIdIfMatch(ws.root, p);
    if (extId) {
      const diff = await this.external.diffSessionCheckpoints({
        sessionId: extId,
        expectedWorkspaceRoot: ws.root,
        ...(p.ordinal !== undefined ? { ordinal: p.ordinal } : {}),
        ...(p.fromOrdinal !== undefined ? { fromOrdinal: p.fromOrdinal } : {}),
        ...(p.toOrdinal !== undefined ? { toOrdinal: p.toOrdinal } : {}),
        ...(p.includeLiveWorktree !== undefined
          ? { includeLiveWorktree: p.includeLiveWorktree }
          : {}),
      });
      const clamped = clampDesktopDiffFiles(diff.files);
      return {
        available: diff.available,
        additions: diff.additions,
        deletions: diff.deletions,
        truncated: diff.truncated || clamped.truncated,
        files: clamped.files,
      };
    }
    const openSlot = p.sessionId
      ? this.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId })
      : p.conversationId
        ? this.kernel.findSlot(p.workspaceId, p.conversationId)
        : undefined;
    if (openSlot) {
      const diff = await openSlot.handle.checkpointDiff({
        ...(p.ordinal !== undefined ? { ordinal: p.ordinal } : {}),
        ...(p.fromOrdinal !== undefined ? { fromOrdinal: p.fromOrdinal } : {}),
        ...(p.toOrdinal !== undefined ? { toOrdinal: p.toOrdinal } : {}),
        ...(p.includeLiveWorktree !== undefined
          ? { includeLiveWorktree: p.includeLiveWorktree }
          : {}),
      });
      const clamped = clampDesktopDiffFiles(diff.files);
      return {
        available: diff.available,
        additions: diff.additions,
        deletions: diff.deletions,
        truncated: diff.truncated || clamped.truncated,
        files: clamped.files,
      };
    }
    if (!p.conversationId) throw new Error('INVALID_REQUEST');
    const { executionRoot } = await this.resolveClosedConversationTarget(
      p.workspaceId,
      ws.root,
      p.conversationId,
    );
    if (!fs.existsSync(executionRoot)) {
      return { available: false, additions: 0, deletions: 0, truncated: false, files: [] };
    }
    const redact = this.settings.captureRedactor(p.workspaceId);
    const diff = await this.checkpoints.diff({
      projectRoot: ws.root,
      executionRoot,
      sessionId: p.conversationId,
      ...(p.ordinal !== undefined ? { ordinal: p.ordinal } : {}),
      ...(p.fromOrdinal !== undefined ? { fromOrdinal: p.fromOrdinal } : {}),
      ...(p.toOrdinal !== undefined ? { toOrdinal: p.toOrdinal } : {}),
      ...(p.includeLiveWorktree !== undefined
        ? { includeLiveWorktree: p.includeLiveWorktree }
        : {}),
    });
    const mapped: ViewFileDiff[] = diff.files.map((f) => ({
      path: redact(f.path),
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
      patch: redact(f.patch),
      truncated: f.truncated,
    }));
    const clamped = clampDesktopDiffFiles(mapped);
    return {
      available: diff.available,
      additions: diff.additions,
      deletions: diff.deletions,
      truncated: diff.truncated || clamped.truncated,
      files: clamped.files,
    };
  }

  private async restoreCheckpointRpc(
    p: import('../shared/contracts.js').Params<'checkpoint.restore'>,
  ): Promise<Output<'checkpoint.restore'>> {
    const ws = this.workspaces.get(p.workspaceId, true);
    const extId = this.resolveExternalIdIfMatch(ws.root, p);
    if (extId) {
      const outcome = await this.external.restoreSessionCheckpoint({
        sessionId: extId,
        targetOrdinal: p.targetOrdinal,
        ...(p.force !== undefined ? { force: p.force } : {}),
        expectedWorkspaceRoot: ws.root,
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
    const openSlot = p.sessionId
      ? this.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId })
      : p.conversationId
        ? this.kernel.findSlot(p.workspaceId, p.conversationId)
        : undefined;
    if (openSlot) {
      this.kernel.runs.settleIfDone(openSlot);
      if (
        openSlot.cleanupFailed ||
        openSlot.closing ||
        openSlot.handle.isBusy() ||
        (openSlot.run && openSlot.run.phase !== 'idle')
      ) {
        throw new Error('SESSION_BUSY');
      }
      const outcome = await openSlot.handle.restoreCheckpoint(p.targetOrdinal, p.force);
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
    if (!p.conversationId) throw new Error('INVALID_REQUEST');
    const { executionRoot } = await this.resolveClosedConversationTarget(
      p.workspaceId,
      ws.root,
      p.conversationId,
    );
    if (!fs.existsSync(executionRoot)) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        `Execution root does not exist: '${executionRoot}'`,
      );
    }
    if (!isSamePath(executionRoot, ws.root) && !this.worktrees.verifyLink(ws.root, executionRoot)) {
      throw new WorktreeError(
        'WORKTREE_LINK_INVALID',
        `Execution root link invalid: '${executionRoot}'`,
      );
    }
    this.executionCoordinator.assertNotFenced(executionRoot);
    const outcome = await this.checkpoints.restore({
      projectRoot: ws.root,
      executionRoot,
      sessionId: p.conversationId,
      targetOrdinal: p.targetOrdinal,
      ...(p.force !== undefined ? { force: p.force } : {}),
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

  private async branchConversationWithSummary(
    workspaceId: string,
    conversationId: string,
    branchName?: string,
    baseRecordId?: string,
  ): Promise<Output<'session.branchWithSummary'>> {
    const ws = this.workspaces.get(workspaceId, true);
    const targetBranchId =
      branchName && /^[a-zA-Z0-9_-]+$/.test(branchName)
        ? branchName
        : `branch-${Date.now().toString(36)}`;
    const openSlot = this.kernel.findSlot(workspaceId, conversationId);
    if (openSlot) {
      this.kernel.runs.settleIfDone(openSlot);
      if (openSlot.cleanupFailed) throw new Error('SESSION_CLEANUP_FAILED');
      if (
        openSlot.closing ||
        openSlot.handle.isBusy() ||
        (openSlot.run && openSlot.run.phase !== 'idle')
      ) {
        throw new Error('SESSION_BUSY');
      }
      return await openSlot.handle.createBranchWithSummary(targetBranchId, {
        ...(baseRecordId ? { baseRecordId } : {}),
      });
    }
    const tempHandle = await this.assemble({
      projectRoot: ws.root,
      workspaceRoot: ws.root,
      checkpoints: this.checkpoints,
      worktrees: this.worktrees,
      executionCoordinator: this.executionCoordinator,
      observability: this.observability,
      blobStore: this.blobStore,
      process: 'agent-host',
      homeDirectory: this.workspaces.home,
      conversationId,
      approvalChannel: { requestApproval: async () => 'deny_once' },
      leaseCoordinator: this.kernel.leases,
      maxReadBytes: LIMITS.history,
    });
    try {
      return await tempHandle.createBranchWithSummary(targetBranchId, {
        ...(baseRecordId ? { baseRecordId } : {}),
      });
    } finally {
      await tempHandle.dispose();
    }
  }

  /** 斜杠命令执行：与 CLI 同一分发器；输出收集为 feedback，交互经对话框往返。 */
  private async command(p: {
    workspaceId: string;
    sessionId: string;
    input: string;
  }): Promise<Output<'run.command'>> {
    this.workspaces.get(p.workspaceId, true);
    const slot = this.kernel.slot(p);
    this.kernel.claimLocal(slot);
    const workspace = this.workspaces.get(p.workspaceId);
    const loaded: LoadedSettings = loadSettings({
      homeDir: this.workspaces.home,
      cwd: workspace.root,
      includeProject: workspace.trusted,
    });
    const feedback: string[] = [];
    // 斜杠命令取首个 token，裸退出别名（exit/quit）只匹配单词条：'exit now' 这类
    // 带空格的自然语言输入不是命令，必须继续交给模型处理。
    const trimmed = p.input.trim();
    const isCommand = trimmed.startsWith('/') || /^\S+$/.test(trimmed);
    const commandToken = isCommand
      ? trimmed.replace(/^\//, '').split(/\s+/)[0]?.toLowerCase()
      : undefined;
    const definition = commandToken ? this.commands.getDefinition(commandToken) : undefined;
    // getDefinition 已把别名归一到主名（quit → exit），未注册的输入交给 dispatcher 报未知命令。
    const unhandled = definition ? DESKTOP_UNHANDLED_COMMANDS.get(definition.name) : undefined;
    if (unhandled) {
      // 明确反馈而不是静默空操作：占位回调式的假成功会直接损害对命令系统的信任。
      feedback.push(unhandled);
      return { handled: true, feedback };
    }
    // /skill <名称> 无任务直发：与 CLI 同样使用宿主合成启动任务满足 core 的非空 userInput 约束，
    // 在此提前进入 start 收据管线，确保忙碌门禁与同步拒绝直接呈现为命令反馈。
    const skillOnly = /^\/skill\s+(\S+)\s*$/.exec(trimmed);
    const skillSubcommands = new Set(['import', 'install', 'update', 'uninstall']);
    if (skillOnly && !skillSubcommands.has(skillOnly[1].toLowerCase())) {
      const kickoff = EXPLICIT_SKILL_KICKOFF;
      try {
        await this.kernel.runs.start(
          {
            workspaceId: p.workspaceId,
            sessionId: p.sessionId,
            operationId: randomUUID(),
            input: kickoff,
          },
          (handle) => handle.runSkill(skillOnly[1], kickoff),
        );
      } catch (error) {
        feedback.push(`技能执行失败: ${(error as Error).message}`);
      }
      return { handled: true, feedback };
    }
    const handled = await this.commands.dispatch(
      p.input,
      this.commandContext(slot, feedback, loaded),
    );
    return { handled, feedback };
  }

  private get commands() {
    if (!this.commandDispatcher) this.commandDispatcher = createDefaultCommandDispatcher();
    return this.commandDispatcher;
  }

  /**
   * 会话技能目录的有界投影，供 `/` 补全面板的技能组。
   * 过滤口径与 CLI 的 `/skill ` 名字补全一致（userInvocable 且 available 且未禁用）：
   * 面板据此承诺「当前会话现在就能跑」——运行时 registry 不含会话启动后新增或
   * 改变信任状态的技能，不会虚列。诊断、激活态与目录预算不进此面（仍走
   * session.inspect），description 截 256 字符并给 truncated 标志，防止超大
   * 技能目录撑爆 wire 载荷。
   */
  private skillCatalog(p: { workspaceId: string; sessionId: string }): Output<'run.skillCatalog'> {
    const slot = this.kernel.slot(p);
    const catalog = slot.handle.session.getSkills();
    const limit = 500;
    const filtered = catalog.skills.filter(
      (skill) => skill.userInvocable && skill.available && !skill.disabled,
    );
    const skills = filtered.slice(0, limit).map((skill) => ({
      name: skill.name,
      description:
        skill.description.length > 256 ? `${skill.description.slice(0, 256)}…` : skill.description,
      scope: skill.scope,
    }));
    return {
      installed: catalog.skills.length > 0,
      skills,
      truncated: filtered.length > limit,
    };
  }

  /**
   * 构造桌面侧 CommandContext：会话来自托管槽位，交互经对话框往返，输出进命令反馈。
   * question/select/readSecret 三个交互端口由对话框真实承接；依赖 CLI 宿主回调的
   * 命令（model/exit）已被 dispatch 前的门禁拦截，回调在此仅作兜底——若被绕过
   * 必须显式抛错，绝不静默空操作制造假成功。
   */
  private commandContext(slot: Slot, feedback: string[], loaded: LoadedSettings): CommandContext {
    // 对话框往返交给内核统一挂起：与审批共用容量和失联清理，命令路径不再自建挂起表。
    const requestInteraction = (
      kind: 'question' | 'secret' | 'select',
      prompt: string,
      options?: { value: string; label: string }[],
    ) => this.kernel.interactions.requestInteraction(slot, kind, prompt, options);
    const output: CommandOutput = {
      log: (message) => feedback.push(message),
      error: (message) => feedback.push(message),
      write: (text) => feedback.push(text),
    };
    const workspace = this.workspaces.get(slot.scope.workspaceId);
    return {
      session: slot.handle.session,
      settings: loaded.settings,
      output,
      // 透传隔离 HOME、实际配置路径与项目根：命令介导的全局/项目写入（默认模型/路由/密钥/MCP/技能导入）
      // 必须落在当前工作区与 workspaces.home，settings 读取也要如实报告来源而不是「使用内置默认」。
      homeDir: this.workspaces.home,
      settingsPath: loaded.sourcePath,
      projectRoot: workspace.root,
      eventLogger: this.observability.logger,
      watches: {
        list: () => slot.handle.watches(),
        cancel: (watchId) => slot.handle.cancelWatch(watchId),
      },
      scanImportableSkills: (scope) =>
        scanImportableSkills({
          homeDir: this.workspaces.home,
          projectRoot: workspace.root,
          projectTrusted: workspace.trusted,
          settings: loadSettings({
            homeDir: this.workspaces.home,
            cwd: workspace.root,
            includeProject: workspace.trusted,
          }).settings,
          scope,
        }),
      importSkills: (request) =>
        importSkills({
          homeDir: this.workspaces.home,
          projectRoot: workspace.root,
          projectTrusted: workspace.trusted,
          settings: loadSettings({
            homeDir: this.workspaces.home,
            cwd: workspace.root,
            includeProject: workspace.trusted,
          }).settings,
          scope: request.scope,
          items: request.items,
          overwrite: request.overwrite,
        }),
      // 门禁外的兜底：正常路径不会到达（model/exit 已在 dispatch 前拦截）。
      onModelSwitched: () => {
        throw new Error('桌面端不支持会话内模型切换；请使用设置面板管理模型。');
      },
      onExit: async () => {
        throw new Error('桌面端没有退出命令；请直接关闭窗口或会话标签。');
      },
      isInputBusy: () => false,
      question: (prompt) => requestInteraction('question', prompt),
      readSecret: async (prompt) => (await requestInteraction('secret', prompt)) ?? '',
      select: async <T>(config: SelectConfig<T>) => {
        const reply = await requestInteraction(
          'select',
          config.message,
          config.options.map((option) => ({
            value: String(option.value),
            label: option.label,
          })),
        );
        if (reply === undefined) return null;
        const match = config.options.find((option) => String(option.value) === reply);
        return match ? match.value : null;
      },
      dispatcher: this.commands,
      external: this.external,
      checkpoints: this.checkpoints,
      worktrees: this.worktrees,
      executionRoot: (() => {
        const slotWt = slot.handle.worktree();
        return slotWt &&
          fs.existsSync(slotWt.worktreePath) &&
          this.worktrees.verifyLink(workspace.root, slotWt.worktreePath)
          ? toNativePhysicalPath(slotWt.worktreePath)
          : workspace.root;
      })(),
      onCheckpointRestored: () => {
        this.kernel.inspectionChanged(slot);
      },
      onBeforeRemoveWorktree: async (rec) => {
        await this.closeIdleResourcesInWorktree(workspace.id, workspace.root, rec.worktreePath);
      },
      runSkill: async (name, task) => {
        // 显式技能走与 run.start 相同的收据管线：忙碌反映、事件流、取消语义保持一致。
        // 必须 await：start 的同步门禁（忙碌/展示未就绪/限额）拒绝时要把失败
        // 交回 dispatcher 输出为命令反馈——fire-and-forget 会让失败静默消失，
        // 用户只会看到「什么都没发生」。
        await this.kernel.runs.start(
          {
            workspaceId: slot.scope.workspaceId,
            sessionId: slot.scope.sessionId,
            operationId: randomUUID(),
            input: task,
          },
          (handle) => handle.runSkill(name, task),
        );
      },
    };
  }

  private async startWithOptionalRestore(
    p: import('../shared/contracts.js').Params<'run.start'>,
  ): Promise<RunReceipt> {
    // 本地发送即本地持有：命中远程独占会话时原子接管，沿用原槽位。
    const slot = this.kernel.slot(p);
    this.kernel.claimLocal(slot);
    const receipt = await this.kernel.runs.start(p);
    if (p.collaboration && slot.running) {
      const intent = p.collaboration;
      void slot.running.then(async () => {
        if (slot.run?.result !== 'completed') return;
        const targetKind = intent.targetKind ?? 'turn_delta';
        const latestCp =
          targetKind === 'turn_delta'
            ? (await slot.handle.checkpoints().catch(() => []))[0]
            : undefined;
        const assistantReply =
          targetKind === 'reply_advisory'
            ? this.collaboration.extractLastAssistantReply(slot.handle.snapshot().messages)
            : undefined;
        await this.collaboration
          .startReviewOrRecordFailure({
            workspaceId: p.workspaceId,
            sessionId: p.sessionId,
            isExternal: false,
            anchorTurnId: receipt.runId,
            reviewer: intent.reviewer,
            target:
              targetKind === 'commit' && intent.commitSha
                ? { kind: 'commit', commitSha: intent.commitSha }
                : targetKind === 'reply_advisory'
                  ? {
                      kind: 'reply_advisory',
                      turnId: receipt.runId,
                      replyText: assistantReply ?? '',
                    }
                  : targetKind === 'turn_delta'
                    ? {
                        kind: 'turn_delta',
                        turnId: receipt.runId,
                        ...(latestCp?.startTree ? { baselineTree: latestCp.startTree } : {}),
                        ...(latestCp?.endTree ? { snapshotTree: latestCp.endTree } : {}),
                      }
                    : { kind: 'uncommitted_changes' },
            taskSummary: p.input.slice(0, 2000),
            mode:
              intent.action === 'multi_review' ? 'fixed_snapshot_multi_review' : 'iterative_review',
            ...(intent.maxRounds !== undefined ? { maxRounds: intent.maxRounds } : {}),
            ...(intent.multiReviewCount !== undefined
              ? { multiReviewCount: intent.multiReviewCount }
              : {}),
            autoFix: intent.autoFix === true,
            ...(intent.requireChecksPassed !== undefined
              ? { requireChecksPassed: intent.requireChecksPassed }
              : {}),
          })
          .catch((err) => {
            this.observability.logger
              ?.record({
                level: 'warn',
                domain: 'host.collaboration',
                event: 'collaboration.review_started',
                sessionId: p.sessionId,
                fields: {
                  status: 'failed',
                  reason: err instanceof Error ? err.message.slice(0, 160) : 'auto_start_failed',
                },
              })
              .catch(() => {});
          });
      });
    }
    return receipt;
  }

  private async regenerate(
    p: import('../shared/contracts.js').Params<'run.regenerate'>,
  ): Promise<RunReceipt> {
    this.kernel.claimLocal(this.kernel.slot(p));
    return this.kernel.runs.start({
      workspaceId: p.workspaceId,
      sessionId: p.sessionId,
      operationId: p.operationId ?? randomUUID(),
      input: p.input?.trim() || '<regenerate>',
      regenerate: true,
      ...(p.restoreFiles !== undefined ? { restoreFiles: p.restoreFiles } : {}),
      ...(p.force !== undefined ? { force: p.force } : {}),
      ...(p.targetMessageId !== undefined ? { targetMessageId: p.targetMessageId } : {}),
    });
  }

  /**
   * 带 8 条上限与 15s TTL 的 `BlobStore.readDataUrl` LRU 读取包装，
   * 防止多片连续拉取同一张大图时反复触盘并重复 Base64 编码。
   */
  private async readCachedBlobDataUrl(
    blobSha256: string,
    mediaType: Parameters<BlobStore['readDataUrl']>[1],
  ): Promise<string | null> {
    const key = `${blobSha256}:${mediaType}`;
    const now = Date.now();
    const cached = this.blobDataUrlCache.get(key);
    if (cached) {
      if (cached.expiresAt > now) {
        this.blobDataUrlCache.delete(key);
        this.blobDataUrlCache.set(key, cached);
        return cached.dataUrl;
      }
      this.blobDataUrlCache.delete(key);
    }
    const dataUrl = await this.blobStore.readDataUrl(blobSha256, mediaType);
    if (!dataUrl) return null;
    for (const [entryKey, entryVal] of this.blobDataUrlCache) {
      if (entryVal.expiresAt <= now) {
        this.blobDataUrlCache.delete(entryKey);
      }
    }
    while (this.blobDataUrlCache.size >= this.blobDataUrlCacheMax) {
      const oldest = this.blobDataUrlCache.keys().next().value;
      if (oldest === undefined) break;
      this.blobDataUrlCache.delete(oldest);
    }
    this.blobDataUrlCache.set(key, {
      dataUrl,
      expiresAt: now + this.blobDataUrlCacheTtlMs,
    });
    return dataUrl;
  }
}

const execFileAsync = promisify(execFile);

/**
 * 读取指定项目根目录下的本地 Git 分支清单与当前检出分支。
 * 失败边界：目录非 Git 仓库、系统缺少 git 或命令超时时返回空列表且不抛错，绝不阻断 `worktree.list`。
 */
async function readLocalGitBranches(
  cwd: string,
): Promise<{ readonly currentBranch?: string; readonly branches: string[] }> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['branch', '--format=%(HEAD)\t%(refname:strip=2)', '--sort=-committerdate'],
      { cwd, timeout: 3_000, maxBuffer: 512 * 1024, windowsHide: true },
    );
    let currentBranch: string | undefined;
    const others: string[] = [];
    const seen = new Set<string>();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line) continue;
      const tabIdx = line.indexOf('\t');
      const headMark = tabIdx >= 0 ? line.slice(0, tabIdx).trim() : '';
      const name = (tabIdx >= 0 ? line.slice(tabIdx + 1) : line).trim();
      if (!name || name.length > 256 || seen.has(name)) continue;
      seen.add(name);
      if (headMark === '*') currentBranch = name;
      else others.push(name);
      if (seen.size >= 500) break;
    }
    const branches = currentBranch ? [currentBranch, ...others] : others;
    return { ...(currentBranch ? { currentBranch } : {}), branches };
  } catch {
    return { branches: [] };
  }
}

/**
 * 切换或新建当前项目根目录的本地 Git 分支（不强切，存在未提交冲突时原样拒绝）。
 * 前置约束：拒绝 `-` 开头、`..` 及空白/控制字符，避免参数注入或非法引用名。
 */
async function checkoutLocalGitBranch(
  cwd: string,
  rawBranch: string,
  create: boolean,
): Promise<{ readonly currentBranch?: string; readonly branches: string[] }> {
  const branch = rawBranch.trim();
  if (
    !branch ||
    branch.startsWith('-') ||
    branch.includes('..') ||
    /[\s~^:?*[\]\\@{}]/.test(branch) ||
    [...branch].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  ) {
    throw new Error('INVALID_BRANCH_NAME');
  }
  const args = create
    ? ['checkout', '-b', branch]
    : ['switch', '--no-overwrite-ignore', '--', branch];
  try {
    await execFileAsync('git', args, {
      cwd,
      timeout: 10_000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    const stderr =
      typeof (error as { stderr?: unknown })?.stderr === 'string'
        ? (error as { stderr: string }).stderr.trim()
        : '';
    const detail = stderr.split(/\r?\n/)[0]?.slice(0, 200);
    throw new Error(detail ? `GIT_CHECKOUT_FAILED: ${detail}` : 'GIT_CHECKOUT_FAILED');
  }
  return readLocalGitBranches(cwd);
}
