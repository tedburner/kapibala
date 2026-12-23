import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';
import { FeishuBridgeClient, decodeFeishuProtoFrame, encodeFeishuProtoFrame } from './feishu.js';
import { type ChannelBatchExecutor, ChannelSessionRouter } from './session-router.js';
import { SlackSocketBridgeClient } from './slack.js';
import type { ChannelKind } from './types.js';

/** 持久化在 `~/.kapibala/channels.json`（`0600`）中的单通道配置。 */
export interface PersistedFeishuChannelConfig {
  readonly enabled: boolean;
  readonly appId: string;
  readonly appSecret: string;
  readonly botUserId: string;
  readonly ownerUserId: string;
  readonly enabledChatIds: readonly string[];
  readonly workspaceRoot?: string;
}

/** 持久化在 `~/.kapibala/channels.json`（`0600`）中的 Slack Socket Mode 配置。 */
export interface PersistedSlackChannelConfig {
  readonly enabled: boolean;
  readonly botToken: string;
  readonly appToken: string;
  readonly botUserId: string;
  readonly ownerUserId: string;
  readonly enabledChatIds: readonly string[];
  readonly workspaceRoot?: string;
}

/** `channels.json` 磁盘结构。 */
export interface ChannelsConfigFile {
  readonly schemaVersion: 1;
  readonly feishu?: PersistedFeishuChannelConfig;
  readonly slack?: PersistedSlackChannelConfig;
}

/** 面向桌面 UI 的脱敏通道状态快照（严禁返回明文 AppSecret / Token）。 */
export interface ChannelBridgeStatusView {
  readonly feishu: {
    readonly configured: boolean;
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly appId?: string;
    readonly botUserId?: string;
    readonly ownerUserId?: string;
    readonly enabledChatCount: number;
    readonly enabledChatIds: readonly string[];
    readonly workspaceRoot?: string;
    readonly lastError?: string;
  };
  readonly slack: {
    readonly configured: boolean;
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly botUserId?: string;
    readonly ownerUserId?: string;
    readonly enabledChatCount: number;
    readonly enabledChatIds: readonly string[];
    readonly workspaceRoot?: string;
    readonly lastError?: string;
  };
}

export const CHANNELS_CONFIG_FILE = 'channels.json';

/** 返回全局外部 IM 通道配置文件路径（`~/.kapibala/channels.json`）。 */
export function getChannelsConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.kapibala', CHANNELS_CONFIG_FILE);
}

/** 读取全局外部 IM 通道配置；文件缺失或损坏时回退空配置。 */
export function loadChannelsConfig(homeDir = os.homedir()): ChannelsConfigFile {
  const filePath = getChannelsConfigPath(homeDir);
  if (!fs.existsSync(filePath)) return { schemaVersion: 1 };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ChannelsConfigFile>;
    if (parsed.schemaVersion !== 1) return { schemaVersion: 1 };
    return {
      schemaVersion: 1,
      ...(parsed.feishu ? { feishu: parsed.feishu } : {}),
      ...(parsed.slack ? { slack: parsed.slack } : {}),
    };
  } catch {
    return { schemaVersion: 1 };
  }
}

/** 原子保存全局外部 IM 通道配置并强制设置 `0600` 权限。 */
export function saveChannelsConfig(
  config: ChannelsConfigFile,
  homeDir = os.homedir(),
): ChannelsConfigFile {
  const filePath = getChannelsConfigPath(homeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withFileLockSync(filePath, () => {
    writeTextFileAtomic(filePath, `${JSON.stringify(config, null, 2)}\n`);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows NTFS 忽略 POSIX mode
    }
    return config;
  });
}

/**
 * Local Daemon 托管的飞书 / Slack 外部通道管理器。
 *
 * 职责与边界：
 * - 管理 `channels.json`（`0600`）读写与脱敏状态投影（绝不把明文 Secret/Token 发往渲染进程）；
 * - 按启用状态启动/停止对应客户端与 `ChannelSessionRouter`，将入站消息经回调桥接到真实会话；
 * - Slack Socket Mode 在运行环境中可建立出站 WebSocket 并自动 ACK 与指数退避重连。
 */
