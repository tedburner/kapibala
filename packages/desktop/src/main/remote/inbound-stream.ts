import type { WebSocketLike } from './websocket.js';
/** 把 WebSocket 消息流适配成 Noise 需要的字节流；关闭后读取立即失败。 */
export function createStream(socket: WebSocketLike) {
  const queue: Uint8Array[] = [];
  let accept: ((bytes: Uint8Array) => void) | undefined;
  let buffered = 0;
  let waiting: { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void } | undefined;
  let closed: string | undefined;
  socket.onBytes((bytes) => {
    if (closed) return;
    if (accept) return accept(bytes);
    if (waiting) {
      const pending = waiting;
      waiting = undefined;
      pending.resolve(bytes);
      return;
    }
    buffered += bytes.length;
    if (queue.length >= 256 || buffered > 4 * 1024 * 1024) return socket.close('PAYLOAD_TOO_LARGE');
    queue.push(bytes);
  });
  socket.onClose((reason) => {
    closed = reason || 'TRANSPORT_CLOSED';
    queue.length = 0;
    accept = undefined;
    if (!waiting) return;
    const pending = waiting;
    waiting = undefined;
    pending.reject(new Error('TRANSPORT_CLOSED'));
  });
  return {
    get closed() {
      return Boolean(closed);
    },
    /** 握手与绑定完成后一次性交出队列；后续帧直接交给记录层，断连时统一清理。 */
    handoff(listener: (bytes: Uint8Array) => void, close: (reason: string) => void) {
      if (closed) return close(closed);
      socket.onClose(close);
      accept = listener;
      for (const frame of queue.splice(0)) {
        if (closed) return;
        listener(frame);
      }
    },
    send: (frame: Uint8Array) => socket.send(frame),
    receive: () => {
      const ready = queue.shift();
      if (ready) {
        buffered -= ready.length;
        return Promise.resolve(ready);
      }
      if (closed) return Promise.reject(new Error('TRANSPORT_CLOSED'));
      return new Promise<Uint8Array>((resolve, reject) => {
        waiting = { resolve, reject };
      });
    },
  };
}
