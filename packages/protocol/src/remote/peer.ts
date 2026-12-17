import type { SecureChannel } from '../noise/channel.js';
import { openRecord, sealRecord } from '../noise/records.js';
import { FrameAssembler, REMOTE_MESSAGE, splitFrames } from './envelope.js';
import { REMOTE_ERROR_CODES, REMOTE_LIMITS } from './limits.js';

/**
 * 一条已完成握手的远程连接。
 * 前置约束：`send` 只发整帧密文记录，`onRecord` 只回调按长度前缀切好的**密文**记录；
 *   解密由 peer 用同一份通道密钥完成，传输层不持有任何密钥材料。
 *   传输层（WebSocket、MessagePort、Relay 子连接）负责有序与完整，peer 不再重排。
 */
export interface RemoteWire {
  send(frame: Uint8Array, transfer?: readonly unknown[]): void;
  /** 订阅密文记录；返回取消函数。 */
  onRecord(listener: (ciphertext: Uint8Array) => void): () => void;
  close(reason: string): void;
  /** 可选：读取当前底层待写/在途字节数，供背压水位判断。 */
  bufferedBytes?: () => number;
  /** 可选：在分片加密前查询底层是否可继续接纳预计字节数。 */
  canAccept?: (estimatedBytes: number) => boolean;
  /** 可选：订阅底层发送队列排空或信用额度恢复通知。 */
  onDrain?: (listener: () => void) => () => void;
}

/** 生成一个 UUID v4 形状的标识；Hermes 没有 `crypto.randomUUID` 时由平台适配器注入。 */
export type IdFactory = () => string;

const FALLBACK_ID: IdFactory = () => {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoLike?.randomUUID) return cryptoLike.randomUUID();
  throw new Error('RANDOM_UNAVAILABLE');
};

