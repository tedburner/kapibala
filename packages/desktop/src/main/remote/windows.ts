import { deviceFingerprint } from '@kiturone/kapibala-protocol/noise';
import { REMOTE_EVENTS } from '@kiturone/kapibala-protocol/remote';
import {
  type BrowserWindow,
  MessageChannelMain,
  type MessagePortMain,
  type WebContents,
} from 'electron';
import type { ResolvedDesktopLocale } from '../../shared/i18n/index.js';
import {
  REMOTE_WINDOW_METHODS,
  type RemoteHostSummary,
  type RemoteLinkPhase,
  type RemoteWindowBinding,
  type RemoteWindowRequest,
} from '../../shared/remote-window.js';
import { RemoteHostClient } from './client.js';
import type { PairedHost, RemoteHostStore } from './hosts.js';
import type { RemoteIdentity } from './identity.js';

/** 远程窗口的创建结果；`expectedURL` 用于校验窗口主框架来源。 */
export interface CreatedRemoteWindow {
  readonly win: BrowserWindow;
  readonly expectedURL: string;
}

/**
 * 远程窗口管理器的外部依赖。
 * 设计取舍：窗口创建交给入口（复用同一套安全守卫与图标），管理器只持有登记表与连接，
 *   这样新增窗口种类不需要在管理器里复制沙箱、权限与请求拦截策略。
 */
export interface RemoteWindowManagerDeps {
  /** 用远程窗口专用的 preload 与入口参数创建窗口。 */
  readonly createWindow: (hostId: string, title: string) => CreatedRemoteWindow;
  readonly hosts: RemoteHostStore;
  readonly identity: () => RemoteIdentity;
  /** 本机在主机侧显示的设备名。 */
  readonly deviceName: string;
  /** 远程窗口的界面语言；由入口按本机偏好解析后下发。 */
  readonly locale: () => ResolvedDesktopLocale;
  readonly audit: (event: string, fields: Record<string, string | number>) => void;
  /** 连接阶段变化后刷新设置页列表。 */
  readonly notifyMain: () => void;
}

interface WindowSession {
  readonly hostId: string;
  readonly webContentsId: number;
  readonly win?: BrowserWindow;
  /** 创建时确定的入口 URL；独立远程窗口的 IPC 来源校验要求发送帧与它逐字一致。 */
  readonly expectedURL?: string;
  port?: MessagePortMain;
  /** 本窗口附着的订阅；事件按它过滤，避免同一主机的两个窗口互相看到对方的会话流。 */
  readonly subscriptions: Set<string>;
}

interface LinkRuntime {
  readonly client: RemoteHostClient;
  candidate?: PairedHost;
  phase: RemoteLinkPhase;
  reason?: string;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryDelayMs?: number;
}

const AUTO_RETRY_INITIAL_MS = 10_000;
const AUTO_RETRY_MAX_MS = 60_000;
/** 会建立单连接会话订阅并返回 `subscriptionId` 的远程方法集合（原生附着与外部代理打开/附着）。 */
const SUBSCRIPTION_OPEN_METHODS: ReadonlySet<string> = new Set([
  'session.attach',
  'external.open',
  'external.attach',
]);

/**
 * 出站远程窗口与连接的登记表。
 *
 * 前置约束：
 * - 一台主机同时只有一个远程窗口与一条连接；重复打开只聚焦既有窗口；
 * - 渲染层只能经专用端口调用 `REMOTE_WINDOW_METHODS` 白名单内的方法，参数与结果都不落地；
 * - 窗口关闭、连接失败或主机记录被移除时必须释放订阅与端口，不能留下半条通道。
 *
 * 失败边界：连接失败只影响该主机的窗口，本机窗口与其它主机不受影响；
 *   未知主机、未知窗口与非白名单方法一律以固定错误码拒绝。
 *
 * 设计取舍：连接按主机共享、窗口按主机唯一，是为了让「同一台主机两个窗口」这种状态不可能出现——
 *   否则同一会话会被两条独立订阅观察，审批与回执会各算一次，用户看到的结果互相矛盾。
 */
