/** 支持的外部 IM 机器人通道类型（全部采用出站长连接，无需公网 URL）。 */
export type ChannelKind = 'feishu' | 'slack';

/** 单条已接入话题内连续允许接收其他机器人消息的硬上限，防机器人互聊死循环。 */
export const MAX_CONSECUTIVE_BOT_MESSAGES = 5;

/** 单通道指数退避重连上限（毫秒）。 */
export const MAX_CHANNEL_RECONNECT_DELAY_MS = 60_000;

/** 归一化后的外部 IM 入站消息。 */
export interface ChannelIncomingMessage {
  readonly channel: ChannelKind;
  readonly messageId: string;
  readonly chatId: string;
  readonly threadId?: string;
  /** 可选回复目标消息 ID（飞书 `/im/v1/messages/{message_id}/reply` 要求 `om_...` 消息 ID 而非 `omt_...` 话题 ID）。 */
  readonly replyToMessageId?: string;
  readonly senderId: string;
  /** 可选的机器人应用 ID（如 Slack `bot_id`），用于与 `botUserId` 交叉校验排除自身消息。 */
  readonly senderBotId?: string;
  readonly senderType: 'human' | 'bot';
  readonly isDirectMessage: boolean;
  readonly text: string;
  readonly timestamp: number;
}

/** 通道路由配置；仅允许已绑定拥有者或显式启用的群聊接入。 */
export interface ChannelRouterConfig {
  readonly channel: ChannelKind;
  /** 通道内当前机器人自身真实用户 ID（按原生 ID 排除自身，不靠显示名）。 */
  readonly botUserId: string;
  /** 已绑定的唯一拥有者用户 ID（私聊与高危审批仅放行该 ID）。 */
  readonly ownerUserId: string;
  /** 已由拥有者显式启用的群聊/频道 ID 集合。 */
  readonly enabledChatIds: readonly string[];
}

/** 入站消息路由判定结果。 */
export type ChannelIntakeDecision =
  | { readonly accepted: true; readonly routeKey: string; readonly generation: number }
  | { readonly accepted: false; readonly reason: string };