export interface RemotePeerOptions {
  /** 请求超时；超时既可能是网络也可能是主机忙，客户端按可重试处理。 */
  readonly requestTimeoutMs?: number;
  readonly randomId?: IdFactory;
  readonly maxMessageBytes?: number;
  /** 开启端到端加密心跳：空闲 30s 发 ping，75s 无有效入站帧按 HEARTBEAT_TIMEOUT 关闭。 */
  readonly heartbeat?: boolean;
  /** 仅用于测试覆盖空闲发 ping 间隔（毫秒）；生产缺省取 REMOTE_LIMITS.heartbeatIdleMs。 */
  readonly heartbeatIdleMs?: number;
  /** 仅用于测试覆盖接收超时（毫秒）；生产缺省取 REMOTE_LIMITS.heartbeatTimeoutMs。 */
  readonly heartbeatTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 远程应用层协议驱动：分片、请求响应配对、事件分发与错误收敛。
 *
 * 前置约束：
 * - 本实例只服务一条已认证连接，连接关闭后不再复用；
 * - `request()` 的失败一律以固定错误码表达，调用方不得依赖本端内部异常类型。
 *
 * 失败边界：任何协议错误（帧乱序、消息越界、认证失败）都直接关闭连接，
 *   不尝试跳过坏帧——分片序号与记录序号一旦错位，后续内容无法再被信任。
 */
export class RemotePeer {
  private readonly assembler: FrameAssembler;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly unsubscribe: () => void;
  private closed = false;
  private readonly requestTimeoutMs: number;
  private readonly randomId: IdFactory;
  private readonly heartbeatEnabled: boolean;
  private readonly heartbeatIdleMs: number;
  private readonly heartbeatTimeoutMs: number;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private timeoutTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly channel: SecureChannel,
    private readonly wire: RemoteWire,
    private readonly handlers: {
      onRequest?: (method: string, params: unknown) => Promise<unknown>;
      onEvent?: (
        method: string,
        subscriptionId: string | null,
        seq: number | null,
        params: unknown,
      ) => void;
      onClose?: (reason: string) => void;
    },
    options: RemotePeerOptions = {},
  ) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.randomId = options.randomId ?? FALLBACK_ID;
    this.heartbeatEnabled = options.heartbeat === true;
    this.heartbeatIdleMs = options.heartbeatIdleMs ?? REMOTE_LIMITS.heartbeatIdleMs;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? REMOTE_LIMITS.heartbeatTimeoutMs;
    this.assembler = new FrameAssembler(options.maxMessageBytes ?? REMOTE_LIMITS.snapshotBytes);
    // 订阅时可能同步交付握手缓存，首帧失败也要能安全退订。
    const unsubscribe = wire.onRecord((bytes) => this.receive(bytes));
    this.unsubscribe = unsubscribe;
    if (this.closed) unsubscribe();
    else this.resetHeartbeat();
  }

  get hostStaticKey(): Uint8Array {
    return this.channel.hostStaticKey;
  }

  /** 发送一次请求并等待对应响应；超时按 `HOST_UNAVAILABLE` 拒绝。 */
  async request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error('SERVICE_INVALIDATED');
    const id = this.randomId();
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('HOST_UNAVAILABLE'));
      }, this.requestTimeoutMs);
      unrefTimer(timer);
      this.pending.set(id, { resolve, reject, timer });
    });
    try {
      this.send({ kind: 'request', id, method, params });
    } catch {
      this.shutdown('TRANSPORT_CLOSED');
    }
    return await response;
  }

  /** 查询当前底层待写字节数；未提供背压钩子的传输返回 0。 */
  bufferedBytes(): number {
    return this.wire.bufferedBytes?.() ?? 0;
  }

  /** 在分片、加密和分配 Noise 序号前判断是否允许接纳预计字节数的实时增量。 */
  canAccept(estimatedBytes: number): boolean {
    if (this.closed) return false;
    return this.wire.canAccept ? this.wire.canAccept(estimatedBytes) : true;
  }

  /** 订阅底层发送队列排空通知；返回取消订阅函数。 */
  onDrain(listener: () => void): () => void {
    if (this.closed || !this.wire.onDrain) return () => {};
    return this.wire.onDrain(listener);
  }

  /** 推送一条事件；连接已关闭时静默丢弃，不向调用方抛错。 */
  emit(method: string, subscriptionId: string | null, seq: number | null, params: unknown): void {
    if (this.closed) return;
    try {
      this.send({ kind: 'event', method, subscriptionId, seq, params });
    } catch {
      this.shutdown('TRANSPORT_CLOSED');
    }
  }

  /** 主动关闭；幂等，重复调用不会触发第二次 onClose。 */
  close(reason: string): void {
    this.shutdown(reason);
  }

  private send(message: unknown): void {
    const frameId = this.randomId();
    for (const frame of splitFrames(
      message,
      frameId,
      REMOTE_LIMITS.chunkBytes,
      this.channel.maxRecordPlaintext,
    )) {
      this.wire.send(
        sealRecord(
          this.channel.send,
          new TextEncoder().encode(JSON.stringify(frame)),
          this.channel.maxRecordPlaintext,
        ),
      );
    }
  }

  private receive(bytes: Uint8Array): void {
    if (this.closed) return;
    let plaintext: Uint8Array;
    try {
      plaintext = openRecord(this.channel.receive, bytes);
    } catch {
      this.shutdown('RECORD_AUTH_FAILED');
      return;
    }
    let message: unknown;
    try {
      message = this.assembler.push(JSON.parse(new TextDecoder().decode(plaintext)));
    } catch {
      this.shutdown('PROTOCOL_ERROR');
      return;
    }
    if (message === undefined) return;
    let parsed: ReturnType<typeof REMOTE_MESSAGE.parse>;
    try {
      parsed = REMOTE_MESSAGE.parse(message);
    } catch {
      this.shutdown('PROTOCOL_ERROR');
      return;
    }
    this.resetHeartbeat();
    if (parsed.kind === 'ping') {
      try {
        this.send({ kind: 'pong', at: parsed.at });
      } catch {
        this.shutdown('TRANSPORT_CLOSED');
      }
      return;
    }
    if (parsed.kind === 'pong') return;
    if (parsed.kind === 'response') {
      const waiting = this.pending.get(parsed.id);
      if (!waiting) return;
      this.pending.delete(parsed.id);
      clearTimeout(waiting.timer);
      if (parsed.ok) waiting.resolve(parsed.result);
      else waiting.reject(new Error(parsed.code));
      return;
    }
    if (parsed.kind === 'request') {
      void this.serve(parsed.id, parsed.method, parsed.params).catch(() =>
        this.shutdown('TRANSPORT_CLOSED'),
      );
      return;
    }
    this.handlers.onEvent?.(parsed.method, parsed.subscriptionId, parsed.seq, parsed.params);
  }

  private async serve(id: string, method: string, params: unknown): Promise<void> {
    try {
      if (!this.handlers.onRequest) throw new Error('UNSUPPORTED_METHOD');
      const result = await this.handlers.onRequest(method, params);
      if (this.closed) return;
      this.send({ kind: 'response', id, ok: true, result });
    } catch (error) {
      if (this.closed) return;
      const code = normalizeCode(error);
      this.send({ kind: 'response', id, ok: false, code, retryable: code === 'HOST_UNAVAILABLE' });
    }
  }

  /** 收到任意合法解密消息后重置空闲探测与断线超时；仅前台访问端主动发 ping。 */
  private resetHeartbeat(): void {
    if (!this.heartbeatEnabled || this.closed) return;
    this.clearHeartbeat();
    this.armIdlePing();
    this.timeoutTimer = setTimeout(() => {
      this.shutdown('HEARTBEAT_TIMEOUT');
    }, this.heartbeatTimeoutMs);
    unrefTimer(this.timeoutTimer);
  }

  private armIdlePing(): void {
    if (!this.heartbeatEnabled || this.closed) return;
    this.idleTimer = setTimeout(() => {
      if (this.closed) return;
      try {
        this.send({ kind: 'ping', at: Date.now() });
      } catch {
        this.shutdown('TRANSPORT_CLOSED');
        return;
      }
      this.armIdlePing();
    }, this.heartbeatIdleMs);
    unrefTimer(this.idleTimer);
  }

  private clearHeartbeat(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.timeoutTimer !== undefined) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = undefined;
    }
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.clearHeartbeat();
    this.unsubscribe?.();
    this.assembler.reset();
    for (const [id, waiting] of this.pending) {
      this.pending.delete(id);
      clearTimeout(waiting.timer);
      waiting.reject(new Error('SERVICE_INVALIDATED'));
    }
    this.wire.close(reason);
    this.handlers.onClose?.(reason);
  }
}

/** 把任意异常收敛成固定错误码：白名单外的原因一律 `HOST_UNAVAILABLE`，不外泄主机内部措辞。 */
export function normalizeCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return REMOTE_ERROR_CODES.some((code) => code === message) ? message : 'HOST_UNAVAILABLE';
}

/** 兼容 Node 与 DOM/Hermes 定时器返回值：仅当运行时返回带 unref 的句柄时调用。 */
function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}