export class RemoteWindowManager {
  private readonly windows = new Map<number, WindowSession>();
  private readonly mainSessions = new Map<number, WindowSession>();
  private readonly links = new Map<string, LinkRuntime>();
  private closedAll = false;

  constructor(private readonly deps: RemoteWindowManagerDeps) {}

  /**
   * 后台自动连接已配对主机，使主机菜单默认呈现真实在线状态与连接路径。
   * 前置约束：若尚无已配对主机则直接返回，不触发本机身份/ACL 初始化。
   */
  startAutoConnect(): void {
    if (this.closedAll) return;
    const saved = this.deps.hosts.list();
    if (saved.length === 0) return;
    for (const host of saved) {
      if (this.links.has(host.hostId)) continue;
      try {
        const runtime = this.ensureLink(host);
        this.connect(runtime);
      } catch {
        // 身份存储不可用时不阻断本机主窗口启动。
        return;
      }
    }
  }

  /** 打开或聚焦一台主机的远程窗口；主机记录不存在时拒绝。 */
  open(hostId: string): void {
    const host = this.deps.hosts.get(hostId);
    if (!host) throw new Error('REMOTE_HOST_UNKNOWN');
    const existing = this.sessionOfHost(hostId);
    if (existing?.win && !existing.win.isDestroyed()) {
      if (existing.win.isMinimized()) existing.win.restore();
      existing.win.show();
      existing.win.focus();
      return;
    }
    const created = this.deps.createWindow(hostId, `${host.name} · Kapibala`);
    const webContentsId = created.win.webContents.id;
    this.windows.set(webContentsId, {
      hostId,
      webContentsId,
      win: created.win,
      expectedURL: created.expectedURL,
      subscriptions: new Set(),
    });
    created.win.on('closed', () => this.onClosed(webContentsId));
    this.deps.audit('remote.window_opened', { status: 'opened', hostDigest: hostId });
  }

  /** 是否为已登记的远程窗口；IPC 来源校验依赖它。 */
  isRemoteWindow(webContentsId: number): boolean {
    return this.windows.has(webContentsId);
  }

  /** 远程窗口的预期入口 URL；来源校验拿它和发送帧地址逐字比较。 */
  expectedUrl(webContentsId: number): string | undefined {
    return this.windows.get(webContentsId)?.expectedURL;
  }

  /** 设置页读取的出站主机列表：配对记录 + 当前连接阶段。 */
  summaries(): RemoteHostSummary[] {
    const hosts = new Map(this.deps.hosts.list().map((host) => [host.hostId, host]));
    for (const [id, runtime] of this.links) if (runtime.candidate) hosts.set(id, runtime.candidate);
    return [...hosts.values()].map((host) => {
      const runtime = this.links.get(host.hostId);
      const phase = runtime?.phase ?? 'idle';
      return {
        hostId: host.hostId,
        name: host.name,
        ...(runtime?.candidate ? { provisional: true } : {}),
        url: host.url,
        fingerprint: deviceFingerprint(host.hostStaticKey),
        phase,
        ...(phase === 'connected' && runtime?.client.transport
          ? { transport: runtime.client.transport }
          : {}),
        ...(host.relayUrl && host.relayRouteId ? { hasRelay: true } : {}),
        ...(runtime?.reason === undefined ? {} : { reason: runtime.reason }),
        pairedAt: host.pairedAt,
        lastSeenAt: host.lastSeenAt,
        windowOpen: this.sessionsOfHost(host.hostId).length > 0,
      };
    });
  }

  /**
   * 远程窗口 preload 的绑定入口：交付主机信息并新建一条专用端口。
   * 前置约束：只有已登记窗口可以调用；重复调用会替换旧端口，旧端口随之关闭。
   */
  bind(sender: WebContents): RemoteWindowBinding {
    const session = this.windows.get(sender.id);
    if (!session) throw new Error('REMOTE_WINDOW_UNKNOWN');
    const host = this.deps.hosts.get(session.hostId);
    if (!host) throw new Error('REMOTE_HOST_UNKNOWN');
    return this.bindHost(session, sender, host);
  }

