import { createHash } from 'node:crypto';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  LOCAL_ONLY_METHODS,
  LOCAL_WS_PATH,
  REMOTE_WINDOW_ALLOWED_METHODS,
} from '../shared/daemon-protocol.js';
import type { DaemonAuditLogger } from './audit.js';
import type { DaemonTicketStore, IssuedConnectionTicket } from './ticket-store.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_LOCAL_FRAME_BYTES = 4 * 1024 * 1024;
const CLOSE_GRACE_MS = 500;

/** 已认证的本机回环 WS 会话上下文。 */
export interface LocalGatewaySession {
  readonly ticket: IssuedConnectionTicket;
  sendJson(payload: unknown): void;
  bufferedBytes(): number;
  close(reason?: string): void;
}

/** 回环 WS 网关配置。 */
export interface LoopbackGatewayOptions {
  readonly tickets: DaemonTicketStore;
  /** 允许的精确 Origin 白名单（开发源或打包态 `kapibala-app://renderer`）；严禁 `null` 或通配。 */
  readonly allowedOrigins: ReadonlySet<string>;
  /** 鉴权审计回调。 */
  readonly onAuthAudit?: (event: {
    readonly ok: boolean;
    readonly reason: string;
    readonly role?: string;
    readonly windowId?: number;
  }) => void;
  /** 可选全栈结构化审计日志写入器。 */
  readonly audit?: DaemonAuditLogger;
  /** 处理已通过角色隔离校验的 RPC 请求。 */
  readonly onRequest: (
    session: LocalGatewaySession,
    method: string,
    params: unknown,
  ) => Promise<unknown>;
  readonly onClose?: (session: LocalGatewaySession) => void;
}

/**
 * Local Daemon 回环 WS 网关（仅监听 `127.0.0.1` 随机端口 `/local`）。
 *
 * 前置约束：
 * - 回复 101 前严格校验 Host、无查询串的 `/local` 路径、精确 Origin 与 `Authorization: Bearer <ticket>`；
 * - 票据原子消费，不可复用；
 * - 强制执行 `local` / `remote` 角色方法隔离，远程窗口请求任何本机方法一律返回 `FORBIDDEN`。
 */
export class LoopbackGateway {
  private server: Server | null = null;
  private boundPort = 0;
  private readonly connections = new Set<GatewayConnection>();
  private readonly rawSockets = new Set<Socket>();
  private closing: Promise<void> | null = null;

  constructor(private readonly options: LoopbackGatewayOptions) {}

  /** 当前绑定的本机随机端口。 */
  get port(): number {
    return this.boundPort;
  }

  /** 启动仅限 `127.0.0.1` 随机端口的回环监听。 */
  start(): Promise<number> {
    if (this.server) return Promise.resolve(this.boundPort);
    const server = createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain', connection: 'close' });
      res.end('upgrade required');
    });
    this.server = server;

    server.on('connection', (socket) => {
      this.rawSockets.add(socket);
      socket.once('close', () => this.rawSockets.delete(socket));
    });

    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.handleUpgrade(req, socket, head);
    });

    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        const addr = server.address() as AddressInfo | null;
        this.boundPort = addr?.port ?? 0;
        resolve(this.boundPort);
      });
    });
  }

  /** 撤销指定窗口（及可选导航代际）的全部活跃连接与未消费票据。 */
  revokeWindow(windowId: number, maxNavGen?: number): void {
    this.options.tickets.revokeWindow(windowId, maxNavGen);
    for (const conn of [...this.connections]) {
      if (
        conn.ticket.windowId === windowId &&
        (maxNavGen === undefined || conn.ticket.navGen <= maxNavGen)
      ) {
        conn.close('WINDOW_REVOKED');
      }
    }
  }

  /** 优雅停机：先停止接单，关闭全部活跃连接并限时排空底层套接字。 */
  stop(): Promise<void> {
    if (this.closing) return this.closing;
    const server = this.server;
    if (!server) return Promise.resolve();
    this.closing = new Promise<void>((resolve) => {
      for (const conn of [...this.connections]) {
        conn.close('DAEMON_SHUTDOWN');
      }
      const timer = setTimeout(() => {
        for (const s of this.rawSockets) s.destroy();
      }, CLOSE_GRACE_MS);
      timer.unref();
      server.close(() => {
        clearTimeout(timer);
        this.server = null;
        this.boundPort = 0;
        this.closing = null;
        resolve();
      });
      server.closeAllConnections();
    });
    return this.closing;
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // 升级阶段底层套接字已脱离 HTTP 解析器，立即挂载兜底 error 监听，防止对端 RST 触发未捕获异常击穿 Daemon。
    socket.on('error', () => socket.destroy());
    if (this.closing) {
      socket.destroy();
      return;
    }
    const rejectUpgrade = (status: string, reason: string) => {
      this.options.onAuthAudit?.({ ok: false, reason });
      this.options.audit?.recordWsAuth({ ok: false, reason });
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    };

    // 1. 严格校验方法与无查询串的精确路径
    if (req.method !== 'GET' || req.url !== LOCAL_WS_PATH) {
      rejectUpgrade('404 Not Found', 'invalid_path');
      return;
    }

    // 2. 严格校验 Host 为确切回环端点
    const expectedHost = `127.0.0.1:${this.boundPort}`;
    if (req.headers.host !== expectedHost) {
      rejectUpgrade('403 Forbidden', 'invalid_host');
      return;
    }

    // 3. 严格校验 Origin（禁止 null、通配、file:// 或不在白名单的来源）
    const origin = req.headers.origin;
    if (
      typeof origin !== 'string' ||
      origin === 'null' ||
      origin.startsWith('file:') ||
      !this.options.allowedOrigins.has(origin)
    ) {
      rejectUpgrade('403 Forbidden', 'invalid_origin');
      return;
    }

    // 4. 严格校验 Bearer 票据并原子消费
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
      rejectUpgrade('401 Unauthorized', 'missing_bearer');
      return;
    }
    const token = auth.slice('Bearer '.length).trim();
    if (!token) {
      rejectUpgrade('401 Unauthorized', 'empty_bearer');
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      rejectUpgrade('400 Bad Request', 'invalid_ws_upgrade');
      return;
    }

    const ticket = this.options.tickets.consumeConnectionTicket(token, origin);
    if (!ticket) {
      rejectUpgrade('401 Unauthorized', 'invalid_or_reused_ticket');
      return;
    }

    this.options.onAuthAudit?.({
      ok: true,
      reason: 'authorized',
      role: ticket.role,
      windowId: ticket.windowId,
    });
    this.options.audit?.recordWsAuth({
      ok: true,
      reason: 'authorized',
      role: ticket.role,
      windowId: ticket.windowId,
    });

    const accept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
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

    const conn = new GatewayConnection(socket, ticket, this.options, () => {
      this.connections.delete(conn);
      this.options.onClose?.(conn);
    });
    this.connections.add(conn);
    if (head.length > 0) socket.unshift(head);
  }
}

