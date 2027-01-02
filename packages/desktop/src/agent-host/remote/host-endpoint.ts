import type { EventLogger } from '@kiturone/kapibala';
import { PortChannel } from '../../shared/port-channel.js';
import {
  REMOTE_BIND_RESULT,
  REMOTE_HOST_CHANNEL,
  type RemoteBindResult,
  type RemoteCall,
  type RemoteConnectionBind,
  type RemoteGrantsSync,
  type RemoteHostEvent,
  type RemoteHostRequest,
  type RemoteTransport,
} from '../../shared/remote-contracts.js';
import type { ControlIdentity, Lane } from '../../shared/wire-peer.js';

/** 远程专用端口的最小传输面；Electron MessagePort 与测试用的 Node MessagePort 都能适配。 */
export interface RemotePortTransport {
  post(frame: string): void;
  listen(receive: (raw: unknown) => void): void;
  close(): void;
}

/**
 * 一条已完成业务授权的远程连接。
 * 前置约束：只能由主进程经专用端口 bind 产生；`grantGeneration` 在授权收窄或撤销时递增。
 */
export interface RemoteConnection {
  readonly connectionId: string;
  readonly deviceKey: string;
  readonly deviceName: string;
  readonly transport: RemoteTransport;
  readonly grantGeneration: number;
}

/** 判定一条已通过传输层认证的连接能否进入业务面；实现方负责读取持久授权与共享开关。 */
export interface RemoteAuthorizer {
  authorize(bind: RemoteConnectionBind, generation: ControlIdentity): Promise<RemoteBindResult>;
}

/** 远程业务方法的调用上下文：身份全部来自内核登记，远端无法自行声明。 */
export interface RemoteCallContext {
  readonly generation: ControlIdentity;
  readonly connection: RemoteConnection;
  readonly params: unknown;
}

export type RemoteMethodHandler = (context: RemoteCallContext) => unknown | Promise<unknown>;

/**
 * 远程业务方法白名单。
 * 前置约束：只接受在本表登记的方法；方法名一经登记不得覆盖，避免运行中被替换成别的处理逻辑。
 * 设计取舍：白名单与传输分离，主进程、Relay 都只能转发到这里的名字，新增能力必须显式登记。
 */
export class RemoteMethodTable {
  private readonly handlers = new Map<string, RemoteMethodHandler>();
  /** 登记一个远程方法；重名或与保留生命周期方法冲突时抛错。 */
  register(name: string, handler: RemoteMethodHandler): void {
    if (!/^[a-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(name) || name.length > 64)
      throw new Error('INVALID_REQUEST');
    if (this.handlers.has(name) || name.startsWith('remote.'))
      throw new Error('OPERATION_CONFLICT');
    this.handlers.set(name, handler);
  }
  has(name: string): boolean {
    return this.handlers.has(name);
  }
  /** 当前可用的方法名，按字典序输出以便能力协商的结果稳定可比。 */
  names(): readonly string[] {
    return [...this.handlers.keys()].sort();
  }
  get(name: string): RemoteMethodHandler | undefined {
    return this.handlers.get(name);
  }
}

/** 端口关闭时回调入口；入口据此向主进程上报远程通道状态，本地控制连接不受影响。 */
export interface RemoteHostEndpointCallbacks {
  onClosed(reason: string): void;
  /** 授权快照已应用；`active` 是仍被授权且需要重绑定的连接 ID。 */
  onGrants(grants: RemoteGrantsSync, active: readonly string[]): void;
  /** 单条连接被解绑或撤销；业务层据此释放该连接名下的订阅。 */
  onUnbound(connectionId: string): void;
}

/**
 * agent-host 侧的远程专用端点：接收主进程的 bind / unbind / call，并按白名单分发。
 * 前置约束：一个服务代际只 attach 一次；身份即当前服务代际，旧代帧由传输层直接丢弃。
 * 失败边界：通道关闭只清理远程连接登记并通知入口，本地控制连接与已受理的运行不受影响。
 * 设计取舍：授权判定与业务方法都通过接口注入，端点本身不读取授权存储，便于单独验证准入规则。
 */
export class RemoteHostEndpoint {
  private channel?: PortChannel<RemoteHostRequest, RemoteHostEvent>;
  private readonly connections = new Map<string, RemoteConnection>();
  constructor(
    readonly generation: ControlIdentity,
    private readonly methods: RemoteMethodTable,
    private readonly authorizer: RemoteAuthorizer,
    private readonly logger: EventLogger | undefined,
    private readonly callbacks: RemoteHostEndpointCallbacks,
  ) {}

  /** 当前已授权的远程连接数；供容量判定与监督读取。 */
  get connectionCount(): number {
    return this.connections.size;
  }

  /** 接入远程专用端口；重复接入或已关闭后再次接入均拒绝。 */
  attach(transport: RemotePortTransport): void {
    if (this.channel) throw new Error('OPERATION_CONFLICT');
    const channel = new PortChannel(
      this.generation,
      (frame) => transport.post(frame),
      REMOTE_HOST_CHANNEL,
      {
        onRequest: (body) => this.onRequest(body),
        onClose: (reason) => this.handleClosed(reason),
      },
    );
    this.channel = channel;
    transport.listen((raw) => void channel.peer.receive(raw));
  }

  /**
   * 主动结束远程通道并清空连接登记；幂等。
   * 原因码随关闭帧送达主进程，主进程据此区分服务换代与传输故障。
   */
  detach(reason: string): void {
    this.connections.clear();
    this.channel?.close(reason);
  }

