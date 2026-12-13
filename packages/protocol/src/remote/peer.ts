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
    this.assembler = new FrameAssembler(options.maxMessageBytes ?? REMOTE_LIMITS.snapshotBytes);
    // 订阅时可能同步交付握手缓存，首帧失败也要能安全退订。
    const unsubscribe = wire.onRecord((bytes) => this.receive(bytes));
    this.unsubscribe = unsubscribe;
    if (this.closed) unsubscribe();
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
      if (typeof timer === 'object') timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
    try {
      this.send({ kind: 'request', id, method, params });
    } catch {
      this.shutdown('TRANSPORT_CLOSED');
    }
    return await response;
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
      this.send({ kind: 'response', id, ok: true, result });
    } catch (error) {
      const code = normalizeCode(error);
      this.send({ kind: 'response', id, ok: false, code, retryable: code === 'HOST_UNAVAILABLE' });
    }
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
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
