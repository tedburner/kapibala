import { REMOTE_LIMITS } from './limits.js';

/** 握手前读取的单帧队列；握手结束后同一条队列转交给 peer，避免首个事件被丢掉。 */
export class InboundQueue {
  private bytes = 0;

  constructor(private readonly overflow: () => void) {}
  private readonly frames: Uint8Array[] = [];
  private listener?: (frame: Uint8Array) => void;
  private waiter?: {
    resolve: (frame: Uint8Array) => void;
    reject: (error: Error) => void;
  };
  private closed?: string;

  /** 绑定消费者前同时限制帧数与字节，关闭后忽略传输层迟到的消息。 */
  push(frame: Uint8Array): void {
    if (this.closed) return;
    if (
      frame.byteLength > REMOTE_LIMITS.snapshotBytes ||
      this.frames.length >= 256 ||
      this.bytes + frame.byteLength > REMOTE_LIMITS.snapshotBytes
    ) {
      this.close('PAYLOAD_TOO_LARGE');
      this.overflow();
      return;
    }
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
    this.bytes += frame.byteLength;
    this.frames.push(frame);
  }

  /** 仅供串行握手读取，关闭时不再交付暂存帧。 */
  receive(): Promise<Uint8Array> {
    const ready = this.frames.shift();
    if (ready) {
      this.bytes -= ready.byteLength;
      return Promise.resolve(ready);
    }
    if (this.closed) return Promise.reject(new Error(this.closed));
    return new Promise<Uint8Array>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  /** 转为记录订阅：先交付握手期间已经缓冲的帧，再持续转发。 */
  listen(listener: (frame: Uint8Array) => void): () => void {
    if (this.closed) return () => {};
    this.listener = listener;
    this.bytes = 0;
    for (const frame of this.frames.splice(0)) {
      if (this.closed) break;
      listener(frame);
    }
    return () => {
      if (this.listener === listener) this.listener = undefined;
    };
  }

  /** 保留第一次失败的原因，释放缓存和未完成的读取。 */
  close(reason: string): void {
    if (this.closed) return;
    this.frames.length = 0;
    this.bytes = 0;
    this.listener = undefined;
    this.closed = reason;
    const waiting = this.waiter;
    this.waiter = undefined;
    waiting?.reject(new Error(reason));
  }
}