  /**
   * 向主进程推送一条远程事件；返回是否成功入队发送。
   * 失败边界：通道已关闭或数据窗口拥塞时返回 false，由业务层按控制通道使受影响订阅失效。
   */
  emit(event: RemoteHostEvent, lane: Lane = 'data'): Promise<boolean> {
    if (!this.channel) return Promise.resolve(false);
    return this.channel.emit(event, lane).then(
      () => true,
      () => false,
    );
  }

  /** 读取一条已授权连接；未 bind 或已解绑返回 undefined。 */
  connection(connectionId: string): RemoteConnection | undefined {
    return this.connections.get(connectionId);
  }

  private handleClosed(reason: string): void {
    this.connections.clear();
    this.callbacks.onClosed(reason);
  }

  private async onRequest(body: RemoteHostRequest): Promise<unknown> {
    switch (body.kind) {
      case 'bind':
        return await this.bind(body);
      case 'unbind':
        this.unbind(body.connectionId, body.reason);
        return {};
      case 'call':
        return await this.call(body);
      case 'grants':
        return this.applyGrants(body);
    }
  }

  /**
   * 应用主进程推送的设备授权快照。
   * 前置约束：快照整份替换；`sharingEnabled` 为假表示共享已关闭。
   * 失败边界：撤销或关闭共享只清空本端连接登记，已受理的运行由调用方按断连语义收口。
   * 设计取舍：端点自己判定「哪些连接已不再被授权」，因为只有它持有连接与设备指纹的对照表，
   *   让业务层再复制一份连接登记会带来两处状态不一致的窗口。
   */
  private applyGrants(grants: RemoteGrantsSync): Record<string, never> {
    const allowed = new Map(grants.devices.map((device) => [device.deviceKey, device]));
    let dropped = 0;
    for (const [connectionId, connection] of [...this.connections]) {
      const grant = allowed.get(connection.deviceKey);
      if (
        !grants.sharingEnabled ||
        !grant ||
        grant.grantGeneration !== connection.grantGeneration
      ) {
        this.connections.delete(connectionId);
        this.callbacks.onUnbound(connectionId);
        dropped++;
      }
    }
    this.callbacks.onGrants(grants, [...this.connections.keys()]);
    if (dropped > 0)
      this.audit('remote.connections_dropped', {
        grantRevision: grants.revision,
        count: dropped,
      });
    return {};
  }

  private async bind(bind: RemoteConnectionBind): Promise<RemoteBindResult> {
    const result = REMOTE_BIND_RESULT.parse(await this.authorizer.authorize(bind, this.generation));
    if (result.status === 'authorized') {
      this.connections.set(bind.connectionId, {
        connectionId: bind.connectionId,
        deviceKey: bind.deviceKey,
        deviceName: bind.deviceName,
        transport: bind.transport,
        grantGeneration: result.grantGeneration,
      });
    }
    const subject = { transport: bind.transport, deviceDigest: bind.deviceKey };
    if (result.status === 'authorized')
      this.audit('remote.connection_authorized', {
        ...subject,
        grantGeneration: result.grantGeneration,
      });
    else if (result.status === 'pairing') this.audit('remote.connection_pairing', subject);
    else this.audit('remote.connection_rejected', { ...subject, reasonCode: result.code }, 'warn');
    return result;
  }

  /**
   * 远程子系统的审计出口。
   * 前置约束：字段只允许脱敏摘要与固定枚举，设备身份用公钥指纹而不是名称或地址。
   * 失败边界：审计写入失败不改变授权结论，由日志子系统自行降级。
   */
  private audit(
    event: string,
    fields: Record<string, string | number>,
    level: 'info' | 'warn' = 'info',
  ): void {
    void this.logger
      ?.recordAudit({ level, domain: 'host.remote', event, sessionId: 'desktop-remote', fields })
      .catch(() => {});
  }

  private unbind(connectionId: string, reason: string): void {
    const removed = this.connections.delete(connectionId);
    if (!removed) return;
    this.callbacks.onUnbound(connectionId);
    this.audit('remote.connection_closed', { reasonCode: reason });
  }

  private async call(call: RemoteCall): Promise<unknown> {
    const connection = this.connections.get(call.connectionId);
    const lifecycle = call.method === 'remote.capabilities';
    const handler = this.methods.get(call.method);
    // 先判连接再判方法：未授权的连接无法借错误码差异探测白名单。
    if (!connection || (!handler && !lifecycle)) {
      const reasonCode = connection ? 'FORBIDDEN' : 'REMOTE_UNAUTHENTICATED';
      this.audit('remote.call_rejected', { remoteMethod: call.method, reasonCode }, 'warn');
      throw new Error(reasonCode);
    }
    // 能力协商是唯一的内建方法：返回当前服务代际与已登记的业务方法，供主进程判定两端兼容。
    if (lifecycle)
      return {
        hostInstanceId: this.generation.hostInstanceId,
        controlEpoch: this.generation.controlEpoch,
        version: 2,
        features: [
          ...(this.methods.has('timeline.subscribe') ? ['timeline'] : []),
          ...(this.methods.has('external.attach') ? ['external_delta'] : []),
          ...(this.methods.has('swarm.status') ? ['swarm_read'] : []),
          ...(this.methods.has('bots.list') && this.methods.has('bots.getSummary')
            ? ['bots_read']
            : []),
          ...(this.methods.has('teams.list') && this.methods.has('teams.getSummary')
            ? ['teams_read']
            : []),
        ],
        methods: this.methods.names(),
      };
    return await handler!({ generation: this.generation, connection, params: call.params });
  }
}