export class ChannelBridgeManager {
  private feishuClient?: FeishuBridgeClient;
  private feishuSocket?: WebSocket;
  private feishuReconnectTimer?: ReturnType<typeof setTimeout>;
  private feishuPingTimer?: ReturnType<typeof setInterval>;
  private feishuServiceId = 0;
  private slackClient?: SlackSocketBridgeClient;
  private slackSocket?: WebSocket;
  private slackReconnectTimer?: ReturnType<typeof setTimeout>;
  private feishuLastError?: string;
  private slackLastError?: string;
  private stopped = false;

  constructor(
    private readonly options: {
      readonly homeDir?: string;
      readonly logger?: EventLogger;
      readonly fetchImpl?: typeof fetch;
      readonly onBatch: ChannelBatchExecutor;
    },
  ) {}

  /** 读取当前配置并返回脱敏后的状态视图（供桌面设置页渲染）。 */
  getStatus(): ChannelBridgeStatusView {
    const cfg = loadChannelsConfig(this.options.homeDir);
    const feishuChats = cfg.feishu?.enabledChatIds ?? [];
    const slackChats = cfg.slack?.enabledChatIds ?? [];
    return {
      feishu: {
        configured: Boolean(cfg.feishu?.appId && cfg.feishu?.appSecret),
        enabled: cfg.feishu?.enabled === true,
        connected: this.feishuClient?.isConnected === true,
        appId: cfg.feishu?.appId || undefined,
        botUserId: cfg.feishu?.botUserId || undefined,
        ownerUserId: cfg.feishu?.ownerUserId || undefined,
        enabledChatCount: feishuChats.length,
        enabledChatIds: feishuChats,
        workspaceRoot: cfg.feishu?.workspaceRoot || undefined,
        lastError: this.feishuLastError,
      },
      slack: {
        configured: Boolean(cfg.slack?.botToken && cfg.slack?.appToken),
        enabled: cfg.slack?.enabled === true,
        connected: this.slackClient?.isConnected === true,
        botUserId: cfg.slack?.botUserId || undefined,
        ownerUserId: cfg.slack?.ownerUserId || undefined,
        enabledChatCount: slackChats.length,
        enabledChatIds: slackChats,
        workspaceRoot: cfg.slack?.workspaceRoot || undefined,
        lastError: this.slackLastError,
      },
    };
  }

  /** 启动已启用的外部 IM 通道（单通道失败仅记录 `lastError`，绝不阻塞 Daemon 主进程）。 */
  async start(): Promise<void> {
    this.stopped = false;
    const cfg = loadChannelsConfig(this.options.homeDir);

    if (cfg.feishu?.enabled && cfg.feishu.appId && cfg.feishu.appSecret) {
      const router = new ChannelSessionRouter(
        {
          channel: 'feishu',
          botUserId: cfg.feishu.botUserId,
          ownerUserId: cfg.feishu.ownerUserId,
          enabledChatIds: cfg.feishu.enabledChatIds,
        },
        this.options.onBatch,
        this.options.logger,
      );
      this.feishuClient = new FeishuBridgeClient(
        { appId: cfg.feishu.appId, appSecret: cfg.feishu.appSecret },
        router,
        { fetchImpl: this.options.fetchImpl, logger: this.options.logger },
      );
      await this.connectFeishuSocket(0);
    }

    if (cfg.slack?.enabled && cfg.slack.botToken && cfg.slack.appToken) {
      const router = new ChannelSessionRouter(
        {
          channel: 'slack',
          botUserId: cfg.slack.botUserId,
          ownerUserId: cfg.slack.ownerUserId,
          enabledChatIds: cfg.slack.enabledChatIds,
        },
        this.options.onBatch,
        this.options.logger,
      );
      this.slackClient = new SlackSocketBridgeClient(
        { botToken: cfg.slack.botToken, appToken: cfg.slack.appToken },
        router,
        { fetchImpl: this.options.fetchImpl, logger: this.options.logger },
      );
      await this.connectSlackSocket(0);
    }
  }

  private scheduleFeishuReconnect(nextAttempt: number): void {
    if (this.stopped || this.feishuReconnectTimer) return;
    const delay = FeishuBridgeClient.reconnectDelayMs(nextAttempt);
    this.feishuReconnectTimer = setTimeout(() => {
      this.feishuReconnectTimer = undefined;
      void this.connectFeishuSocket(nextAttempt);
    }, delay);
  }

