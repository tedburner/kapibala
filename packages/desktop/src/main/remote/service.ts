import { randomUUID } from 'node:crypto';
import {
  type AuthorizationResult,
  RecordParser,
  type SecureChannel,
  deviceFingerprint,
  respondChannel,
  sealAuthorizationResult,
  sha256Hex,
} from '@kiturone/kapibala-protocol/noise';
import { REMOTE_LIMITS, RemotePeer, type RemoteWire } from '@kiturone/kapibala-protocol/remote';
import type { RemoteConnectionBind, RemoteStatus } from '../../shared/remote-contracts.js';
import type { PairedDevice, RemoteGrantStore, SharingSettings } from './grants.js';
import { type RemoteIdentity, loadRemoteIdentity } from './identity.js';
import { createStream } from './inbound-stream.js';
import { buildPairingLink } from './pairing-link.js';
import { type Invitation, PairingCoordinator } from './pairing.js';
import type { RemoteServiceLink, RemoteServiceNotice } from './service-link.js';
import {
  type WebSocketLike,
  type WebSocketServerHandle,
  startWebSocketServer,
} from './websocket.js';

/** 主进程远程访问的依赖；全部由 main/index 在装配时注入。 */
export interface RemoteAccessDeps {
  readonly homeDirectory: string;
  readonly listenHost: string;
  readonly listenPort: number;
  readonly link: RemoteServiceLink;
  readonly grants: RemoteGrantStore;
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

const DEFAULT_PORT = 47831;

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
  private listenerEpoch = 0;
  private starting?: Promise<RemoteStatus>;
  private readonly connections = new Map<string, HostedConnection>();
  private readonly waiters = new Map<
    string,
    {
      resolve: (result: AuthorizationResult) => void;
      timer: ReturnType<typeof setTimeout> | undefined;
    }
  >();
  private readonly inbound = new Set<WebSocketLike>();
  private unsubscribe?: () => void;

  constructor(private readonly deps: RemoteAccessDeps) {}

  /** 订阅宿主链路状态；在服务装配阶段调用一次。 */
  start(): void {
    // 监听仅在本次应用会话有效，重启保留设备及工作区选择，须在本机重新开启。
    this.unsubscribe = this.deps.link.subscribe((notice) => this.onLinkNotice(notice));
    if (this.deps.grants.enabled)
      this.persist(() => this.deps.grants.updateSharing({ enabled: false }));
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
    const invitation = this.pairing.current();
    const waiting = this.pairing.waiting();
    return {
      enabled: !!this.server && this.deps.grants.enabled,
      port: this.server?.port ?? this.deps.listenPort ?? DEFAULT_PORT,
      addresses: this.server
        ? [this.deps.grants.sharing.tailnetUrl || `${this.listenHost}:${this.server.port}`]
        : [],
      fingerprint: this.identity ? deviceFingerprint(this.identity.staticPublicKey) : '',
      sharing: this.deps.grants.sharing,
      devices: this.deps.grants.devices.map((device) => ({
        deviceKey: device.deviceKey,
        deviceName: device.deviceName,
        workspaces: [...device.workspaces],
        canSend: this.deps.grants.sharing.canSend && device.canSend,
        canApprove: this.deps.grants.sharing.canApprove && device.canApprove,
        pairedAt: device.pairedAt,
        lastSeenAt: device.lastSeenAt ?? null,
      })),
      invitation: invitation
        ? {
            code: Buffer.from(invitation.code).toString('base64url'),
            expiresAt: invitation.expiresAt,
            uri: this.invitationUri(invitation),
          }
        : null,
      pairing: waiting
        ? {
            pairingId: waiting.pairingId,
            deviceName: waiting.deviceName,
            fingerprint: formatDigest(waiting.deviceKey),
            expiresAt: waiting.expiresAt,
          }
        : null,
      connections: this.connections.size,
    };
  }

