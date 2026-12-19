import { createHash } from 'node:crypto';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { closePayloadError, validControlHeader } from './websocket-control.js';

/** 服务端已建立的 WebSocket 连接；只暴露远程访问需要的收发与关闭。 */
export interface WebSocketLike {
  bufferedBytes?(): number;
  canAccept?(bytes: number): boolean;
  onDrain?(listener: () => void): () => void;
  send(frame: Uint8Array): void;
  onBytes(listener: (bytes: Uint8Array) => void): void;
  onClose(listener: (reason: string) => void): void;
  close(reason?: string): void;
  readonly remoteAddress: string;
}

export interface WebSocketServerOptions {
  /** 绑定的地址；调用方只传字面 IP，不接受主机名。 */
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /** 启动失败由 Promise 返回，监听后的异常交由共享服务关闭入口。 */
  readonly onError?: () => void;
  /** 连接建立后回调；抛错由本模块关闭该连接。 */
  readonly onConnection: (socket: WebSocketLike) => void;
}

export interface WebSocketServerHandle {
  /** 实际绑定的地址，签发邀请时不重新选择网卡。 */
  readonly host: string;
  /** 实际监听端口；`port: 0` 时由系统分配，调用方据此展示地址。 */
  readonly port: number;
  close(): Promise<void>;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** 单帧上限：远程协议最长的完整帧是 64 KiB，这里留一倍余量。 */
const MAX_FRAME = 128 * 1024;
const CLOSE_GRACE_MS = 250;

/**
 * 最小 RFC 6455 服务端：握手、二进制帧收发、ping/pong 与关闭。
 * 前置约束：只接受 `GET` 升级且路径完全匹配；只处理二进制载荷，文本帧按协议错误关闭。
 * 失败边界：掩码缺失、长度越界或保留位非零一律立即断开——帧边界一旦不可信，后续字节无法再解释。
 * 设计取舍：不引入第三方 ws 依赖，因为远程入口只需要单一路径的二进制通道；
 *   依赖越少，桌面安装包的供应链面越小，协议行为也更容易在向量测试里固定。
 */
export function startWebSocketServer(
  options: WebSocketServerOptions,
): Promise<WebSocketServerHandle> {
  const sockets = new Set<WebSocketConnection>();
  const server: Server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain', connection: 'close' });
    res.end('upgrade required');
  });
  // 逻辑关闭可能早于 TCP 断开，未升级连接和升级失败的连接也要纳入关停期限。
  const transports = new Set<Socket>();
  let closing: Promise<void> | undefined;
  server.on('connection', (socket) => {
    transports.add(socket);
    socket.once('close', () => transports.delete(socket));
  });
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (closing) {
      socket.destroy();
      return;
    }
    const url = (request.url ?? '').split('?')[0];
    if (request.method !== 'GET' || url !== options.path) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    const key = request.headers['sec-websocket-key'];
    if (typeof key !== 'string' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    const connection = new WebSocketConnection(socket);
    sockets.add(connection);
    connection.onClose(() => sockets.delete(connection));
    try {
      options.onConnection(connection);
      if (head.length) socket.unshift(head);
    } catch {
      connection.close('CONNECTION_REJECTED');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      server.on('error', () => {
        if (!closing) options.onError?.();
      });
      const address = server.address() as AddressInfo | null;
      resolve({
        host: address?.address ?? options.host,
        port: address?.port ?? options.port,
        close: () => {
          if (closing) return closing;
          closing = new Promise<void>((done) => {
            const timer = setTimeout(() => {
              for (const socket of transports) socket.destroy();
            }, CLOSE_GRACE_MS);
            timer.unref();
            server.close(() => {
              clearTimeout(timer);
              done();
            });
            server.closeAllConnections();
          });
          for (const socket of [...sockets]) socket.close('SERVER_CLOSED');
          return closing;
        },
      });
    });
  });
}

/** 一条服务端连接：把字节流切成二进制消息，并负责关闭帧与控制帧。 */
class WebSocketConnection implements WebSocketLike {
  readonly remoteAddress: string;
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private expectingContinuation = false;
  private closed = false;
  private readonly bytesListeners: ((bytes: Uint8Array) => void)[] = [];
  private readonly closeListeners: ((reason: string) => void)[] = [];

  constructor(private readonly socket: Duplex) {
    this.remoteAddress = `${(socket as Duplex & { remoteAddress?: string }).remoteAddress ?? ''}`;
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.on('close', () => this.finish('TRANSPORT_CLOSED'));
    socket.on('error', () => this.finish('TRANSPORT_CLOSED'));
    socket.on('end', () => this.finish('TRANSPORT_CLOSED'));
  }

  /** 统计尚未交给内核的帧；在 Node 要求排水时停止追加实时增量。 */
  bufferedBytes() {
    return this.socket.writableLength;
  }
  canAccept(bytes: number) {
    return (
      !this.closed && !this.socket.writableNeedDrain && this.bufferedBytes() + bytes <= 512 * 1024
    );
  }
  onDrain(listener: () => void) {
    this.socket.on('drain', listener);
    return () => this.socket.off('drain', listener);
  }
  send(frame: Uint8Array): void {
    if (this.closed) return;
    this.socket.write(encodeFrame(0x2, frame));
  }

