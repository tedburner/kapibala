import {
  RELAY_MAX_PENDING_BYTES,
  RELAY_MAX_PENDING_FRAMES,
} from '@kiturone/kapibala-protocol/relay';
import { REMOTE_LIMITS } from '@kiturone/kapibala-protocol/remote';

/** 45 KiB 编码后仍能在 64 KiB 转发帧内放下 JSON 信封。 */
export const MAX_RELAY_CHUNK_BYTES = 45 * 1024;
// 一份最大快照经 JSON 再转义和 Base64 后仍应能入队；另限小帧数量，避免慢端占满内存。
const MAX_QUEUED_BYTES = REMOTE_LIMITS.snapshotBytes * 3;
const MAX_QUEUED_FRAMES = 1024;

/**
 * 每条子连接独占发送窗口，按 Worker 相同的 Base64 长度和帧数计费。
 * 密文记录使用连续序号，额度不足必须按序等待，队列溢出只能断开本条连接。
 */
export class RelaySendWindow {
  private bytes = 0;
  private frames = 0;
  private queuedBytes = 0;
  private readonly queue: string[] = [];
  private draining = false;
  private closed = false;

  constructor(private readonly transmit: (payload: string) => void) {}

  /** 返回 false 表示队列耗尽，调用方必须关闭子连接以免跳过密文。 */
  send(data: Uint8Array): boolean {
    for (let offset = 0; offset < data.length; offset += MAX_RELAY_CHUNK_BYTES) {
      if (this.closed) return false;
      const chunk = data.subarray(offset, offset + MAX_RELAY_CHUNK_BYTES);
      const payload = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
        'base64',
      );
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
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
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