  /** 开启共享并启动监听；已开启时返回当前状态。 */
  async enable(): Promise<RemoteStatus> {
    if (this.starting) return this.starting;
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
      const server = await startWebSocketServer({
        host: this.listenHost,
        port: this.deps.listenPort,
        path: '/kapibala',
        onConnection: (socket) => void this.handleInbound(socket),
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
    await this.stopServer();
    await this.pushGrants();
    this.audit('remote.hosting_disabled', { status: 'disabled' });
    return this.status();
  }

  /** 签发一张单次邀请；返回可扫码的 URI。 */
  issueInvitation(): RemoteStatus {
    const identity = this.ensureIdentity();
    if (!this.server || !this.deps.grants.enabled) throw new Error('REMOTE_DISABLED');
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
    const waiting = this.pairing.settle(pairingId);
    if (!waiting) throw new Error('PAIRING_NOT_FOUND');
    this.persist(() =>
      this.deps.grants.pairDevice({
        deviceKey: waiting.deviceKey,
        deviceName: waiting.deviceName,
        workspaces: this.deps.grants.sharing.workspaces,
      }),
    );
    this.resolveWaiter(pairingId, { status: 'authorized' });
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
    this.resolveWaiter(pairingId, { status: 'rejected', reasonCode: 'PAIRING_DENIED' });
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

  /** 更新共享设置（工作区集合与能力开关）；收窄时同步让旧连接失效。 */
  async updateSharing(patch: Partial<SharingSettings>): Promise<RemoteStatus> {
    if (patch.tailnetUrl !== undefined && (this.server || this.starting))
      throw new Error('REMOTE_DISABLE_FIRST');
    const { enabled, ...settings } = patch;
    this.persist(() => this.deps.grants.updateSharing(settings));
    this.audit('remote.sharing_updated', {
      status: 'updated',
      count: this.deps.grants.sharing.workspaces.length,
    });
    for (const c of this.connections.values()) {
      if (this.deps.grants.device(c.deviceKey)?.generation !== c.grantGeneration)
        c.peer.close('FORBIDDEN');
    }
    if (enabled !== undefined) return enabled ? this.enable() : this.disable();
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
    for (const id of this.waiters.keys())
      this.resolveWaiter(id, { status: 'rejected', reasonCode: 'SERVICE_INVALIDATED' });
  }

  /** 服务换代才清空连接，业务事件严格按宿主指定的接收方投递。 */
  private onLinkNotice(notice: RemoteServiceNotice): void {
    if (notice.type === 'attached') {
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
    this.disconnect();
    const server = this.server;
    this.server = undefined;
    if (server) await server.close();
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

  /** 入站连接：容量判定 → Noise 应答 → 配对/授权 → 绑定 → 请求转发。 */
  private async handleInbound(socket: WebSocketLike): Promise<void> {
    if (!this.deps.grants.enabled || !this.deps.link.generation) {
      socket.close('HOST_UNAVAILABLE');
      return;
    }
    if (this.inbound.size >= REMOTE_LIMITS.inboundConnections) {
      socket.close('TOO_MANY_CONNECTIONS');
      return;
    }
    const identity = this.ensureIdentity();
    this.inbound.add(socket);
    const stream = createStream(socket);
    let pendingId: string | undefined;
    socket.onClose(() => {
      this.inbound.delete(socket);
      if (pendingId && this.pairing.settle(pendingId)) {
        this.resolveWaiter(pendingId, { status: 'rejected', reasonCode: 'TRANSPORT_CLOSED' });
        this.notifyStatus();
      }
    });
    let channel: SecureChannel | undefined;
    try {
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
            this.notifyStatus();
            return { status: 'pairing_pending', pairingId: decision.pairingId };
          },
        }),
        REMOTE_LIMITS.handshakeMs,
      );
      if (stream.closed) return;
      channel = result.channel;
      const deviceKey = sha256Hex(result.device.devicePublicKey);
      if (result.authorization.status === 'pairing_pending') {
        const final = await this.awaitPairing(result.authorization.pairingId);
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
      await this.serveAuthorized(socket, channel, device, result.device.deviceName, stream);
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
  ): Promise<void> {
    const connectionId = randomUUID();
    const bind: RemoteConnectionBind = {
      kind: 'bind',
      connectionId,
      deviceKey: device.deviceKey,
      deviceName: deviceName || device.deviceName,
      transport: this.deps.grants.sharing.tailnetUrl ? 'direct' : 'lan',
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
      { requestTimeoutMs: 30_000 },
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

  /** 等待本机用户对待确认设备的裁决；超时按拒绝结算并释放槽位。 */
  private awaitPairing(pairingId: string): Promise<AuthorizationResult> {
    return new Promise<AuthorizationResult>((resolve) => {
      const timer = setTimeout(
        () => {
          this.waiters.delete(pairingId);
          this.pairing.settle(pairingId);
          this.notifyStatus();
          resolve({ status: 'rejected', reasonCode: 'PAIRING_TIMEOUT' });
        },
        Math.max(0, (this.pairing.waiting()?.expiresAt ?? 0) - Date.now()),
      );
      timer.unref?.();
      this.waiters.set(pairingId, { resolve, timer });
    });
  }

  private resolveWaiter(pairingId: string, result: AuthorizationResult): void {
    const waiter = this.waiters.get(pairingId);
    if (!waiter) return;
    this.waiters.delete(pairingId);
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  /**
   * 邀请 URI：含主机地址、一次性凭据、主机静态公钥与显示名。
   * 设计取舍：公钥必须随邀请分发——NK 握手只认事先持有的主机公钥，
   *   只给指纹会让访问端无法在首次连接时验证对端，只能退回「先连上再说」的不安全路径。
   */
  private invitationUri(invitation: Invitation): string {
    const port = this.server?.port ?? this.deps.listenPort ?? DEFAULT_PORT;
    const identity = this.ensureIdentity();
    return buildPairingLink({
      host: this.listenHost,
      tailnetUrl: this.deps.grants.sharing.tailnetUrl,
      port,
      code: invitation.code,
      hostStaticKey: identity.staticPublicKey,
      fingerprint: deviceFingerprint(identity.staticPublicKey),
      name: this.deps.hostName,
    });
  }

  private get listenHost(): string {
    return this.deps.grants.sharing.tailnetUrl ? '127.0.0.1' : this.deps.listenHost;
  }

  private notifyStatus(): void {
    try {
      this.deps.notify(this.status());
    } catch {
      // 渲染层未就绪时忽略；状态会在下次请求时重新读取。
    }
  }

  private audit(event: string, fields: Record<string, string | number>): void {
    this.deps.audit(event, fields);
  }
}

/** 给握手加一个总的截止时间；超时按失败关闭连接。 */
async function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('HANDSHAKE_TIMEOUT')), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 设备指纹摘要：大写十六进制每 4 位一组，供本机用户与访问端人工比对。 */
function formatDigest(hex: string): string {
  const upper = hex.slice(0, 32).toUpperCase();
  return upper.match(/.{1,4}/g)?.join(' ') ?? upper;
}
