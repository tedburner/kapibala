import {
  type ByteStream,
  RecordParser,
  type SecureChannel,
  initiateChannel,
  readAuthorizationResult,
} from '@kiturone/kapibala-protocol/noise';
import { REMOTE_LIMITS, RemotePeer, type RemoteWire } from '@kiturone/kapibala-protocol/remote';
import { isRemoteUrl } from '@kiturone/kapibala-protocol/remote';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';
import { AndroidLanSocket } from './android-lan';

/** 移动端连接阶段；`pairing` 表示主机正在等其本机用户确认。 */
export type LinkPhase = 'connecting' | 'pairing' | 'connected' | 'failed';

const CONNECT_TIMEOUT_MS = 10_000;
/** 人工确认预算之外的宽限；与桌面访问端保持一致。 */
const PAIRING_SLACK_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface HostLinkOptions {
  readonly url: string;
  readonly hostStaticKey: Uint8Array;
  readonly deviceSecretKey: Uint8Array;
  readonly deviceName: string;
  readonly invitationCode?: Uint8Array;
  readonly onPhase: (phase: LinkPhase, reason?: string) => void;
  readonly onEvent: (method: string, subscriptionId: string | null, params: unknown) => void;
}

/** React Native 的 WebSocket 只保证 on* 回调；这里只声明实际用到的成员。 */
interface SocketLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
}

interface SocketConstructor {
  new (url: string): SocketLike;
  readonly OPEN: number;
}

/**
 * 移动端到一台主机的加密连接。
 *
 * 前置约束：
 * - 主机公钥必须来自本地配对记录（首次来自邀请链接），不能取自本次连接；
 * - 只有阶段为 `connected` 时才能发起业务请求。
 *
 * 失败边界：握手失败、记录认证失败与传输关闭都直接关闭整条连接并回报固定原因码；
 *   移动端没有后台重连，断线后由界面显式重试。
 *
 * 设计取舍：Noise 与协议驱动放在 JS 侧而非原生模块——协议是纯 TypeScript，
 *   在 Hermes 上跑同一份实现才能保证与桌面访问端的字节级行为一致。
 */
export class HostLink {
  private socket?: SocketLike;
  private peer?: RemotePeer;
  private readonly inbound = new InboundQueue();
  private phase: LinkPhase = 'connecting';
  private reason: string | undefined;
  private finished = false;
  private connecting?: Promise<void>;

  constructor(private readonly options: HostLinkOptions) {}

  get state(): { phase: LinkPhase; reason?: string } {
    return this.reason === undefined
      ? { phase: this.phase }
      : { phase: this.phase, reason: this.reason };
  }

