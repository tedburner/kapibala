import { toBase64 } from '../bytes.js';
import { REMOTE_LIMITS } from '../remote/limits.js';
import { RELAY_MAX_PENDING_BYTES, RELAY_MAX_PENDING_FRAMES } from './index.js';

/** 45 KiB 编码后仍能在 64 KiB 转发帧内放下 JSON 信封。 */
export const MAX_RELAY_CHUNK_BYTES = 45 * 1024;
// 一份最大快照经 JSON 再转义和 Base64 后仍应能入队；另限小帧数量，避免慢端占满内存。
const MAX_QUEUED_BYTES = REMOTE_LIMITS.snapshotBytes * 3;
const MAX_QUEUED_FRAMES = 1024;

/**
 * 每条子连接独占发送窗口，按 Worker 相同的 Base64 长度和帧数计费。
 *
 * 前置约束：纯字节实现，不依赖 `Buffer` 或 Node API，桌面与移动端共用同一份窗口逻辑。
 * 失败边界：密文记录使用连续序号，额度不足必须按序等待；队列溢出返回 `false`，调用方须关闭子连接。
 */
export class RelaySendWindow {
  private bytes = 0;
  private frames = 0;
  private queuedBytes = 0;
  private readonly queue: string[] = [];
  private readonly drainListeners = new Set<() => void>();
  private draining = false;
  private closed = false;

  constructor(private readonly transmit: (payload: string) => void) {}

  /** 当前排队等待发送 + 在途未确认的 Base64 总字节数，供背压高/低水位判断。 */
  get bufferedBytes(): number {
    return this.queuedBytes + this.bytes;
  }

  /** 当前在途未确认的字节数。 */
  get inflightBytes(): number {
    return this.bytes;
  }

  /** 当前在途未确认的帧数。 */
  get inflightFrames(): number {
    return this.frames;
  }

  /** 判断在当前背压窗口下是否允许再接纳一段预计字节数。 */
  canAccept(estimatedBytes: number, highWaterMark = 512 * 1024): boolean {
    if (this.closed) return false;
    const encodedEstimate = Math.ceil((estimatedBytes * 4) / 3);
    return (
      this.bufferedBytes + encodedEstimate <= highWaterMark &&
      this.frames < RELAY_MAX_PENDING_FRAMES &&
      this.queue.length < MAX_QUEUED_FRAMES
    );
  }

  /** 订阅额度释放或队列排空通知；返回取消订阅函数。 */
  onDrain(listener: () => void): () => void {
    this.drainListeners.add(listener);
    return () => {
      this.drainListeners.delete(listener);
    };
  }

  /** 返回 false 表示队列耗尽，调用方必须关闭子连接以免跳过密文。 */
  send(data: Uint8Array): boolean {
    for (let offset = 0; offset < data.length; offset += MAX_RELAY_CHUNK_BYTES) {
      if (this.closed) return false;
      const chunk = data.subarray(offset, offset + MAX_RELAY_CHUNK_BYTES);
      const payload = toBase64(chunk);
      if (
        this.queue.length >= MAX_QUEUED_FRAMES ||
        this.queuedBytes + payload.length > MAX_QUEUED_BYTES
      )
        return false;
      this.queue.push(payload);
      this.queuedBytes += payload.length;
      this.drain();
    }
    return true;
  }

  /** 与 Worker 一样，重复确认只能清零在途计数，不能预支后续额度。 */
  ack(bytes: number, frames: number): void {
    this.bytes = Math.max(0, this.bytes - bytes);
    this.frames = Math.max(0, this.frames - frames);
    this.drain();
    if (!this.closed) {
      for (const listener of [...this.drainListeners]) listener();
    }
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.drainListeners.clear();
  }

  /** 先记账再发送，避免同步回调重入时重复发送队首或漏记确认。 */
  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length && this.frames < RELAY_MAX_PENDING_FRAMES) {
        const payload = this.queue[0]!;
        if (this.bytes + payload.length > RELAY_MAX_PENDING_BYTES) break;
        this.queue.shift();
        this.queuedBytes -= payload.length;
        this.bytes += payload.length;
        this.frames++;
        this.transmit(payload);
      }
    } finally {
      this.draining = false;
    }
  }
}
