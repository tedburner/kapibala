import { randomUUID } from 'node:crypto';
import type { ChannelBotInterceptor } from '../channels/session-router.js';
import type { ChannelIncomingMessage, ChannelKind } from '../channels/types.js';
import { loadBot } from './identity.js';
import { saveBot } from './profiles.js';
import { type BotStore, type BotTransaction, botSegment } from './store.js';
import type { BotReceipt, BotRequest, BotTriggerRouter } from './trigger-router.js';
import type { BotChannelBinding, BotProfile } from './types.js';

/** 通道绑定的创建入参；修订号与启用状态由宿主生成。 */
export interface BotChannelBindInput {
  readonly channel: ChannelKind;
  readonly chatId: string;
  readonly threadId?: string;
  readonly targetProjectKey: string;
  readonly mode: 'readonly_qa' | 'task_trigger';
  readonly ownerMemoryScopes?: readonly ('bot_global' | 'project')[];
  readonly allowNonOwnerReadonly?: boolean;
  readonly publicReadRoots?: readonly string[];
}

/** 入站消息查询通道绑定归属后的三态结果。 */
export type ChannelBindingLookup =
  | { readonly kind: 'unbound' }
  | {
      readonly kind: 'bound_active';
      readonly bot: BotProfile;
      readonly binding: BotChannelBinding;
    }
  | {
      readonly kind: 'bound_inactive';
      readonly bot: BotProfile;
      readonly binding: BotChannelBinding;
      readonly reason: 'BOT_PAUSED' | 'BOT_ARCHIVED' | 'BOT_BINDING_DISABLED';
    };

/** 通道入站经过 Bot 绑定路由后的结果；已绑定消息绝不回落普通路由。 */
export type BotChannelIntakeResult =
  | { readonly routed: 'unbound' }
  | { readonly routed: 'rejected'; readonly reason: string; readonly botId?: string }
  | {
      readonly routed: 'bot';
      readonly botId: string;
      readonly binding: BotChannelBinding;
      readonly receipt: BotReceipt;
    };

const LOCKED_SLASH_COMMANDS = ['/new', '/continue', '/switch'] as const;
const DEFAULT_MAX_MESSAGE_AGE_MS = 10 * 60_000;

function trimId(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > 256) {
    throw Error(`BOT_CHANNEL_${field}_INVALID`);
  }
  return trimmed;
}

function isLockedCommand(text: string): boolean {
  const first = text.trimStart().split(/\s+/u, 1)[0]?.toLowerCase() ?? '';
  return LOCKED_SLASH_COMMANDS.some((cmd) => first === cmd);
}

/** 从已持锁事务中按话题优先、整聊兜底查找绑定。 */
export function lookupChannelBinding(
  tx: BotTransaction,
  channel: ChannelKind,
  chatId: string,
  threadId?: string,
): ChannelBindingLookup {
  let wholeChat: { bot: BotProfile; binding: BotChannelBinding } | undefined;
  for (const id of tx.identities()) {
    if (tx.read(`${id}/profile.json`) === undefined) continue;
    const bot = loadBot(tx, id);
    if (bot.status === 'archived') continue;
    for (const binding of bot.channelBindings) {
      if (binding.channel !== channel || binding.chatId !== chatId) continue;
      if (threadId && binding.threadId === threadId) {
        return classify(bot, binding);
      }
      if (!binding.threadId) {
        wholeChat = { bot, binding };
      }
    }
  }
  if (wholeChat) return classify(wholeChat.bot, wholeChat.binding);
  return { kind: 'unbound' };
}

function classify(bot: BotProfile, binding: BotChannelBinding): ChannelBindingLookup {
  if (bot.status === 'archived') {
    return { kind: 'bound_inactive', bot, binding, reason: 'BOT_ARCHIVED' };
  }
  if (bot.status === 'paused') {
    return { kind: 'bound_inactive', bot, binding, reason: 'BOT_PAUSED' };
  }
  if (!binding.enabled) {
    return { kind: 'bound_inactive', bot, binding, reason: 'BOT_BINDING_DISABLED' };
  }
  return { kind: 'bound_active', bot, binding };
}

/**
 * Bot 外部通道绑定与入站路由服务。
 *
 * 关键不变量：
 * 1. 同 `(channel, chatId)` 的整聊绑定与话题绑定互斥，不同 `threadId` 可绑定不同 Bot；
 * 2. 已绑定会话（含暂停/禁用态）绝不回落到普通 `ChannelSessionRouter`，且禁用 `/new`、`/continue`、`/switch`；
 * 3. `task_trigger` 仅放行人类拥有者，审批仍锁本机人工确认；聊天文本绝不作为批准指令。
 */
