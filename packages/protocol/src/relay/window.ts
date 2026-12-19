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
  private queue: string[] = [];
  private queueHead = 0;
  private readonly drainListeners = new Set<() => void>();
  private draining = false;
  private closed = false;

  constructor(private readonly transmit: (payload: string) => void) {}

  private get queuedFrames(): number {
    return this.queue.length - this.queueHead;
  }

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
      this.queuedFrames < MAX_QUEUED_FRAMES
    );
  }

  /** 订阅额度释放或队列排空通知；返回取消订阅函数。 */
  onDrain(listener: () => void): () => void {
    this.drainListeners.add(listener);
    return () => {
      this.drainListeners.delete(listener);
    };
  }

  /**
   * 原子检查整段数据能否完整入队再分片发送；队列耗尽或窗口已关闭时返回 `false`，
   * 杜绝前一片已发到线缆而后一片溢出导致密文序号断裂。
   */
  send(data: Uint8Array): boolean {
    if (this.closed) return false;
    if (data.length === 0) return true;
    const chunkCount = Math.ceil(data.length / MAX_RELAY_CHUNK_BYTES);
    let totalEncodedBytes = 0;
    for (let offset = 0; offset < data.length; offset += MAX_RELAY_CHUNK_BYTES) {
      const len = Math.min(MAX_RELAY_CHUNK_BYTES, data.length - offset);
      totalEncodedBytes += Math.ceil(len / 3) * 4;
    }
    if (
      this.queuedFrames + chunkCount > MAX_QUEUED_FRAMES ||
      this.queuedBytes + totalEncodedBytes > MAX_QUEUED_BYTES
    ) {
      return false;
    }
    for (let offset = 0; offset < data.length; offset += MAX_RELAY_CHUNK_BYTES) {
      if (this.closed) return false;
      const chunk = data.subarray(offset, offset + MAX_RELAY_CHUNK_BYTES);
      const payload = toBase64(chunk);
      this.queue.push(payload);
      this.queuedBytes += payload.length;
    }
    this.drain();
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
    this.queue = [];
    this.queueHead = 0;
    this.queuedBytes = 0;
    this.drainListeners.clear();
  }

  /** 先记账再发送，避免同步回调重入时重复发送队首或漏记确认；使用头指针实现均摊 O(1) 出队。 */
  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queueHead < this.queue.length && this.frames < RELAY_MAX_PENDING_FRAMES) {
        const payload = this.queue[this.queueHead]!;
        if (this.bytes + payload.length > RELAY_MAX_PENDING_BYTES) break;
        this.queueHead++;
        this.queuedBytes -= payload.length;
        this.bytes += payload.length;
        this.frames++;
        this.transmit(payload);
      }
      if (this.queueHead > 0) {
        if (this.queueHead >= this.queue.length) {
          this.queue.length = 0;
          this.queueHead = 0;
        } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queue.length) {
          this.queue = this.queue.slice(this.queueHead);
          this.queueHead = 0;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
