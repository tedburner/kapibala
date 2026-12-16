import { randomUUID } from 'node:crypto';
import {
  type AuthorizationResult,
  RecordParser,
  type SecureChannel,
  respondChannel,
  sealAuthorizationResult,
  sha256Hex,
} from '@kiturone/kapibala-protocol/noise';
import {
  REMOTE_EVENTS,
  REMOTE_LIMITS,
  RemotePeer,
  type RemoteWire,
} from '@kiturone/kapibala-protocol/remote';
import type {
  RemoteConnectionBind,
  RemoteRelayState,
  RemoteSharingPatch,
  RemoteStatus,
  RemoteTransport,
} from '../../shared/remote-contracts.js';
import { privateIpv4Addresses } from './addresses.js';
import type { PairedDevice, RemoteGrantStore } from './grants.js';
import { withTimeout } from './handshake-timeout.js';
import { type RemoteIdentity, loadRemoteIdentity } from './identity.js';
import { createStream } from './inbound-stream.js';
import { PairingCoordinator } from './pairing.js';
import { RelayHostTunnel, type RelaySocketFactory, type RelayVirtualSocket } from './relay-host.js';
import type { RemoteServiceLink, RemoteServiceNotice } from './service-link.js';
import { projectRemoteStatus, resolveServiceListenHost } from './service-status.js';
import {
  type WebSocketLike,
  type WebSocketServerHandle,
  startWebSocketServer,
} from './websocket.js';

/** 主进程远程访问的依赖；全部由 main/index 在装配时注入。 */
export interface RemoteAccessDeps {
  readonly homeDirectory: string;
  readonly listenPort: number;
  readonly link: RemoteServiceLink;
  readonly grants: RemoteGrantStore;
  readonly relaySocketFactory?: RelaySocketFactory;
  /** 本机在邀请链接里公布的主机名，只用于访问端窗口标题与列表。 */
  readonly hostName: string;
  readonly workspaces: () => Array<{ id: string; name: string }>;
  readonly notify: (status: RemoteStatus) => void;
  /** 审计出口：只接收固定事件名与脱敏字段，具体落点由主进程决定。 */
  readonly audit: (event: string, fields: Record<string, string | number>) => void;
}

/** 一条已授权连接的主进程侧状态。 */
interface HostedConnection {
  readonly connectionId: string;
  readonly deviceKey: string;
  readonly deviceName: string;
  readonly peer: RemotePeer;
  readonly socket: WebSocketLike;
  readonly grantGeneration: number;
}

/**
 * 桌面远程访问服务：设备身份、邀请与配对、局域网监听、连接登记与事件转发。
 * 前置约束：只有共享开启且宿主链路就绪时才监听端口；每条入站连接都必须先完成 Noise 握手与设备授权。
 * 失败边界：监听失败、配对超时、授权撤销都会关闭相关连接，但绝不影响本机窗口与本地会话。
 * 设计取舍：主进程独占网络与授权真源，agent-host 只接收派生快照并执行白名单方法——
 *   这样断网、撤销与换代都只需处理一层状态，不会出现「主进程已断开而业务层仍认为授权有效」的窗口。
 */
export class RemoteAccessService {
  private identity?: RemoteIdentity;
  private pairing = new PairingCoordinator();
  private server?: WebSocketServerHandle;
  private relayTunnel?: RelayHostTunnel;
  private relayState: RemoteRelayState = 'disabled';
  private relayError?: string;
  private listenerEpoch = 0;
  private starting?: Promise<RemoteStatus>;
  private readonly connections = new Map<string, HostedConnection>();
  private readonly inbound = new Set<WebSocketLike>();
  private unsubscribe?: () => void;

  private readonly audit: RemoteAccessDeps['audit'];
  private readonly deps: Omit<RemoteAccessDeps, 'audit'>;

  constructor({ audit, ...deps }: RemoteAccessDeps) {
    this.audit = audit;
    this.deps = deps;
  }

  /** 订阅宿主链路状态；在服务装配阶段调用一次。保留持久化的共享开关状态，待宿主链路附着后自动恢复监听。 */
  start(): void {
    this.unsubscribe = this.deps.link.subscribe((notice) => this.onLinkNotice(notice));
  }

