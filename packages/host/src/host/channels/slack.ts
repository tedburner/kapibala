import type { EventLogger } from '@kiturone/kapibala';
import type { ChannelSessionRouter } from './session-router.js';
import { type ChannelIncomingMessage, MAX_CHANNEL_RECONNECT_DELAY_MS } from './types.js';

/** Slack Socket Mode 桥接配置（零公网 URL）。 */
export interface SlackSocketConfig {
  /** `xoxb-` Bot User OAuth Token。 */
  readonly botToken: string;
  /** `xapp-` App-Level Token（含 `connections:write`）。 */
  readonly appToken: string;
  readonly apiBaseUrl?: string;
}

const ALLOWED_SLACK_MESSAGE_SUBTYPES = new Set(['bot_message', 'file_share']);

/** 将 Slack Socket Mode `events_api` 载荷归一化为 `ChannelIncomingMessage`。 */
export function normalizeSlackEventEnvelope(envelope: Record<string, unknown>): {
  envelopeId?: string;
  message?: ChannelIncomingMessage;
} {
  const envelopeId = typeof envelope.envelope_id === 'string' ? envelope.envelope_id : undefined;
  const payload = (envelope.payload ?? {}) as Record<string, unknown>;
  const event = (payload.event ?? {}) as Record<string, unknown>;
  if (event.type !== 'message' && event.type !== 'app_mention') {
    return { envelopeId };
  }
  if (
    event.type === 'message' &&
    typeof event.subtype === 'string' &&
    !ALLOWED_SLACK_MESSAGE_SUBTYPES.has(event.subtype)
  ) {
    return { envelopeId };
  }
  // 优先使用 Slack 事件时间戳 ts 作为幂等键，使同一消息的 `message` 与 `app_mention` 事件共享去重 ID。
  const messageId =
    typeof event.ts === 'string' && event.ts
      ? event.ts
      : typeof event.client_msg_id === 'string'
        ? event.client_msg_id
        : '';
  const chatId = typeof event.channel === 'string' ? event.channel : '';
  const senderBotId = typeof event.bot_id === 'string' && event.bot_id ? event.bot_id : undefined;
  const senderId = typeof event.user === 'string' && event.user ? event.user : (senderBotId ?? '');
  if (!messageId || !chatId || !senderId) {
    return { envelopeId };
  }
  const threadId =
    typeof event.thread_ts === 'string' && event.thread_ts ? event.thread_ts : undefined;
  const isDirectMessage = event.channel_type === 'im';
  const senderType = senderBotId || event.subtype === 'bot_message' ? 'bot' : 'human';
  const text = typeof event.text === 'string' ? event.text.trim() : '';

  return {
    envelopeId,
    message: {
      channel: 'slack',
      messageId,
      chatId,
      threadId,
      senderId,
      ...(senderBotId ? { senderBotId } : {}),
      senderType,
      isDirectMessage,
      text,
      timestamp: Date.now(),
    },
  };
}

/**
 * Slack Socket Mode 桥接客户端：调用 `apps.connections.open` 建立出站 WebSocket，
 * 回复使用 `chat.postMessage` 按线程投递（截断上限 40,000 字符）。
 */
export class SlackSocketBridgeClient {
  private readonly baseUrl: string;
  private connected = false;

  constructor(
    private readonly config: SlackSocketConfig,
    private readonly router: ChannelSessionRouter,
    private readonly options: {
      readonly fetchImpl?: typeof fetch;
      readonly logger?: EventLogger;
    } = {},
  ) {
    this.baseUrl = (config.apiBaseUrl ?? 'https://slack.com/api').replace(/\/+$/, '');
  }

  get isConnected(): boolean {
    return this.connected;
  }

  static reconnectDelayMs(attempt: number): number {
    return Math.min(MAX_CHANNEL_RECONNECT_DELAY_MS, 1_000 * 2 ** Math.min(attempt, 6));
  }

  /** 向 Slack Web API 发起单个 POST 调用。 */
  private async apiCall(
    token: string,
    method: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const res = await fetchImpl(`${this.baseUrl}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Slack ${method} 失败（HTTP ${res.status}）`);
    const json = (await res.json()) as Record<string, unknown>;
    if (json.ok !== true) {
      throw new Error(`Slack ${method} 拒绝请求：${String(json.error ?? 'unknown')}`);
    }
    return json;
  }

  /** 通过 `apps.connections.open` 获取 Socket Mode WSS 地址（真正 open 后再由调用方标记 connected）。 */
  async openSocketUrl(): Promise<string> {
    const res = await this.apiCall(this.config.appToken, 'apps.connections.open', {});
    const url = typeof res.url === 'string' ? res.url : '';
    if (!url) throw new Error('Slack 未返回 Socket Mode WebSocket 地址');
    return url;
  }

  /** 在 WebSocket 真正建连成功时标记已连接并记录审计事件。 */
  async markConnected(): Promise<void> {
    this.connected = true;
    if (this.options.logger) {
      await this.options.logger.recordAudit({
        level: 'info',
        event: 'channel.connected',
        domain: 'host.channel',
        sessionId: 'channel',
        fields: { channelKind: 'slack', status: 'connected' },
      });
    }
  }

  /** 标记断开并记录审计事件（reason 归一化为稳定事件码）。 */
  async markDisconnected(reason: string): Promise<void> {
    this.connected = false;
    if (this.options.logger) {
      const cleaned = reason
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
      const safeReason = cleaned && /^[a-z]/.test(cleaned) ? cleaned : 'disconnected';
      await this.options.logger.recordAudit({
        level: 'warn',
        event: 'channel.disconnected',
        domain: 'host.channel',
        sessionId: 'channel',
        fields: { channelKind: 'slack', reason: safeReason },
      });
    }
  }

  /** 处理一条 Socket Mode JSON 帧，返回需立即回发的 ACK 载荷与路由结果。 */
  async ingestEnvelope(envelope: Record<string, unknown>) {
    const { envelopeId, message } = normalizeSlackEventEnvelope(envelope);
    const ack = envelopeId ? { envelope_id: envelopeId } : undefined;
    if (!message) {
      return { ack, decision: { accepted: false as const, reason: 'ignored_event' } };
    }
    const decision = await this.router.handleIncoming(message);
    return { ack, decision };
  }

  /** 通过 `chat.postMessage` 向指定频道/线程回复。 */
  async postMessage(channel: string, text: string, threadTs?: string): Promise<void> {
    await this.apiCall(this.config.botToken, 'chat.postMessage', {
      channel,
      text: text.slice(0, 40_000),
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
  }
}
