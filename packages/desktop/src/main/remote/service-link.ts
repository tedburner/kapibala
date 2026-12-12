import { PortChannel } from '../../shared/port-channel.js';
import {
  REMOTE_HOST_CHANNEL,
  type RemoteHostEvent,
  type RemoteHostRequest,
} from '../../shared/remote-contracts.js';
import type { ControlIdentity } from '../../shared/transport.js';
import { type MainFallbackLogInput, digestMainValue } from '../main-logger.js';

/** 主进程一端的远程专用端口；Electron 的 MessagePortMain 满足该形状，测试可用 Node MessagePort 适配。 */
export interface RemotePortLike {
  postMessage(value: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  start(): void;
  close(): void;
}

/**
 * 远程服务链路向宿主发出的状态通知。
 * `attached` 表示新一代服务可承接远程准入；`invalidated` 表示旧代已失效，全部连接必须断开并重新认证。
 */
export type RemoteServiceNotice =
  | { readonly type: 'attached'; readonly generation: ControlIdentity }
  | { readonly type: 'invalidated'; readonly generation: ControlIdentity; readonly reason: string }
  | {
      readonly type: 'event';
      readonly generation: ControlIdentity;
      readonly event: RemoteHostEvent;
    };

/**
 * 主进程到 agent-host 的远程专用链路：一个服务代际对应一条链路。
 * 前置约束：链路由主进程独占，只有它能把已认证连接的身份经 bind 交给 agent-host。
 * 失败边界：本地控制连接重建、服务退出或端口失联都会使链路失效；失效后的调用一律以 HOST_UNAVAILABLE 拒绝，
 *   旧链路迟到的关闭回调不影响新链路。
 * 设计取舍：链路不保存任何远端会话状态，只做准入开关与消息转发，换代时无需逐条清理业务数据。
 */
export class RemoteServiceLink {
  private channel?: PortChannel<RemoteHostRequest, RemoteHostEvent>;
  private current?: ControlIdentity;
  private readonly listeners = new Set<(notice: RemoteServiceNotice) => void>();
  constructor(private readonly record: (entry: MainFallbackLogInput) => void) {}

  /** 当前可承接远程准入的服务代际；未就绪或已失效时为 undefined。 */
  get generation(): ControlIdentity | undefined {
    return this.current;
  }

  /** 订阅链路状态与 agent-host 推送的远程事件；返回取消订阅函数。 */
  subscribe(listener: (notice: RemoteServiceNotice) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 接入一代新的服务链路。
   * 前置约束：端口来自本次 HostSupervisor.attach 交付的远程专用端口，身份与本地控制连接同一代。
   * 失败边界：接入前先让旧链路失效，旧代连接不会跨越到新一代。
   */
  attach(identity: ControlIdentity, port: RemotePortLike): void {
    this.invalidate('SUPERSEDED');
    const channel = new PortChannel(
      identity,
      (frame) => port.postMessage(frame),
      REMOTE_HOST_CHANNEL,
      {
        onEvent: (event) => this.publish({ type: 'event', generation: identity, event }),
        onClose: (reason) => this.handleClosed(channel, identity, reason),
      },
    );
    this.channel = channel;
    this.current = identity;
    port.on('message', (event) => void channel.peer.receive(event.data));
    port.on('close', () => channel.close('REMOTE_PORT_CLOSED'));
    port.start();
    this.record({
      level: 'info',
      event: 'main.remote_service_attached',
      fields: {
        epoch: identity.controlEpoch,
        status: 'attached',
        hostDigest: digestMainValue(identity.hostInstanceId),
      },
    });
    this.publish({ type: 'attached', generation: identity });
  }

  /** 向 agent-host 转交一条远程请求；链路未就绪时立即拒绝，不排队等待。 */
  call(body: RemoteHostRequest): Promise<unknown> {
    if (!this.channel || !this.current) return Promise.reject(new Error('HOST_UNAVAILABLE'));
    return this.channel.request(body);
  }

  /** 停止远程准入并断开链路；幂等。未附着时为空操作。 */
  invalidate(reason: string): void {
    const channel = this.channel;
    if (!channel) return;
    channel.close(reason);
  }

  private handleClosed(
    channel: PortChannel<RemoteHostRequest, RemoteHostEvent>,
    generation: ControlIdentity,
    reason: string,
  ): void {
    // 旧链路的迟到关闭不得清掉新一代。
    if (this.channel !== channel) return;
    this.channel = undefined;
    this.current = undefined;
    // 关闭帧携带对端的原因码；本端主动关闭时就是自己传入的原因。
    const effective = reason;
    this.record({
      level: effective === 'SERVICE_INVALIDATED' || effective === 'SUPERSEDED' ? 'info' : 'warn',
      event: 'main.remote_service_invalidated',
      fields: {
        epoch: generation.controlEpoch,
        status: 'invalidated',
        hostDigest: digestMainValue(generation.hostInstanceId),
        reason: safeReason(effective) ? effective : 'TRANSPORT_CLOSED',
      },
    });
    this.publish({ type: 'invalidated', generation, reason: effective });
  }

  private publish(notice: RemoteServiceNotice): void {
    for (const listener of this.listeners) {
      try {
        listener(notice);
      } catch {
        // 订阅方异常只影响它自己，不得中断其它订阅方或链路自身的状态推进。
      }
    }
  }
}

/** 只放行形如大写常量的关闭原因码。 */
function safeReason(reason: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(reason);
}