export class BotChannels {
  constructor(
    private readonly store: BotStore,
    private readonly trusted: (projectKey: string) => boolean,
    private readonly now = Date.now,
  ) {}

  /** 绑定外部聊天或话题到指定 Bot；与全局已有绑定互斥并在操作日志内按 `operationId` 幂等。 */
  bind(
    operationId: string,
    botId: string,
    expectedRevision: number,
    input: BotChannelBindInput,
  ): BotChannelBinding {
    botSegment(botId);
    const chatId = trimId(input.chatId, 'CHAT');
    const threadId = input.threadId === undefined ? undefined : trimId(input.threadId, 'THREAD');
    if (input.channel !== 'feishu' && input.channel !== 'slack') {
      throw Error('BOT_CHANNEL_UNSUPPORTED');
    }
    if (input.mode !== 'readonly_qa' && input.mode !== 'task_trigger') {
      throw Error('BOT_CHANNEL_MODE_INVALID');
    }
    if (!this.trusted(input.targetProjectKey)) {
      throw Error('BOT_PROJECT_DENIED');
    }
    return this.store.change(
      operationId,
      {
        kind: 'channel_bind',
        botId,
        expectedRevision,
        channel: input.channel,
        chatId,
        threadId: threadId ?? null,
        targetProjectKey: input.targetProjectKey,
        mode: input.mode,
        allowNonOwnerReadonly: Boolean(input.allowNonOwnerReadonly),
      },
      (tx) => {
        const bot = loadBot(tx, botId);
        if (bot.status === 'archived') throw Error('BOT_ARCHIVED');
        if (bot.profileRevision !== expectedRevision) throw Error('BOT_REVISION_CONFLICT');
        if (!bot.allowedProjectKeys.includes(input.targetProjectKey)) {
          throw Error('BOT_PROJECT_DENIED');
        }
        const timestamp = this.now();
        const binding: BotChannelBinding = {
          bindingId: randomUUID(),
          channel: input.channel,
          chatId,
          ...(threadId ? { threadId } : {}),
          targetProjectKey: input.targetProjectKey,
          mode: input.mode,
          ...(input.ownerMemoryScopes?.length
            ? { ownerMemoryScopes: [...new Set(input.ownerMemoryScopes)] }
            : {}),
          allowNonOwnerReadonly: Boolean(input.allowNonOwnerReadonly),
          ...(input.publicReadRoots?.length
            ? { publicReadRoots: [...new Set(input.publicReadRoots)] }
            : {}),
          bindingRevision: 1,
          enabled: true,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        saveBot(tx, {
          ...bot,
          profileRevision: bot.profileRevision + 1,
          channelBindings: [...bot.channelBindings, binding],
          updatedAt: timestamp,
        });
        return binding;
      },
    );
  }

  /** 解除指定绑定并递增配置修订；解绑后普通路由才可重新接管该聊天。 */
  unbind(
    operationId: string,
    botId: string,
    expectedRevision: number,
    bindingId: string,
  ): { readonly bindingId: string } {
    botSegment(botId);
    const targetId = trimId(bindingId, 'BINDING');
    return this.store.change(
      operationId,
      { kind: 'channel_unbind', botId, expectedRevision, bindingId: targetId },
      (tx) => {
        const bot = loadBot(tx, botId);
        if (bot.profileRevision !== expectedRevision) throw Error('BOT_REVISION_CONFLICT');
        const nextBindings = bot.channelBindings.filter((b) => b.bindingId !== targetId);
        if (nextBindings.length === bot.channelBindings.length) {
          throw Error('BOT_BINDING_NOT_FOUND');
        }
        saveBot(tx, {
          ...bot,
          profileRevision: bot.profileRevision + 1,
          channelBindings: nextBindings,
          updatedAt: this.now(),
        });
        return { bindingId: targetId };
      },
    );
  }

  /** 查询聊天/话题的当前绑定状态。 */
  lookup(channel: ChannelKind, chatId: string, threadId?: string): ChannelBindingLookup {
    return this.store.transact((tx) => lookupChannelBinding(tx, channel, chatId, threadId));
  }

  /** 校验 `BotTriggerRouter` 收到的通道触发请求是否与当前有效绑定一致。 */
  permits(tx: BotTransaction, botId: string, request: BotRequest): boolean {
    if (request.source.kind !== 'channel') return false;
    const s = request.source;
    const found = lookupChannelBinding(tx, s.channel, s.chatId, s.threadId);
    if (found.kind !== 'bound_active') return false;
    return (
      found.bot.botId === botId &&
      found.binding.bindingId === s.bindingId &&
      found.binding.bindingRevision === s.bindingRevision &&
      request.targetProjectKey === found.binding.targetProjectKey &&
      this.trusted(found.binding.targetProjectKey)
    );
  }

  /**
   * 受理外部通道入站消息；若命中绑定则直接走 `BotTriggerRouter` 排队（不中断在途写任务）。
   * 未命中绑定时返回 `routed: 'unbound'` 交由普通 `ChannelSessionRouter` 处理。
   */
  admitIncoming(
    msg: ChannelIncomingMessage,
    router: BotTriggerRouter,
    options: {
      readonly ownerUserId: string;
      readonly enabledChatIds: readonly string[];
      readonly maxMessageAgeMs?: number;
    },
  ): BotChannelIntakeResult {
    const found = this.lookup(msg.channel, msg.chatId, msg.threadId);
    if (found.kind === 'unbound') return { routed: 'unbound' };
    if (found.kind === 'bound_inactive') {
      return { routed: 'rejected', reason: found.reason, botId: found.bot.botId };
    }
    const { bot, binding } = found;
    if (isLockedCommand(msg.text)) {
      return { routed: 'rejected', reason: 'CHANNEL_COMMAND_LOCKED', botId: bot.botId };
    }
    const maxAge = options.maxMessageAgeMs ?? DEFAULT_MAX_MESSAGE_AGE_MS;
    if (Number.isFinite(msg.timestamp) && this.now() - msg.timestamp > maxAge) {
      return { routed: 'rejected', reason: 'CHANNEL_MESSAGE_EXPIRED', botId: bot.botId };
    }
    const isOwner = msg.senderType === 'human' && msg.senderId === options.ownerUserId;
    if (msg.isDirectMessage) {
      if (!isOwner) {
        return { routed: 'rejected', reason: 'unauthorized_dm_sender', botId: bot.botId };
      }
    } else if (!options.enabledChatIds.includes(msg.chatId)) {
      return { routed: 'rejected', reason: 'chat_not_enabled', botId: bot.botId };
    }
    if (binding.mode === 'task_trigger' && !isOwner) {
      return { routed: 'rejected', reason: 'BOT_CHANNEL_OWNER_REQUIRED', botId: bot.botId };
    }
    if (binding.mode === 'readonly_qa' && !isOwner && !binding.allowNonOwnerReadonly) {
      return { routed: 'rejected', reason: 'BOT_CHANNEL_NON_OWNER_DENIED', botId: bot.botId };
    }
    if (!this.trusted(binding.targetProjectKey)) {
      return { routed: 'rejected', reason: 'BOT_PROJECT_DENIED', botId: bot.botId };
    }
    const receipt = router.admit({
      botId: bot.botId,
      targetProjectKey: binding.targetProjectKey,
      prompt: msg.text,
      source: {
        kind: 'channel',
        bindingId: binding.bindingId,
        channel: msg.channel,
        chatId: msg.chatId,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        messageId: msg.messageId,
        ...(msg.replyToMessageId ? { replyToMessageId: msg.replyToMessageId } : {}),
        senderId: msg.senderId,
        eventAt: msg.timestamp,
        bindingRevision: binding.bindingRevision,
        senderType: msg.senderType,
        isDirectMessage: msg.isDirectMessage,
      },
    });
    return { routed: 'bot', botId: bot.botId, binding, receipt };
  }
}

/** 构造可注入 `ChannelBridgeManager` / `ChannelSessionRouter` 的 Bot 拦截器；命中后不回落普通路由。 */
export function createChannelBotInterceptor(
  channels: BotChannels,
  router: BotTriggerRouter,
  onAccepted?: (
    accepted: Extract<BotChannelIntakeResult, { routed: 'bot' }>,
    msg: ChannelIncomingMessage,
  ) => void,
): ChannelBotInterceptor {
  return (msg, cfg) => {
    const res = channels.admitIncoming(msg, router, {
      ownerUserId: cfg.ownerUserId,
      enabledChatIds: cfg.enabledChatIds,
    });
    if (res.routed === 'unbound') return { routed: 'unbound' };
    if (res.routed === 'rejected') return { routed: 'rejected', reason: res.reason };
    onAccepted?.(res, msg);
    return { routed: 'bot', routeKey: `bot:${res.botId}:${res.receipt.triggerId}` };
  };
}