  onBytes(listener: (bytes: Uint8Array) => void): void {
    this.bytesListeners.push(listener);
  }

  onClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener);
  }

  close(reason = 'CLOSED'): void {
    if (this.closed) return;
    const body = Buffer.from(reason, 'utf8').subarray(0, 64);
    const payload = Buffer.alloc(2 + body.length);
    const code =
      reason === 'PROTOCOL_ERROR'
        ? 1002
        : reason === 'INVALID_UTF8'
          ? 1007
          : reason === 'FRAME_TOO_LARGE'
            ? 1009
            : 1000;
    payload.writeUInt16BE(code);
    body.copy(payload, 2);
    this.socket.write(encodeFrame(0x8, payload));
    this.finish(reason);
    this.socket.end();
    const timer = setTimeout(() => this.socket.destroy(), CLOSE_GRACE_MS);
    timer.unref();
    this.socket.once('close', () => clearTimeout(timer));
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) {
      try {
        listener(reason);
      } catch {
        /* 单个订阅方异常不影响连接收口。 */
      }
    }
  }

  private receive(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (!this.closed) {
      const frame = this.readFrame();
      if (!frame) return;
      this.handleFrame(frame);
    }
  }

  private readFrame(): { opcode: number; payload: Buffer; final: boolean } | undefined {
    if (this.buffer.length < 2) return undefined;
    const first = this.buffer[0]!;
    const second = this.buffer[1]!;
    if ((first & 0x70) !== 0) {
      this.close('PROTOCOL_ERROR');
      return undefined;
    }
    const final = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    if (!masked) {
      // 客户端帧必须掩码；未掩码的帧可能来自中间设备重放，直接断开。
      this.close('PROTOCOL_ERROR');
      return undefined;
    }
    let length = second & 0x7f;
    if (opcode >= 0x8 && !validControlHeader(opcode, final, length)) {
      this.close('PROTOCOL_ERROR');
      return undefined;
    }
    let offset = 2;
    if (length === 126) {
      if (this.buffer.length < 4) return undefined;
      length = this.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (this.buffer.length < 10) return undefined;
      const high = this.buffer.readUInt32BE(2);
      if (high !== 0) {
        this.close('FRAME_TOO_LARGE');
        return undefined;
      }
      length = this.buffer.readUInt32BE(6);
      offset = 10;
    }
    if (length > MAX_FRAME) {
      this.close('FRAME_TOO_LARGE');
      return undefined;
    }
    if (this.buffer.length < offset + 4 + length) return undefined;
    const mask = this.buffer.subarray(offset, offset + 4);
    const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length));
    for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4];
    this.buffer = this.buffer.subarray(offset + 4 + length);
    return { opcode, payload, final };
  }

  private handleFrame(frame: { opcode: number; payload: Buffer; final: boolean }): void {
    switch (frame.opcode) {
      case 0x0:
      case 0x2:
        if (frame.opcode === 0x0 && !this.expectingContinuation) {
          this.close('PROTOCOL_ERROR');
          return;
        }
        if (frame.opcode === 0x2 && this.expectingContinuation) {
          this.close('PROTOCOL_ERROR');
          return;
        }
        this.fragmentBytes += frame.payload.length;
        if (this.fragmentBytes > MAX_FRAME || this.fragments.length >= 256) {
          this.close('FRAME_TOO_LARGE');
          return;
        }
        this.fragments.push(frame.payload);
        if (!frame.final) {
          this.expectingContinuation = true;
          return;
        }
        this.expectingContinuation = false;
        {
          const message = Buffer.concat(this.fragments);
          this.fragments = [];
          this.fragmentBytes = 0;
          for (const listener of this.bytesListeners) {
            try {
              listener(message);
            } catch {
              this.close('PROTOCOL_ERROR');
              return;
            }
          }
        }
        return;
      case 0x1:
        // 远程协议只发二进制帧；文本帧说明对端不是本协议客户端。
        this.close('PROTOCOL_ERROR');
        return;
      case 0x8:
        this.close(closePayloadError(frame.payload) ?? 'PEER_CLOSED');
        return;
      case 0x9:
        this.socket.write(encodeFrame(0xa, frame.payload));
        return;
      case 0xa:
        return;
      default:
        this.close('PROTOCOL_ERROR');
    }
  }
}

/** 组一帧：服务端不掩码，长度按最小宽度编码。 */
function encodeFrame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const header =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length <= 0xffff
        ? (() => {
            const out = Buffer.alloc(4);
            out[0] = 0x80 | opcode;
            out[1] = 126;
            out.writeUInt16BE(length, 2);
            return out;
          })()
        : (() => {
            const out = Buffer.alloc(10);
            out[0] = 0x80 | opcode;
            out[1] = 127;
            out.writeUInt32BE(0, 2);
            out.writeUInt32BE(length, 6);
            return out;
          })();
  return Buffer.concat([header, Buffer.from(payload)]);
}
