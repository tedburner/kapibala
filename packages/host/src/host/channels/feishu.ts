import type { EventLogger } from '@kiturone/kapibala';
import type { ChannelSessionRouter } from './session-router.js';
import { type ChannelIncomingMessage, MAX_CHANNEL_RECONNECT_DELAY_MS } from './types.js';

/** 飞书官方长连接 `pbbp2.Frame` 二进制协议帧结构（零外部 Protobuf 依赖）。 */
export interface FeishuProtoFrame {
  readonly seqId: bigint;
  readonly logId: bigint;
  readonly service: number;
  readonly method: number;
  readonly headers: ReadonlyArray<{ readonly key: string; readonly value: string }>;
  readonly payloadEncoding?: string;
  readonly payloadType?: string;
  readonly payload?: Uint8Array;
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, nextOffset: pos };
    shift += 7n;
    if (shift > 70n) throw new Error('Protobuf varint 溢出');
  }
  throw new Error('Protobuf varint 截断');
}

function writeVarint(value: bigint): number[] {
  const out: number[] = [];
  let v = value < 0n ? BigInt.asUintN(64, value) : value;
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return out;
}

function writeBytesField(fieldNum: number, bytes: Uint8Array): number[] {
  const tag = (fieldNum << 3) | 2;
  return [...writeVarint(BigInt(tag)), ...writeVarint(BigInt(bytes.length)), ...bytes];
}

function writeVarintField(fieldNum: number, value: bigint): number[] {
  if (value === 0n) return [];
  const tag = (fieldNum << 3) | 0;
  return [...writeVarint(BigInt(tag)), ...writeVarint(value)];
}