  /** 停止服务并关闭全部连接；退出流程调用，幂等。 */
  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.stopServer();
    for (const connection of [...this.connections.values()])
      connection.peer.close('SERVICE_STOPPED');
    this.connections.clear();
  }

  /** 渲染层读取的状态快照。 */
  status(): RemoteStatus {
    this.identity ??= this.loadIdentityOrUndefined();
    return projectRemoteStatus({
      server: this.server,
      listenPort: this.deps.listenPort,
      hostName: this.deps.hostName,
      identity: this.identity,
      sharing: this.deps.grants.sharing,
      devices: this.deps.grants.devices,
      hasRelayToken: Boolean(this.deps.grants.relayToken()),
      hasActiveRelay: Boolean(this.deps.grants.relayRoute()),
      invitation: this.pairing.current(),
      waiting: this.pairing.waiting(),
      connections: this.connections.size,
      relayState: this.relayState,
      relayError: this.relayError,
    });
  }

  /** 开启共享并启动监听；已开启时返回当前状态。 */
  async enable(): Promise<RemoteStatus> {
    if (this.starting) return this.starting;
    if (this.server && this.deps.grants.enabled) return this.status();
    const task = this.startListener(this.listenerEpoch);
    this.starting = task;
    try {
      return await task;
    } finally {
      if (this.starting === task) this.starting = undefined;
    }
  }

  /** 监听完成前若用户已关闭共享，立即释放迟到的监听器，禁止旧回调重新开启共享。 */
  private async startListener(epoch: number): Promise<RemoteStatus> {
    if (!this.server) this.identity = loadRemoteIdentity(this.deps.homeDirectory);
    const identity = this.ensureIdentity();
    if (!this.deps.link.generation) throw new Error('HOST_UNAVAILABLE');
    if (!this.server) {
      const listenHost = resolveServiceListenHost(
        this.deps.grants.sharing.tailnetUrl,
        Boolean(this.deps.grants.relayRoute()),
      );
      const server = await startWebSocketServer({
        host: listenHost,
        port: this.deps.listenPort,
        path: '/kapibala',
        onConnection: (socket) =>
          void this.acceptInbound(socket, this.deps.grants.sharing.tailnetUrl ? 'direct' : 'lan'),
        onError: () => {
          if (epoch !== this.listenerEpoch) return;
          void this.disable().then(
            () => this.notifyStatus(),
            () => this.notifyStatus(),
          );
        },
      });
      if (this.listenerEpoch !== epoch) {
        await server.close();
        throw new Error('REMOTE_DISABLED');
      }
      this.server = server;
    }
    try {
      if (!this.deps.grants.enabled)
        this.persist(() => this.deps.grants.updateSharing({ enabled: true }));
      if (!(await this.pushGrants())) throw new Error('HOST_UNAVAILABLE');
      if (this.listenerEpoch !== epoch) throw new Error('REMOTE_DISABLED');
      this.startRelayTunnel(epoch);
    } catch (error) {
      if (this.listenerEpoch !== epoch) throw error;
      this.persist(() => this.deps.grants.updateSharing({ enabled: false }));
      await this.stopServer();
      throw error;
    }
    this.audit('remote.hosting_enabled', { status: 'enabled', hostDigest: identity.deviceKey });
    return this.status();
  }

  /** 关闭共享：断开会话内全部远程连接并停止监听。 */
  async disable(): Promise<RemoteStatus> {
    this.persist(() => this.deps.grants.updateSharing({ enabled: false }));
    this.pairing.cancel();
    for (const connection of [...this.connections.values()])
      connection.peer.close('REMOTE_DISABLED');
    this.connections.clear();
    // 先同步撤下监听；授权失效不等待对端完成 TCP 关闭。
    await Promise.all([this.stopServer(), this.pushGrants()]);
    this.audit('remote.hosting_disabled', { status: 'disabled' });
    return this.status();
  }

  /** 签发一张单次邀请；返回可扫码的 URI。 */
  issueInvitation(): RemoteStatus {
    const identity = this.ensureIdentity();
    if (!this.server || !this.deps.grants.enabled) throw new Error('REMOTE_DISABLED');
    const hasRelay = Boolean(this.deps.grants.relayRoute());
    if (
      !this.deps.grants.sharing.tailnetUrl &&
      !hasRelay &&
      !privateIpv4Addresses().includes(this.server.host)
    ) {
      this.pairing.cancel('INVITATION_INVALID');
      this.notifyStatus();
      throw new Error('REMOTE_LAN_UNAVAILABLE');
    }
    const invitation = this.pairing.issue();
    this.audit('remote.invitation_issued', {
      status: 'issued',
      hostDigest: identity.deviceKey,
      expiresInMs: invitation.expiresAt - invitation.createdAt,
    });
    return this.status();
  }

  /** 批准待确认设备；工作区集合取当前共享设置。 */
  approvePairing(pairingId: string): RemoteStatus {
    const waiting = this.pairing.approve(pairingId, (request) => {
      this.persist(() =>
        this.deps.grants.pairDevice({
          deviceKey: request.deviceKey,
          deviceName: request.deviceName,
          workspaces: this.deps.grants.sharing.workspaces,
        }),
      );
    });
    this.audit('remote.device_paired', {
      status: 'paired',
      deviceDigest: waiting.deviceKey,
    });
    void this.pushGrants();
    return this.status();
  }

  /** 拒绝待确认设备；对端收到固定拒绝码。 */
  denyPairing(pairingId: string): RemoteStatus {
    const waiting = this.pairing.settle(pairingId);
    if (!waiting) throw new Error('PAIRING_NOT_FOUND');
    this.audit('remote.pairing_denied', { status: 'denied', deviceDigest: waiting.deviceKey });
    return this.status();
  }

  /** 撤销一台设备；已建立连接立即关闭。 */
  async revoke(deviceKey: string): Promise<RemoteStatus> {
    if (!this.persist(() => this.deps.grants.revoke(deviceKey)))
      throw new Error('DEVICE_NOT_FOUND');
    for (const connection of [...this.connections.values()]) {
      if (connection.deviceKey !== deviceKey) continue;
      connection.peer.close('DEVICE_REVOKED');
      this.connections.delete(connection.connectionId);
    }
    this.audit('remote.device_revoked', { status: 'revoked', deviceDigest: deviceKey });
    await this.pushGrants();
    return this.status();
  }

  /** 更新共享设置（工作区集合、能力开关与端点/中继配置）；收窄时同步让旧连接失效。 */
  async updateSharing(patch: RemoteSharingPatch): Promise<RemoteStatus> {
    const endpointTouched =
      patch.tailnetUrl !== undefined ||
      patch.relayUrl !== undefined ||
      patch.relayToken !== undefined ||
      patch.resetRelayRoute === true;
    if (endpointTouched && (this.server || this.starting)) throw new Error('REMOTE_DISABLE_FIRST');
    const { enabled, ...settings } = patch;
    if (Object.keys(settings).length > 0) {
      this.persist(() => this.deps.grants.updateSharing(settings));
    }
    this.audit('remote.sharing_updated', {
      status: 'updated',
      workspaceScope: this.deps.grants.sharing.allWorkspaces ? 'all_trusted' : 'selected',
      count: this.deps.grants.sharing.workspaces.length,
    });
    for (const c of this.connections.values()) {
      if (this.deps.grants.device(c.deviceKey)?.generation !== c.grantGeneration)
        c.peer.close('FORBIDDEN');
    }
    if (enabled === false) return this.disable();
    if (enabled && !this.server) return this.enable();
    if (!(await this.pushGrants()) && this.server) throw new Error('HOST_UNAVAILABLE');
    return this.status();
  }

  /** 授权同步失败时关闭所有在途及已绑定连接，下次认证必须先成功同步。 */
  async pushGrants(): Promise<boolean> {
    try {
      if (!this.deps.link.generation) throw new Error('HOST_UNAVAILABLE');
      await this.deps.link.call(this.deps.grants.snapshot());
      return true;
    } catch {
      this.disconnect();
      return false;
    }
  }

  /** 授权写失败时同步撤下监听和所有会话，再把关闭快照交给宿主。原错误留给本机用户重试。 */
  private persist<T>(save: () => T): T {
    try {
      return save();
    } catch (error) {
      if (error instanceof Error && error.message === 'REMOTE_STORAGE_UNAVAILABLE') {
        void this.stopServer().catch(() => {});
        void this.pushGrants();
        this.notifyStatus();
        this.audit('remote.hosting_disabled', { status: 'storage_unavailable' });
      }
      throw error;
    }
  }

  private disconnect(): void {
    this.pairing.cancel();
    for (const socket of [...this.inbound]) socket.close('SERVICE_INVALIDATED');
  }

  /** 服务换代才清空连接，业务事件严格按宿主指定的接收方投递；若持久化开关仍为开启则自动恢复共享监听。 */
  private onLinkNotice(notice: RemoteServiceNotice): void {
    if (notice.type === 'attached') {
      if (this.deps.grants.enabled && !this.server && !this.starting) {
        void this.enable()
          .then(() => this.notifyStatus())
          .catch(() => this.notifyStatus());
        return;
      }
      void this.pushGrants();
      return;
    }
    if (notice.type === 'invalidated') {
      this.disconnect();
      return;
    }
    const { connectionId, method, params } = notice.event;
    const meta = params as { subscriptionId?: string; seq?: number } | null;
    for (const c of this.connections.values()) {
      if (connectionId !== null && c.connectionId !== connectionId) continue;
      c.peer.emit(method, meta?.subscriptionId ?? null, meta?.seq ?? null, params);
    }
  }

  private async stopServer(): Promise<void> {
    this.listenerEpoch++;
    this.starting = undefined;
    this.stopRelayTunnel();
    this.disconnect();
    const server = this.server;
    this.server = undefined;
    if (server) await server.close();
  }

  private startRelayTunnel(epoch: number): void {
    this.stopRelayTunnel();
    const { relayUrl, relayRouteId } = this.deps.grants.sharing;
    const token = this.deps.grants.relayToken();
    if (!relayUrl || !relayRouteId || !token) return;
    const tunnel = new RelayHostTunnel({
      relayUrl,
      routeId: relayRouteId,
      token,
      socketFactory: this.deps.relaySocketFactory,
      onConnection: (socket) => void this.acceptInbound(socket, 'relay'),
      onState: (state, error) => {
        if (this.listenerEpoch !== epoch) return;
        this.relayState = state;
        this.relayError = error;
        if (state === 'connected' || state === 'error')
          this.audit('remote.relay_state', {
            status: state,
            transport: 'relay',
            ...(error ? { reasonCode: error } : {}),
          });
        this.notifyStatus();
      },
    });
    this.relayTunnel = tunnel;
    tunnel.start();
  }

  private stopRelayTunnel(): void {
    const tunnel = this.relayTunnel;
    this.relayTunnel = undefined;
    this.relayState = 'disabled';
    this.relayError = undefined;
    tunnel?.close();
  }

  private ensureIdentity(): RemoteIdentity {
    this.identity ??= loadRemoteIdentity(this.deps.homeDirectory);
    return this.identity;
  }

  private loadIdentityOrUndefined(): RemoteIdentity | undefined {
    try {
      return loadRemoteIdentity(this.deps.homeDirectory);
    } catch {
      return undefined;
    }
  }

  private acceptInbound(s: WebSocketLike | RelayVirtualSocket, t: RemoteTransport): void {
    void this.handleInbound(s, t).catch(() => s.close('HANDSHAKE_FAILED'));
  }

  /** 入站连接：容量判定 → Noise 应答 → 配对/授权 → 绑定 → 请求转发。 */
  private async handleInbound(s: WebSocketLike | RelayVirtualSocket, t: RemoteTransport) {
    const socket = s;
    const transport = t;
    if (!this.deps.grants.enabled || !this.deps.link.generation)
      return socket.close('HOST_UNAVAILABLE');
    if (this.inbound.size >= REMOTE_LIMITS.inboundConnections)
      return socket.close('TOO_MANY_CONNECTIONS');
    let pendingId: string | undefined;
    let verdict: Promise<AuthorizationResult> | undefined;
    let channel: SecureChannel | undefined;
    try {
      // 必须在任何可能抛错或挂起的步骤前同步注册字节与关闭监听，避免 Relay 路径首包丢失。
      const stream = createStream(socket);
      this.inbound.add(socket);
      socket.onClose(() => {
        this.inbound.delete(socket);
        if (pendingId && this.pairing.settle(pendingId, 'TRANSPORT_CLOSED')) this.notifyStatus();
      });
      const identity = this.ensureIdentity();
      const result = await withTimeout(
        respondChannel(stream, {
          staticKey: identity.staticKey,
          authorize: (device) => {
            const deviceKey = sha256Hex(device.devicePublicKey);
            const decision = this.pairing.decide({
              deviceKey,
              deviceName: device.deviceName,
              invitationCode: device.invitationCode,
              known: this.deps.grants.device(deviceKey) !== undefined,
            });
            if (decision.kind === 'known_device') {
              const grant = this.deps.grants.device(deviceKey);
              if (!grant) return { status: 'rejected', reasonCode: 'REMOTE_UNAUTHORIZED' };
              this.persist(() => this.deps.grants.touch(deviceKey));
              return { status: 'authorized' };
            }
            if (decision.kind === 'rejected')
              return { status: 'rejected', reasonCode: decision.reasonCode };
            pendingId = decision.pairingId;
            verdict = decision.verdict;
            return { status: 'pairing_pending', pairingId: decision.pairingId };
          },
        }),
        REMOTE_LIMITS.handshakeMs,
        'HANDSHAKE_TIMEOUT',
      );
      if (stream.closed) return;
      channel = result.channel;
      const deviceKey = sha256Hex(result.device.devicePublicKey);
      if (result.authorization.status === 'pairing_pending') {
        if (!verdict) throw new Error('PAIRING_NOT_FOUND');
        if ('setPhase' in socket) socket.setPhase('pairing');
        this.notifyStatus();
        const final = await verdict;
        if (stream.closed) return;
        if (final.status === 'rejected' && final.reasonCode === 'PAIRING_TIMEOUT')
          this.notifyStatus();
        socket.send(sealAuthorizationResult(channel, final));
        if (final.status !== 'authorized') {
          socket.close('PAIRING_DENIED');
          return;
        }
      } else if (result.authorization.status !== 'authorized') {
        socket.close('REMOTE_UNAUTHORIZED');
        return;
      }
      const device = this.deps.grants.device(deviceKey);
      if (!device) {
        socket.close('REMOTE_UNAUTHORIZED');
        return;
      }
      if (!(await this.pushGrants()) || stream.closed) return;
      if ('setPhase' in socket) socket.setPhase('authorized');
      await this.serveAuthorized(
        socket,
        channel,
        device,
        result.device.deviceName,
        stream,
        transport,
      );
    } catch {
      socket.close('HANDSHAKE_FAILED');
    }
  }

  /** 授权完成后建立协议驱动：bind 交给 agent-host，请求与事件双向转发。 */
  private async serveAuthorized(
    socket: WebSocketLike,
    channel: SecureChannel,
    device: PairedDevice,
    deviceName: string,
    stream: ReturnType<typeof createStream>,
    transport: RemoteTransport,
  ): Promise<void> {
    const connectionId = randomUUID();
    const bind: RemoteConnectionBind = {
      kind: 'bind',
      connectionId,
      deviceKey: device.deviceKey,
      deviceName: deviceName || device.deviceName,
      transport,
    };
    const bound = await this.deps.link.call(bind).catch(() => undefined);
    if (!bound || (bound as { status?: string }).status !== 'authorized') {
      socket.close('REMOTE_UNAUTHORIZED');
      return;
    }
    if (
      stream.closed ||
      !this.deps.grants.enabled ||
      this.deps.grants.device(device.deviceKey)?.generation !== device.generation
    ) {
      void this.deps.link
        .call({ kind: 'unbind', connectionId, reason: 'FORBIDDEN' })
        .catch(() => {});
      socket.close('FORBIDDEN');
      return;
    }
    const parser = new RecordParser(channel.maxRecordPlaintext);
    let deliver: ((ciphertext: Uint8Array) => void) | undefined;
    const wire: RemoteWire = {
      send: (frame) => socket.send(frame),
      onRecord: (listener) => {
        deliver = listener;
        return () => {
          deliver = undefined;
        };
      },
      close: (reason) => socket.close(reason),
    };
    const peer = new RemotePeer(
      channel,
      wire,
      {
        onRequest: async (method, params) =>
          await this.deps.link.call({
            kind: 'call',
            requestId: randomUUID(),
            connectionId,
            method,
            params,
          }),
        onClose: (reason) => {
          this.connections.delete(connectionId);
          void this.deps.link.call({ kind: 'unbind', connectionId, reason }).catch(() => {});
          this.notifyStatus();
        },
      },
      { requestTimeoutMs: 30_000, heartbeat: true },
    );
    this.connections.set(connectionId, {
      connectionId,
      deviceKey: device.deviceKey,
      deviceName,
      peer,
      socket,
      grantGeneration: device.generation,
    });
    this.notifyStatus();
    // 只在已绑定的直连加密通道中更新备用地址，不经过业务端口或中继控制帧。
    if (transport !== 'relay')
      peer.emit(REMOTE_EVENTS.relayRoute, null, null, this.deps.grants.relayRoute());
    stream.handoff(
      (bytes) => {
        let records: Uint8Array[];
        try {
          records = parser.push(bytes);
        } catch {
          peer.close('RECORD_FRAME_INVALID');
          return;
        }
        for (const record of records) deliver?.(record);
      },
      (reason) => peer.close(reason),
    );
    this.audit('remote.connection_established', {
      status: 'connected',
      deviceDigest: device.deviceKey,
      transport: bind.transport,
    });
  }

  private notifyStatus(): void {
    try {
      this.deps.notify(this.status());
    } catch {
      // 渲染层未就绪时忽略；状态会在下次请求时重新读取。
    }
  }
}