  private async connectFeishuSocket(attempt: number): Promise<void> {
    if (this.stopped || !this.feishuClient) return;
    try {
      await this.feishuClient.getTenantAccessToken();
      const wsUrl = await this.feishuClient.fetchLongConnectionUrl();
      if (typeof globalThis.WebSocket !== 'function') {
        throw new Error('当前运行时不支持 WebSocket 客户端，无法建立飞书长连接');
      }
      try {
        const parsed = new URL(wsUrl);
        this.feishuServiceId = Number(parsed.searchParams.get('service_id') ?? 0) || 0;
      } catch {
        this.feishuServiceId = 0;
      }
      const ws = new globalThis.WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      this.feishuSocket = ws;
      let currentAttempt = attempt;
      ws.addEventListener('open', () => {
        if (this.stopped || this.feishuSocket !== ws) return;
        currentAttempt = 0;
        this.feishuLastError = undefined;
        void this.feishuClient?.markConnected();
        if (this.feishuPingTimer) clearInterval(this.feishuPingTimer);
        this.feishuPingTimer = setInterval(() => {
          if (ws.readyState !== ws.OPEN) return;
          const pingFrame = encodeFeishuProtoFrame({
            seqId: 0n,
            logId: 0n,
            service: this.feishuServiceId,
            method: 0,
            headers: [{ key: 'type', value: 'ping' }],
          });
          ws.send(pingFrame);
        }, 90_000);
      });
      ws.addEventListener('message', (event) => {
        void this.handleFeishuMessageEvent(ws, event.data);
      });
      ws.addEventListener('close', () => {
        if (this.feishuPingTimer) {
          clearInterval(this.feishuPingTimer);
          this.feishuPingTimer = undefined;
        }
        if (this.stopped || this.feishuSocket !== ws) return;
        void this.feishuClient?.markDisconnected('socket_closed');
        this.scheduleFeishuReconnect(currentAttempt + 1);
      });
    } catch (error) {
      this.feishuLastError = error instanceof Error ? error.message : String(error);
      await this.feishuClient.markDisconnected('connect_failed');
      this.scheduleFeishuReconnect(attempt + 1);
    }
  }

