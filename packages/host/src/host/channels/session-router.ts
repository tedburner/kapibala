import { createHash } from 'node:crypto';
import type { EventLogger } from '@kiturone/kapibala';
import {
  type ChannelIncomingMessage,
  type ChannelIntakeDecision,
  type ChannelRouterConfig,
  MAX_CONSECUTIVE_BOT_MESSAGES,
} from './types.js';

function digestId(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

interface RouteState {
  generation: number;
  consecutiveBotMessages: number;
  running: boolean;
  abortController?: AbortController;
  pendingBatch: ChannelIncomingMessage[];
  barrier: Promise<void>;
}

/** 入站批次执行回调；由 Daemon 宿主桥接到具体 Kapibala 会话。 */
export type ChannelBatchExecutor = (
  routeKey: string,
  messages: readonly ChannelIncomingMessage[],
  signal: AbortSignal,
) => Promise<void>;

const MAX_DEDUP_IDS = 2_000;
const MAX_ROUTES = 512;

/** 外部 IM 通道消息在进入普通会话路由前的 Bot 绑定拦截钩子。 */
export type ChannelBotInterceptor = (
  msg: ChannelIncomingMessage,
  config: ChannelRouterConfig,
) =>
  | { readonly routed: 'unbound' }
  | { readonly routed: 'rejected'; readonly reason: string }
  | { readonly routed: 'bot'; readonly routeKey: string };

/**
 * 外部 IM 通道统一会话路由器（飞书 / Slack 共用）。
 *
 * 关键不变量：
 * 1. 按 `(channel, chatId, threadId)` 隔离独立会话，私聊仅放行 `ownerUserId`，群聊仅放行 `enabledChatIds`；
 * 2. 按真实 `botUserId` 静默忽略自身消息，且对其他机器人连续消息执行 5 条熔断（真人消息清零）；
 * 3. `messageId` 幂等去重；已绑定 Bot 的会话由 Bot 拦截器接管且不中断在途写任务；未绑定消息新到达运行中会话时递增取消代次并经串行屏障等旧轮停稳后合批续跑。
 */
export class ChannelSessionRouter {
  private readonly seenMessageIds = new Set<string>();
  private readonly routes = new Map<string, RouteState>();

  constructor(
    private readonly config: ChannelRouterConfig,
    private readonly executor: ChannelBatchExecutor,
    private readonly logger?: EventLogger,
    private readonly botInterceptor?: ChannelBotInterceptor,
  ) {}

  /** 计算 `(channel, chatId, threadId)` 唯一会话键。 */
  static buildRouteKey(
    msg: Pick<ChannelIncomingMessage, 'channel' | 'chatId' | 'threadId'>,
  ): string {
    return msg.threadId
      ? `${msg.channel}:${msg.chatId}:${msg.threadId}`
      : `${msg.channel}:${msg.chatId}`;
  }

  private rememberMessageId(id: string): boolean {
    if (this.seenMessageIds.has(id)) return false;
    if (this.seenMessageIds.size >= MAX_DEDUP_IDS) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest !== undefined) this.seenMessageIds.delete(oldest);
    }
    this.seenMessageIds.add(id);
    return true;
  }

  private getOrCreateRoute(routeKey: string): RouteState {
    let state = this.routes.get(routeKey);
    if (!state) {
      if (this.routes.size >= MAX_ROUTES) {
        for (const [key, candidate] of this.routes) {
          if (!candidate.running && candidate.pendingBatch.length === 0) {
            this.routes.delete(key);
            break;
          }
        }
      }
      state = {
        generation: 0,
        consecutiveBotMessages: 0,
        running: false,
        pendingBatch: [],
        barrier: Promise.resolve(),
      };
      this.routes.set(routeKey, state);
    }
    return state;
  }

  private async reject(
    msg: ChannelIncomingMessage,
    reason: string,
    botStreak = 0,
  ): Promise<ChannelIntakeDecision> {
    if (this.logger) {
      await this.logger.recordAudit({
        level: 'info',
        event: 'channel.message_rejected',
        domain: 'host.channel',
        sessionId: 'channel',
        fields: {
          channelKind: this.config.channel,
          chatDigest: digestId(msg.chatId),
          senderDigest: digestId(msg.senderId),
          rejectReason: reason,
          botStreak,
        },
      });
    }
    return { accepted: false, reason };
  }

  /**
   * 受理单条外部 IM 入站消息；通过安全门禁与去重后排入串行屏障并中断进行中的旧轮次。
   */
  async handleIncoming(msg: ChannelIncomingMessage): Promise<ChannelIntakeDecision> {
    const botId = this.config.botUserId.trim();
    if (botId && (msg.senderId === botId || msg.senderBotId === botId)) {
      return this.reject(msg, 'self_message');
    }
    if (this.botInterceptor) {
      const decision = this.botInterceptor(msg, this.config);
      if (decision.routed === 'rejected') {
        return this.reject(msg, decision.reason);
      }
      if (decision.routed === 'bot') {
        return { accepted: true, routeKey: decision.routeKey, generation: 0 };
      }
    }
    // 先执行白名单鉴权再登记去重缓存，防止未授权消息洪泛挤掉合法会话的幂等记录。
    if (msg.isDirectMessage) {
      if (msg.senderId !== this.config.ownerUserId) {
        return this.reject(msg, 'unauthorized_dm_sender');
      }
    } else if (!this.config.enabledChatIds.includes(msg.chatId)) {
      return this.reject(msg, 'chat_not_enabled');
    }
    if (!this.rememberMessageId(`${msg.chatId}:${msg.messageId}`)) {
      return this.reject(msg, 'duplicate_message');
    }

    const routeKey = ChannelSessionRouter.buildRouteKey(msg);
    const state = this.getOrCreateRoute(routeKey);

    if (msg.senderType === 'bot') {
      if (state.consecutiveBotMessages >= MAX_CONSECUTIVE_BOT_MESSAGES) {
        return this.reject(msg, 'bot_streak_limit', state.consecutiveBotMessages);
      }
    }

    // 必须在任何 await 之前同步推进连续机器人计数、代次与入队，消除并发消息下的 TOCTOU 竞态。
    const nextBotStreak = msg.senderType === 'bot' ? state.consecutiveBotMessages + 1 : 0;
    state.consecutiveBotMessages = nextBotStreak;
    state.generation += 1;
    const myGen = state.generation;
    state.pendingBatch.push(msg);

    if (state.running && state.abortController) {
      state.abortController.abort();
    }

    if (this.logger) {
      await this.logger.recordAudit({
        level: 'info',
        event: 'channel.message_accepted',
        domain: 'host.channel',
        sessionId: `${this.config.channel}:${digestId(routeKey)}`,
        fields: {
          channelKind: this.config.channel,
          chatDigest: digestId(msg.chatId),
          ...(msg.threadId ? { threadDigest: digestId(msg.threadId) } : {}),
          senderDigest: digestId(msg.senderId),
          botStreak: nextBotStreak,
        },
      });
    }

    // 串行屏障：等待旧轮次收口后再合批提交最新代次；内部吞吐并兜底异常，绝不令 barrier 毒化死锁。
    state.barrier = state.barrier
      .catch(() => {})
      .then(async () => {
        if (state.generation !== myGen || state.pendingBatch.length === 0) return;
        const batch = state.pendingBatch.splice(0);
        const controller = new AbortController();
        state.abortController = controller;
        state.running = true;
        try {
          await this.executor(routeKey, batch, controller.signal);
        } catch {
          // 取消（AbortError）或单轮模型故障不得阻断后续批次，也不得触发 UnhandledPromiseRejection。
        } finally {
          state.running = false;
          if (state.abortController === controller) {
            state.abortController = undefined;
          }
        }
      });

    return { accepted: true, routeKey, generation: myGen };
  }

  /** 中止全部在途批次并清空待处理队列（用于通道停机或热重载时避免旧轮继续回复）。 */
  abortAll(): void {
    for (const state of this.routes.values()) {
      state.generation += 1;
      state.pendingBatch.length = 0;
      if (state.abortController) {
        state.abortController.abort();
      }
    }
  }

  /** 等待指定路由或全部路由当前屏障任务收口（用于优雅停机与测试确定性断言）。 */
  async waitIdle(routeKey?: string): Promise<void> {
    if (routeKey) {
      await this.routes.get(routeKey)?.barrier;
      return;
    }
    await Promise.all([...this.routes.values()].map((state) => state.barrier));
  }
}