/** 解码飞书长连接二进制 `pbbp2.Frame` 帧。 */
export function decodeFeishuProtoFrame(bytes: Uint8Array): FeishuProtoFrame {
  let seqId = 0n;
  let logId = 0n;
  let service = 0;
  let method = 0;
  const headers: Array<{ key: string; value: string }> = [];
  let payloadEncoding: string | undefined;
  let payloadType: string | undefined;
  let payload: Uint8Array | undefined;

  let pos = 0;
  while (pos < bytes.length) {
    const { value: tag, nextOffset } = readVarint(bytes, pos);
    pos = nextOffset;
    const fieldNum = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (wireType === 0) {
      const { value, nextOffset: next } = readVarint(bytes, pos);
      pos = next;
      if (fieldNum === 1) seqId = value;
      else if (fieldNum === 2) logId = value;
      else if (fieldNum === 3) service = Number(value);
      else if (fieldNum === 4) method = Number(value);
    } else if (wireType === 2) {
      const { value: lenBig, nextOffset: lenEnd } = readVarint(bytes, pos);
      const len = Number(lenBig);
      const slice = bytes.subarray(lenEnd, lenEnd + len);
      pos = lenEnd + len;
      if (fieldNum === 5) {
        let hPos = 0;
        let key = '';
        let value = '';
        while (hPos < slice.length) {
          const hTag = readVarint(slice, hPos);
          hPos = hTag.nextOffset;
          const hField = Number(hTag.value >> 3n);
          const hWire = Number(hTag.value & 7n);
          if (hWire === 2) {
            const hLen = readVarint(slice, hPos);
            const hSlice = slice.subarray(hLen.nextOffset, hLen.nextOffset + Number(hLen.value));
            hPos = hLen.nextOffset + Number(hLen.value);
            const str = Buffer.from(hSlice).toString('utf8');
            if (hField === 1) key = str;
            else if (hField === 2) value = str;
          } else {
            break;
          }
        }
        headers.push({ key, value });
      } else if (fieldNum === 6) {
        payloadEncoding = Buffer.from(slice).toString('utf8');
      } else if (fieldNum === 7) {
        payloadType = Buffer.from(slice).toString('utf8');
      } else if (fieldNum === 8) {
        payload = slice;
      }
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }

  return { seqId, logId, service, method, headers, payloadEncoding, payloadType, payload };
}

/** 编码飞书长连接二进制 `pbbp2.Frame` 帧（用于事件 ACK 与心跳 ping）。 */
export function encodeFeishuProtoFrame(frame: FeishuProtoFrame): Uint8Array {
  const out: number[] = [];
  out.push(...writeVarintField(1, frame.seqId));
  out.push(...writeVarintField(2, frame.logId));
  out.push(...writeVarintField(3, BigInt(frame.service)));
  out.push(...writeVarintField(4, BigInt(frame.method)));
  for (const h of frame.headers) {
    const hBytes = [
      ...writeBytesField(1, Buffer.from(h.key, 'utf8')),
      ...writeBytesField(2, Buffer.from(h.value, 'utf8')),
    ];
    out.push(...writeBytesField(5, new Uint8Array(hBytes)));
  }
  if (frame.payloadEncoding) {
    out.push(...writeBytesField(6, Buffer.from(frame.payloadEncoding, 'utf8')));
  }
  if (frame.payloadType) {
    out.push(...writeBytesField(7, Buffer.from(frame.payloadType, 'utf8')));
  }
  if (frame.payload && frame.payload.length > 0) {
    out.push(...writeBytesField(8, frame.payload));
  }
  return new Uint8Array(out);
}

function normalizeAuditReasonCode(reason: string): string {
  const cleaned = reason
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned && /^[a-z]/.test(cleaned) ? cleaned : 'disconnected';
}

/** 飞书机器人桥接配置（采用官方出站长连接，无需公网域名）。 */
export interface FeishuBridgeConfig {
  readonly appId: string;
  readonly appSecret: string;
  readonly apiBaseUrl?: string;
}

/** 飞书长连接事件归一化工具：将 `im.message.receive_v1` 载荷转为 `ChannelIncomingMessage`。 */
export function normalizeFeishuMessageEvent(
  payload: Record<string, unknown>,
): ChannelIncomingMessage | null {
  const header = (payload.header ?? {}) as Record<string, unknown>;
  const event = (payload.event ?? payload) as Record<string, unknown>;
  const sender = (event.sender ?? {}) as Record<string, unknown>;
  const senderIdObj = (sender.sender_id ?? {}) as Record<string, unknown>;
  const message = (event.message ?? {}) as Record<string, unknown>;

  const messageId = typeof message.message_id === 'string' ? message.message_id : '';
  const chatId = typeof message.chat_id === 'string' ? message.chat_id : '';
  const senderId = typeof senderIdObj.open_id === 'string' ? senderIdObj.open_id : '';
  if (!messageId || !chatId || !senderId) return null;

  let text = '';
  if (typeof message.content === 'string') {
    try {
      const parsed = JSON.parse(message.content) as { text?: unknown };
      text = typeof parsed.text === 'string' ? parsed.text : message.content;
    } catch {
      text = message.content;
    }
  }

  const senderType = sender.sender_type === 'bot' || sender.sender_type === 'app' ? 'bot' : 'human';
  const threadId =
    typeof message.thread_id === 'string' && message.thread_id ? message.thread_id : undefined;
  const rootId =
    typeof message.root_id === 'string' && message.root_id ? message.root_id : undefined;
  const replyToMessageId = rootId ?? (threadId ? messageId : undefined);
  const isDirectMessage = message.chat_type === 'p2p';
  const ts = Number(header.create_time ?? message.create_time ?? Date.now());

  return {
    channel: 'feishu',
    messageId,
    chatId,
    threadId,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    senderId,
    senderType,
    isDirectMessage,
    text: text.trim(),
    timestamp: Number.isFinite(ts) ? ts : Date.now(),
  };
}

/**
 * 飞书机器人出站桥接客户端：负责租户令牌换取、回复投递与生命周期审计。
 */
export class FeishuBridgeClient {
  private readonly baseUrl: string;
  private cachedToken?: { token: string; expiresAt: number };
  private connected = false;

  constructor(
    private readonly config: FeishuBridgeConfig,
    private readonly router: ChannelSessionRouter,
    private readonly options: {
      readonly fetchImpl?: typeof fetch;
      readonly logger?: EventLogger;
    } = {},
  ) {
    this.baseUrl = (config.apiBaseUrl ?? 'https://open.feishu.cn/open-apis').replace(/\/+$/, '');
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** 计算断线重连退避时间（上限 60s）。 */
  static reconnectDelayMs(attempt: number): number {
    return Math.min(MAX_CHANNEL_RECONNECT_DELAY_MS, 1_000 * 2 ** Math.min(attempt, 6));
  }

  /** 标记长连接就绪并写入审计事件。 */
  async markConnected(): Promise<void> {
    this.connected = true;
    if (this.options.logger) {
      await this.options.logger.recordAudit({
        level: 'info',
        event: 'channel.connected',
        domain: 'host.channel',
        sessionId: 'channel',
        fields: { channelKind: 'feishu', status: 'connected' },
      });
    }
  }

  /** 标记长连接断开并写入审计事件（reason 归一化为稳定事件码，防白名单脱敏覆盖）。 */
  async markDisconnected(reason: string): Promise<void> {
    this.connected = false;
    if (this.options.logger) {
      await this.options.logger.recordAudit({
        level: 'warn',
        event: 'channel.disconnected',
        domain: 'host.channel',
        sessionId: 'channel',
        fields: { channelKind: 'feishu', reason: normalizeAuditReasonCode(reason) },
      });
    }
  }

  /** 接收原始飞书事件帧并转发至统一路由器。 */
  async ingestEvent(payload: Record<string, unknown>) {
    const normalized = normalizeFeishuMessageEvent(payload);
    if (!normalized) return { accepted: false as const, reason: 'invalid_payload' };
    return this.router.handleIncoming(normalized);
  }

  /** 获取或复用飞书 `tenant_access_token`（提前 5 分钟刷新）。 */
  async getTenantAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const res = await fetchImpl(`${this.baseUrl}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: this.config.appId,
        app_secret: this.config.appSecret,
      }),
    });
    if (!res.ok) throw new Error(`飞书鉴权失败（HTTP ${res.status}）`);
    const json = (await res.json()) as {
      tenant_access_token?: string;
      expire?: number;
      msg?: string;
    };
    if (!json.tenant_access_token) {
      throw new Error(`飞书鉴权响应缺失 token：${json.msg ?? 'unknown'}`);
    }
    const ttlMs = Math.max(60, (json.expire ?? 7200) - 300) * 1_000;
    this.cachedToken = { token: json.tenant_access_token, expiresAt: Date.now() + ttlMs };
    return json.tenant_access_token;
  }

  /** 拉取飞书官方长连接 WebSocket 接入地址（无需公网域名）。 */
  async fetchLongConnectionUrl(): Promise<string> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const origin = this.baseUrl.replace(/\/open-apis$/i, '');
    const res = await fetchImpl(`${origin}/callback/ws/endpoint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        AppID: this.config.appId,
        AppSecret: this.config.appSecret,
      }),
    });
    if (!res.ok) throw new Error(`拉取飞书长连接端点失败（HTTP ${res.status}）`);
    const json = (await res.json()) as { code?: number; msg?: string; data?: { URL?: string } };
    const url = json.data?.URL ?? '';
    if (!url) {
      throw new Error(`飞书长连接端点缺失 URL：${json.msg ?? String(json.code ?? 'unknown')}`);
    }
    return url;
  }

  /** 向指定飞书会话或话题发送文本回复，并校验业务状态码 `code === 0`；话题回复须传入 `om_...` 消息 ID。 */
  async sendTextReply(chatId: string, text: string, replyToMessageId?: string): Promise<void> {
    const token = await this.getTenantAccessToken();
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const isThreadReply = Boolean(replyToMessageId?.trim());
    const url = isThreadReply
      ? `${this.baseUrl}/im/v1/messages/${encodeURIComponent(replyToMessageId!.trim())}/reply`
      : `${this.baseUrl}/im/v1/messages?receive_id_type=chat_id`;
    const body = isThreadReply
      ? {
          msg_type: 'text',
          content: JSON.stringify({ text: text.slice(0, 30_000) }),
          reply_in_thread: true,
        }
      : {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: text.slice(0, 30_000) }),
        };
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`飞书发送消息失败（HTTP ${res.status}）`);
    }
    try {
      const json = (await res.json()) as { code?: number; msg?: string };
      if (typeof json.code === 'number' && json.code !== 0) {
        throw new Error(`飞书发送消息被拒绝（code=${json.code}: ${json.msg ?? 'unknown'}）`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('飞书发送消息被拒绝')) throw err;
    }
  }
}