  private async handleFeishuMessageEvent(ws: WebSocket, data: unknown): Promise<void> {
    if (!this.feishuClient) return;
    // 兼容飞书官方二进制 Protobuf 帧（pbbp2.Frame）及本地单测 JSON 文本帧。
    if (typeof data === 'string') {
      await this.handleFeishuJsonFrame(data);
      return;
    }
    let bytes: Uint8Array | undefined;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      bytes = new Uint8Array(await data.arrayBuffer());
    }
    if (!bytes || bytes.length === 0) return;
    try {
      const frame = decodeFeishuProtoFrame(bytes);
      if (frame.method === 0) return; // 控制帧（pong）无需回包
      if (frame.method === 1 && frame.payload) {
        const jsonText = Buffer.from(frame.payload).toString('utf8');
        await this.handleFeishuJsonFrame(jsonText);
        if (ws.readyState === ws.OPEN) {
          const ackFrame = encodeFeishuProtoFrame({
            seqId: frame.seqId,
            logId: frame.logId,
            service: frame.service,
            method: 1,
            headers: frame.headers,
            payload: Buffer.from(JSON.stringify({ code: 200 }), 'utf8'),
          });
          ws.send(ackFrame);
        }
      }
    } catch {
      // 忽略异常二进制帧
    }
  }

  private async handleFeishuJsonFrame(raw: string): Promise<void> {
    if (!this.feishuClient || !raw.trim().startsWith('{')) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      await this.feishuClient.ingestEvent(parsed);
    } catch {
      // 忽略心跳或非 JSON 帧
    }
  }

  /** 向指定外部通道会话投递模型回复文本（飞书按 chatId/threadId，Slack 按 channel + thread_ts）。 */
  async replyToRoute(
    channel: ChannelKind,
    chatId: string,
    text: string,
    threadId?: string,
  ): Promise<void> {
    if (channel === 'feishu') {
      if (!this.feishuClient) throw new Error('飞书通道尚未连接，无法发送回复');
      await this.feishuClient.sendTextReply(chatId, text, threadId);
      return;
    }
    if (!this.slackClient) throw new Error('Slack 通道尚未连接，无法发送回复');
    await this.slackClient.postMessage(chatId, text, threadId);
  }

  private scheduleSlackReconnect(nextAttempt: number): void {
    if (this.stopped || this.slackReconnectTimer) return;
    const delay = SlackSocketBridgeClient.reconnectDelayMs(nextAttempt);
    this.slackReconnectTimer = setTimeout(() => {
      this.slackReconnectTimer = undefined;
      void this.connectSlackSocket(nextAttempt);
    }, delay);
  }

  private async connectSlackSocket(attempt: number): Promise<void> {
    if (this.stopped || !this.slackClient) return;
    try {
      const url = await this.slackClient.openSocketUrl();
      if (typeof globalThis.WebSocket !== 'function') {
        throw new Error('当前运行时不支持 WebSocket 客户端，无法建立 Slack Socket Mode 连接');
      }
      const ws = new globalThis.WebSocket(url);
      this.slackSocket = ws;
      let currentAttempt = attempt;
      ws.addEventListener('open', () => {
        if (this.stopped || this.slackSocket !== ws) return;
        currentAttempt = 0;
        this.slackLastError = undefined;
        void this.slackClient?.markConnected();
      });
      ws.addEventListener('message', (event) => {
        void this.handleSlackFrame(ws, String(event.data ?? ''));
      });
      ws.addEventListener('close', () => {
        if (this.stopped || this.slackSocket !== ws) return;
        void this.slackClient?.markDisconnected('socket_closed');
        this.scheduleSlackReconnect(currentAttempt + 1);
      });
    } catch (error) {
      this.slackLastError = error instanceof Error ? error.message : String(error);
      await this.slackClient.markDisconnected('connect_failed');
      this.scheduleSlackReconnect(attempt + 1);
    }
  }

  private async handleSlackFrame(ws: WebSocket, raw: string): Promise<void> {
    if (!this.slackClient) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const { ack } = await this.slackClient.ingestEnvelope(parsed);
      if (ack && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(ack));
      }
    } catch {
      // 忽略非法 JSON 帧
    }
  }

  /** 更新指定通道配置并热重载连接。 */
  async updateChannel(
    kind: ChannelKind,
    patch: Partial<PersistedFeishuChannelConfig> | Partial<PersistedSlackChannelConfig>,
  ): Promise<ChannelBridgeStatusView> {
    const current = loadChannelsConfig(this.options.homeDir);
    if (kind === 'feishu') {
      const prev = current.feishu ?? {
        enabled: false,
        appId: '',
        appSecret: '',
        botUserId: '',
        ownerUserId: '',
        enabledChatIds: [],
      };
      const incoming = patch as Partial<PersistedFeishuChannelConfig>;
      saveChannelsConfig(
        {
          ...current,
          feishu: {
            ...prev,
            ...incoming,
            // 留空密钥时保留既有已保存密钥，避免 UI 表单编辑覆盖清空
            appSecret: incoming.appSecret?.trim() ? incoming.appSecret.trim() : prev.appSecret,
          },
        },
        this.options.homeDir,
      );
    } else {
      const prev = current.slack ?? {
        enabled: false,
        botToken: '',
        appToken: '',
        botUserId: '',
        ownerUserId: '',
        enabledChatIds: [],
      };
      const incoming = patch as Partial<PersistedSlackChannelConfig>;
      saveChannelsConfig(
        {
          ...current,
          slack: {
            ...prev,
            ...incoming,
            botToken: incoming.botToken?.trim() ? incoming.botToken.trim() : prev.botToken,
            appToken: incoming.appToken?.trim() ? incoming.appToken.trim() : prev.appToken,
          },
        },
        this.options.homeDir,
      );
    }
    await this.stop();
    await this.start();
    return this.getStatus();
  }

  /** 停止所有通道长连接并释放定时器。 */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.feishuReconnectTimer) {
      clearTimeout(this.feishuReconnectTimer);
      this.feishuReconnectTimer = undefined;
    }
    if (this.feishuPingTimer) {
      clearInterval(this.feishuPingTimer);
      this.feishuPingTimer = undefined;
    }
    if (this.feishuSocket) {
      try {
        this.feishuSocket.close();
      } catch {
        // 忽略关闭异常
      }
      this.feishuSocket = undefined;
    }
    if (this.slackReconnectTimer) {
      clearTimeout(this.slackReconnectTimer);
      this.slackReconnectTimer = undefined;
    }
    if (this.slackSocket) {
      try {
        this.slackSocket.close();
      } catch {
        // 忽略关闭异常
      }
      this.slackSocket = undefined;
    }
    if (this.feishuClient?.isConnected) {
      await this.feishuClient.markDisconnected('stopped');
    }
    if (this.slackClient?.isConnected) {
      await this.slackClient.markDisconnected('stopped');
    }
    this.feishuClient = undefined;
    this.slackClient = undefined;
  }
}