class GatewayConnection implements LocalGatewaySession {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private closed = false;

  constructor(
    private readonly socket: Duplex,
    public readonly ticket: IssuedConnectionTicket,
    private readonly options: LoopbackGatewayOptions,
    private readonly onClosed: () => void,
  ) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
  }

  bufferedBytes(): number {
    return this.socket.writableLength;
  }

  sendJson(payload: unknown): void {
    if (this.closed) return;
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    this.writeFrame(0x1, data);
  }

  close(_reason?: string): void {
    if (this.closed) return;
    try {
      this.writeFrame(0x8, Buffer.alloc(0));
    } catch {
      // 忽略关闭期写错误
    }
    this.socket.destroy();
    this.finish();
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;

      if (!masked) {
        this.close('PROTOCOL_ERROR');
        return;
      }
      // 控制帧（0x8/0x9/0xa）按 RFC 6455 必须不可分片。
      if (opcode >= 0x8 && !fin) {
        this.close('PROTOCOL_ERROR');
        return;
      }
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_LOCAL_FRAME_BYTES)) {
          this.close('PAYLOAD_TOO_LARGE');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_LOCAL_FRAME_BYTES) {
        this.close('PAYLOAD_TOO_LARGE');
        return;
      }
      if (this.buffer.length < offset + 4 + length) return;

      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) {
        payload[i] = this.buffer[offset + 4 + i]! ^ mask[i % 4]!;
      }
      this.buffer = this.buffer.subarray(offset + 4 + length);

      if (opcode === 0x8) {
        this.close('CLIENT_CLOSED');
        return;
      }
      if (opcode === 0x9) {
        this.writeFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1) {
        if (this.fragments.length > 0) {
          this.close('PROTOCOL_ERROR');
          return;
        }
        if (fin) {
          this.handleMessage(payload.toString('utf8'));
        } else {
          this.fragments = [payload];
          this.fragmentBytes = payload.length;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (this.fragments.length === 0) {
          this.close('PROTOCOL_ERROR');
          return;
        }
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_LOCAL_FRAME_BYTES) {
          this.close('PAYLOAD_TOO_LARGE');
          return;
        }
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments, this.fragmentBytes);
          this.fragments = [];
          this.fragmentBytes = 0;
          this.handleMessage(full.toString('utf8'));
        }
        continue;
      }
      this.close('UNSUPPORTED_FRAME');
      return;
    }
  }

  private handleMessage(raw: string): void {
    let parsed: { id?: unknown; method?: unknown; params?: unknown };
    try {
      parsed = JSON.parse(raw) as { id?: unknown; method?: unknown; params?: unknown };
    } catch {
      this.close('INVALID_JSON');
      return;
    }
    if (typeof parsed.id !== 'string' || typeof parsed.method !== 'string') {
      return;
    }
    const id = parsed.id;
    const method = parsed.method;

    // 强制执行角色隔离：remote 角色禁止调用任何本机专属或非白名单代理方法
    if (
      this.ticket.role === 'remote' &&
      (LOCAL_ONLY_METHODS.has(method) || !REMOTE_WINDOW_ALLOWED_METHODS.has(method))
    ) {
      this.sendJson({ kind: 'response', id, ok: false, code: 'FORBIDDEN' });
      return;
    }

    void this.options.onRequest(this, method, parsed.params).then(
      (result) => this.sendJson({ kind: 'response', id, ok: true, result }),
      (error: unknown) =>
        this.sendJson({
          kind: 'response',
          id,
          ok: false,
          code: error instanceof Error ? error.message : 'INTERNAL_ERROR',
        }),
    );
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
  }
}