  /**
   * 主窗口内切换到指定远端主机：交付专用受限端口并复用已有后台连接。
   * 失败边界：未知主机拒绝；切换主机前自动释放原主窗口端口，但不关闭后台连接。
   */
  attachMain(sender: WebContents, hostId: string): RemoteWindowBinding {
    const host = this.deps.hosts.get(hostId);
    if (!host) throw new Error('REMOTE_HOST_UNKNOWN');
    this.detachMain(sender.id);
    const session: WindowSession = {
      hostId,
      webContentsId: sender.id,
      subscriptions: new Set(),
    };
    this.mainSessions.set(sender.id, session);
    return this.bindHost(session, sender, host);
  }

  /** 两类视图都从同一连接快照开始，避免已在线的主机缺少首次线路信息。 */
  private bindHost(
    session: WindowSession,
    sender: WebContents,
    host: PairedHost,
  ): RemoteWindowBinding {
    this.attachPort(session, sender);
    const existing = this.links.get(host.hostId);
    if (existing?.phase === 'failed') this.resetLink(host.hostId);
    const runtime = this.ensureLink(host);
    this.connect(runtime);
    this.deps.notifyMain();
    return {
      hostId: host.hostId,
      hostName: host.name,
      url: host.url,
      fingerprint: deviceFingerprint(host.hostStaticKey),
      phase: runtime.phase,
      ...(runtime.phase === 'connected' && runtime.client.transport
        ? { transport: runtime.client.transport }
        : {}),
      ...(runtime.reason === undefined ? {} : { reason: runtime.reason }),
      locale: this.deps.locale(),
    };
  }

  /** 主窗口切回本机视图：关闭主窗口的远程端口与订阅，保持后台连接在线以便随时秒切。 */
  detachMain(senderId: number): void {
    const session = this.mainSessions.get(senderId);
    if (!session) return;
    this.mainSessions.delete(senderId);
    this.releasePort(session);
    this.deps.notifyMain();
  }

  /** 删除配对记录时同时关闭窗口、主窗口附着与连接。 */
  forget(hostId: string): void {
    const session = this.sessionOfHost(hostId);
    if (session?.win && !session.win.isDestroyed()) session.win.destroy();
    for (const [senderId, embedded] of [...this.mainSessions]) {
      if (embedded.hostId === hostId) this.detachMain(senderId);
    }
    const runtime = this.links.get(hostId);
    if (runtime?.retryTimer) clearTimeout(runtime.retryTimer);
    runtime?.client.close();
    this.links.delete(hostId);
  }

  /**
   * 用一次性邀请码发起首次配对。
   * 前置约束：邀请码只用于这一次握手，不写入配对记录；阶段变化经事件回报，不在 IPC 上阻塞等待人工确认。
   */
  pair(host: PairedHost, code: Uint8Array): void {
    for (const [id, link] of this.links) {
      if (!link.candidate) continue;
      if (link.phase !== 'failed') throw new Error('PAIRING_BUSY');
      this.resetLink(id);
    }
    this.resetLink(host.hostId);
    const runtime = this.ensureLink(host, code);
    this.connect(runtime);
  }

  /** 重新建立一条已有配对记录的连接；失败原因通过阶段事件回报。 */
  reconnect(hostId: string): void {
    const host = this.deps.hosts.get(hostId);
    if (!host) throw new Error('REMOTE_HOST_UNKNOWN');
    this.resetLink(hostId);
    const runtime = this.ensureLink(host);
    this.connect(runtime);
  }

  /** 主进程退出：关闭全部出站连接；窗口由入口统一销毁。 */
  closeAll(): void {
    this.closedAll = true;
    for (const session of this.mainSessions.values()) session.port?.close();
    this.mainSessions.clear();
    for (const runtime of this.links.values()) {
      if (runtime.retryTimer) clearTimeout(runtime.retryTimer);
      runtime.client.close();
    }
    this.links.clear();
  }