  /** 建立连接并完成握手；失败后需要新建实例才能重试。 */
  async connect(): Promise<void> {
    if (this.phase === 'connected' || this.finished) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.run().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** 发起一次业务请求；未连接时按 `SERVICE_INVALIDATED` 拒绝。 */
  async request(method: string, params: unknown): Promise<unknown> {
    if (!this.peer || this.phase !== 'connected') throw new Error('SERVICE_INVALIDATED');
    return await this.peer.request(method, params);
  }

  /** 主动关闭；幂等，不改变阶段也不再回调失败原因。 */
  close(): void {
    if (this.finished) return;
    this.finished = true;
    this.inbound.close('CLIENT_CLOSED');
    this.peer?.close('CLIENT_CLOSED');
    try {
      this.socket?.close(1000, 'CLIENT_CLOSED');
    } catch {
      // 连接可能已进入关闭流程；关闭本身幂等。
    }
  }

  private async run(): Promise<void> {
    this.setPhase('connecting');
    let socket: SocketLike;
    try {
      socket = await openSocket(this.options.url, (frame) => this.inbound.push(frame));
    } catch (error) {
      this.fail(codeOf(error, 'HOST_UNAVAILABLE'));
      return;
    }
    if (this.finished) {
      socket.close(1000, 'CLIENT_CLOSED');
      return;
    }
    this.socket = socket;
    socket.onclose = () => this.fail('TRANSPORT_CLOSED');
    socket.onerror = () => this.fail('TRANSPORT_CLOSED');
    const stream: ByteStream = {
      send: (frame) => socket.send(frame),
      receive: () => this.inbound.receive(),
    };
    let channel: SecureChannel;
    try {
      const result = await withTimeout(
        initiateChannel(stream, {
          random: { bytes: (length) => Crypto.getRandomValues(new Uint8Array(length)) },
          hostStaticKey: this.options.hostStaticKey,
          deviceSecretKey: this.options.deviceSecretKey,
          deviceName: this.options.deviceName,
          ...(this.options.invitationCode ? { invitationCode: this.options.invitationCode } : {}),
        }),
        CONNECT_TIMEOUT_MS,
      );
      channel = result.channel;
      if (result.authorization.status === 'pairing_pending') {
        this.setPhase('pairing');
        const final = await withTimeout(
          readAuthorizationResult(channel, stream),
          REMOTE_LIMITS.pairingConfirmMs + PAIRING_SLACK_MS,
        );
        if (final.status !== 'authorized') {
          this.fail(final.status === 'rejected' ? final.reasonCode : 'REMOTE_UNAUTHORIZED');
          return;
        }
      } else if (result.authorization.status === 'rejected') {
        this.fail(result.authorization.reasonCode);
        return;
      }
    } catch (error) {
      this.fail(codeOf(error, 'HANDSHAKE_FAILED'));
      return;
    }
    if (this.finished) return;
    // 入站帧是「长度前缀 + 密文」，必须经 RecordParser 切分；直接当密文会每次都认证失败。
    const parser = new RecordParser(channel.maxRecordPlaintext);
    const wire: RemoteWire = {
      send: (frame) => {
        if (this.finished) throw new Error('SERVICE_INVALIDATED');
        socket.send(frame);
      },
      onRecord: (listener) =>
        this.inbound.listen((frame) => {
          let records: Uint8Array[];
          try {
            records = parser.push(frame);
          } catch {
            this.fail('RECORD_FRAME_INVALID');
            return;
          }
          for (const record of records) listener(record);
        }),
      close: (reason) => this.fail(reason),
    };
    this.peer = new RemotePeer(
      channel,
      wire,
      {
        onEvent: (method, subscriptionId, _seq, params) =>
          this.options.onEvent(method, subscriptionId, params),
        onClose: (reason) => this.fail(reason),
      },
      { requestTimeoutMs: REQUEST_TIMEOUT_MS, randomId: () => Crypto.randomUUID() },
    );
    this.setPhase('connected');
  }

  private setPhase(phase: LinkPhase): void {
    if (this.finished && phase !== 'failed') return;
    this.phase = phase;
    this.reason = undefined;
    this.options.onPhase(phase);
  }

  private fail(reason: string): void {
    if (this.finished) return;
    this.finished = true;
    this.peer?.close(reason);
    this.inbound.close(reason);
    this.phase = 'failed';
    this.reason = reason;
    try {
      this.socket?.close(1000, 'CLIENT_FAILED');
    } catch {
      // 同上：关闭幂等。
    }
    this.options.onPhase('failed', reason);
  }
}

/** 握手前读取的单帧队列；握手结束后同一条队列转交给 peer，首个事件不会被丢掉。 */
class InboundQueue {
  private readonly frames: Uint8Array[] = [];
  private listener?: (frame: Uint8Array) => void;
  private waiter?: {
    resolve: (frame: Uint8Array) => void;
    reject: (error: Error) => void;
  };
  private closed?: string;

  push(frame: Uint8Array): void {
    if (this.listener) {
      this.listener(frame);
      return;
    }
    const waiting = this.waiter;
    if (waiting) {
      this.waiter = undefined;
      waiting.resolve(frame);
      return;
    }
    this.frames.push(frame);
  }

  receive(): Promise<Uint8Array> {
    const ready = this.frames.shift();
    if (ready) return Promise.resolve(ready);
    if (this.closed) return Promise.reject(new Error(this.closed));
    return new Promise<Uint8Array>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  listen(listener: (frame: Uint8Array) => void): () => void {
    this.listener = listener;
    for (const frame of this.frames.splice(0)) listener(frame);
    return () => {
      if (this.listener === listener) this.listener = undefined;
    };
  }

  close(reason: string): void {
    this.closed = reason;
    const waiting = this.waiter;
    this.waiter = undefined;
    waiting?.reject(new Error(reason));
  }
}

/** 打开一条 WebSocket 并把二进制消息交给 `push`；超时按主机不可用处理。 */
async function openSocket(url: string, push: (frame: Uint8Array) => void): Promise<SocketLike> {
  if (!isRemoteUrl(url)) throw new Error('HOST_UNAVAILABLE');
  const Constructor: SocketConstructor | undefined =
    Platform.OS === 'android' && url.startsWith('ws://')
      ? AndroidLanSocket
      : (globalThis as { WebSocket?: SocketConstructor }).WebSocket;
  if (!Constructor) throw new Error('TRANSPORT_UNAVAILABLE');
  const socket: SocketLike = new Constructor(url);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = (event) => {
    const data = event.data;
    if (data instanceof ArrayBuffer) push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data))
      push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  };
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close(1000, 'CONNECT_TIMEOUT');
      } catch {
        // 已关闭的连接不需要再处理。
      }
      reject(new Error('HOST_UNAVAILABLE'));
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    socket.onclose = socket.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('HOST_UNAVAILABLE'));
    };
  });
  if (socket.readyState !== Constructor.OPEN) throw new Error('HOST_UNAVAILABLE');
  return socket;
}

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('HOST_UNAVAILABLE')), ms);
    }),
  ]);
}

/** 把异常收敛为固定错误码；未知异常不向界面泄漏内部措辞。 */
function codeOf(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : fallback;
}