  private onClosed(webContentsId: number): void {
    const session = this.windows.get(webContentsId);
    if (!session) return;
    this.windows.delete(webContentsId);
    this.releasePort(session);
    if (this.sessionsOfHost(session.hostId).length > 0) return;
    const runtime = this.links.get(session.hostId);
    if (runtime?.retryTimer) clearTimeout(runtime.retryTimer);
    runtime?.client.close();
    this.links.delete(session.hostId);
    this.deps.audit('remote.window_closed', { status: 'closed', hostDigest: session.hostId });
    this.deps.notifyMain();
  }

  private sessionOfHost(hostId: string): WindowSession | undefined {
    for (const session of this.windows.values()) {
      if (session.hostId === hostId) return session;
    }
    return undefined;
  }

  private sessionsOfHost(hostId: string): WindowSession[] {
    const result: WindowSession[] = [];
    for (const session of this.windows.values()) {
      if (session.hostId === hostId) result.push(session);
    }
    for (const session of this.mainSessions.values()) {
      if (session.hostId === hostId) result.push(session);
    }
    return result;
  }

  private isLiveSession(session: WindowSession): boolean {
    return (
      this.windows.get(session.webContentsId) === session ||
      this.mainSessions.get(session.webContentsId) === session
    );
  }

  /** 清空窗口记录前先按原订阅号通知主机；断线时由主机解绑兜底，不阻塞本机切换。 */
  private releasePort(session: WindowSession): void {
    const port = session.port;
    session.port = undefined;
    port?.close();
    const client = this.links.get(session.hostId)?.client;
    for (const subscriptionId of session.subscriptions)
      void client?.request('session.detach', { subscriptionId }).catch(() => {});
    session.subscriptions.clear();
  }

  /** 建立窗口专用的双向端口；渲染层只能经它收发，无法直接触碰 IPC 或密钥。 */
  private attachPort(session: WindowSession, sender: WebContents): void {
    const { port1, port2 } = new MessageChannelMain();
    port1.on('message', (event) => {
      void this.dispatch(session, event.data, port1).catch(() => {
        if (session.port === port1) port1.close();
      });
    });
    port1.on('close', () => {
      if (session.port !== port1) return;
      if (this.mainSessions.get(session.webContentsId) === session)
        this.detachMain(session.webContentsId);
      else this.releasePort(session);
    });
    port1.start();
    this.releasePort(session);
    session.port = port1;
    sender.postMessage('kpbl:remote.port', { hostId: session.hostId }, [port2]);
  }

  /** 处理一条来自渲染层的请求：白名单校验 → 连接转发 → 结果回送。 */
  private async dispatch(
    session: WindowSession,
    raw: unknown,
    port: MessagePortMain,
  ): Promise<void> {
    if (session.port !== port || !this.isLiveSession(session)) return;
    if (typeof raw !== 'object' || raw === null) return;
    const request = raw as RemoteWindowRequest;
    if (request.kind === 'reconnect') {
      try {
        this.reconnect(session.hostId);
      } catch (error) {
        this.broadcastPhase(session.hostId, 'failed', errorCode(error));
      }
      return;
    }
    if (request.kind !== 'call') return;
    const { id, method, params } = request;
    if (typeof id !== 'string' || typeof method !== 'string') return;
    if (!(REMOTE_WINDOW_METHODS as readonly string[]).includes(method)) {
      port.postMessage({ kind: 'reply', id, error: 'UNSUPPORTED_METHOD' });
      return;
    }
    const runtime = this.links.get(session.hostId);
    if (!runtime) {
      port.postMessage({ kind: 'reply', id, error: 'SERVICE_INVALIDATED' });
      return;
    }
    try {
      const result = await runtime.client.request(method, params);
      if (this.links.get(session.hostId) !== runtime) throw new Error('SERVICE_INVALIDATED');
      if (session.port !== port) {
        // 视图可能在附着或打开外部会话返回前已离开。仅释放这次返回的订阅，不触碰新端口。
        const id = (result as { subscriptionId?: unknown } | null)?.subscriptionId;
        if (SUBSCRIPTION_OPEN_METHODS.has(method) && typeof id === 'string')
          void runtime.client.request('session.detach', { subscriptionId: id }).catch(() => {});
        return;
      }
      this.trackSubscription(session, method, params, result);
      port.postMessage({ kind: 'reply', id, result });
    } catch (error) {
      if (session.port === port && this.isLiveSession(session))
        port.postMessage({ kind: 'reply', id, error: errorCode(error) });
    }
  }

  /** 附着成功时登记订阅；释放或失效时移除，事件按它过滤。 */
  private trackSubscription(
    session: WindowSession,
    method: string,
    params: unknown,
    result: unknown,
  ): void {
    if (SUBSCRIPTION_OPEN_METHODS.has(method)) {
      const subscriptionId = (result as { subscriptionId?: unknown } | null)?.subscriptionId;
      if (typeof subscriptionId === 'string') {
        session.subscriptions.clear();
        session.subscriptions.add(subscriptionId);
      }
      return;
    }
    if (method === 'session.detach') {
      const subscriptionId = (params as { subscriptionId?: unknown } | null)?.subscriptionId;
      if (typeof subscriptionId === 'string') session.subscriptions.delete(subscriptionId);
    }
  }

  /** 重新建立连接；旧连接失败后保留原因直到新连接接管。 */
  private resetLink(hostId: string): void {
    for (const session of this.sessionsOfHost(hostId)) session.subscriptions.clear();
    const existing = this.links.get(hostId);
    if (!existing) return;
    if (existing.retryTimer) clearTimeout(existing.retryTimer);
    existing.client.close();
    this.links.delete(hostId);
  }

  private ensureLink(host: PairedHost, invitationCode?: Uint8Array): LinkRuntime {
    const existing = this.links.get(host.hostId);
    if (existing) return existing;
    const identity = this.deps.identity();
    // 构造期不启动握手，回调仅接受本次登记仍有效的连接。
    const client = new RemoteHostClient({
      url: host.url,
      ...(host.relayUrl && host.relayRouteId
        ? {
            relayUrl: host.relayUrl,
            relayRouteId: host.relayRouteId,
          }
        : {}),
      hostStaticKey: host.hostStaticKey,
      deviceSecretKey: identity.deviceSecretKey,
      deviceName: this.deps.deviceName,
      ...(invitationCode ? { invitationCode } : {}),
      onRelayRoute: (route) => {
        if (this.links.get(host.hostId) !== runtime) return;
        const current = runtime.candidate ?? this.deps.hosts.get(host.hostId);
        if (
          !current ||
          (current.relayUrl === route?.relayUrl && current.relayRouteId === route?.relayRouteId)
        )
          return;
        const updated = {
          ...current,
          relayUrl: route?.relayUrl,
          relayRouteId: route?.relayRouteId,
        };
        // 握手队列可能在 connected 回调前同步交付首个事件，候选仍须等认证成功才落盘。
        if (runtime.candidate) runtime.candidate = updated;
        else this.deps.hosts.upsert({ ...updated, lastSeenAt: current.lastSeenAt ?? undefined });
      },
      onPhase: (phase, reason) => {
        if (this.links.get(host.hostId) !== runtime) return;
        if (phase === 'connected') {
          if (runtime.retryTimer) {
            clearTimeout(runtime.retryTimer);
            runtime.retryTimer = undefined;
          }
          runtime.retryDelayMs = undefined;
          if (runtime.candidate) {
            this.deps.hosts.upsert({ ...runtime.candidate, lastSeenAt: Date.now() });
            runtime.candidate = undefined;
          } else this.deps.hosts.touch(host.hostId);
        } else {
          for (const session of this.sessionsOfHost(host.hostId)) session.subscriptions.clear();
        }
        // 重配失败恢复已保存地址，避免失败的候选禁用原主机的打开和重连入口。
        if (phase === 'failed' && runtime.candidate && this.deps.hosts.get(host.hostId))
          runtime.candidate = undefined;
        runtime.phase = phase;
        runtime.reason = reason;
        this.broadcastPhase(host.hostId, phase, reason);
        this.deps.notifyMain();
        // 已配对主机在非致命网络故障下后台自动退避重连，保持主机列表在线状态实时。
        if (phase === 'failed' && !runtime.candidate && this.shouldAutoRetry(reason)) {
          this.scheduleAutoRetry(host.hostId, runtime);
        }
      },
      onEvent: (method, subscriptionId, params) =>
        this.broadcastEvent(host.hostId, method, subscriptionId, params),
    });
    const runtime: LinkRuntime = {
      client,
      phase: 'idle',
      ...(invitationCode ? { candidate: host } : {}),
    };
    this.links.set(host.hostId, runtime);
    return runtime;
  }

  /** 连接成功回调可能因持久化失败而拒绝；关闭对应实例并向仍在使用它的窗口报告固定错误。 */
  private connect(runtime: LinkRuntime): void {
    void runtime.client.connect().catch((error) => {
      runtime.client.close();
      for (const [id, current] of this.links) {
        if (current !== runtime) continue;
        if (runtime.candidate && this.deps.hosts.get(id)) runtime.candidate = undefined;
        runtime.phase = 'failed';
        runtime.reason = errorCode(error);
        this.broadcastPhase(id, runtime.phase, runtime.reason);
        this.deps.notifyMain();
        break;
      }
    });
  }

  private shouldAutoRetry(reason: string | undefined): boolean {
    if (this.closedAll) return false;
    // 仅瞬时连接故障可重试。设备被撤销后再次握手会收到 INVITATION_INVALID。
    return [
      'HOST_UNAVAILABLE',
      'TRANSPORT_CLOSED',
      'HEARTBEAT_TIMEOUT',
      'SERVICE_INVALIDATED',
    ].includes(reason ?? '');
  }

  private scheduleAutoRetry(hostId: string, runtime: LinkRuntime): void {
    if (this.closedAll || runtime.retryTimer || !this.deps.hosts.get(hostId)) return;
    const delay = runtime.retryDelayMs ?? AUTO_RETRY_INITIAL_MS;
    const nextDelay = Math.min(delay * 2, AUTO_RETRY_MAX_MS);
    runtime.retryTimer = setTimeout(() => {
      runtime.retryTimer = undefined;
      if (this.closedAll || this.links.get(hostId) !== runtime) return;
      const saved = this.deps.hosts.get(hostId);
      if (!saved) return;
      this.resetLink(hostId);
      const next = this.ensureLink(saved);
      next.retryDelayMs = nextDelay;
      this.connect(next);
    }, delay);
    runtime.retryTimer.unref?.();
  }

  private broadcastPhase(hostId: string, phase: RemoteLinkPhase, reason?: string): void {
    for (const session of this.sessionsOfHost(hostId)) {
      if (!session.port) continue;
      try {
        session.port.postMessage({
          kind: 'phase',
          phase,
          transport: phase === 'connected' ? this.links.get(hostId)?.client.transport : undefined,
          ...(reason === undefined ? {} : { reason }),
        });
      } catch {
        session.port = undefined;
      }
    }
  }

  /**
   * 事件分发。
   * 前置约束：连接级事件广播给该主机的窗口；订阅级事件只发给登记了该订阅的窗口。
   * 失败边界：没有匹配窗口时静默丢弃——事件是增量，窗口会在下一次附着重取快照。
   */
  private broadcastEvent(
    hostId: string,
    method: string,
    subscriptionId: string | null,
    params: unknown,
  ): void {
    for (const session of this.sessionsOfHost(hostId)) {
      if (!session.port) continue;
      if (subscriptionId === null) {
        session.port.postMessage({ kind: 'event', method, subscriptionId, params });
        continue;
      }
      if (!session.subscriptions.has(subscriptionId)) continue;
      if (method === REMOTE_EVENTS.sessionInvalidated) session.subscriptions.delete(subscriptionId);
      session.port.postMessage({ kind: 'event', method, subscriptionId, params });
    }
  }
}

/** 把异常收敛为固定错误码；未知异常不向窗口泄漏主机内部措辞。 */
function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : 'HOST_UNAVAILABLE';
}
