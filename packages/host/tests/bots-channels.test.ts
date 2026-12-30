import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSessionProject } from '@kiturone/kapibala';
import { expect, it } from 'vitest';
import { BotRuntime } from '../src/host/bots/runtime.js';
import { ChannelSessionRouter } from '../src/host/channels/session-router.js';
import type { ChannelIncomingMessage } from '../src/host/channels/types.js';
import { createUserSettingsSkeleton, trustProject } from '../src/host/settings.js';

function setup() {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bot-channels-'));
  const repo = path.join(homeDirectory, 'repo');
  fs.mkdirSync(repo);
  trustProject(createUserSettingsSkeleton(), repo, { homeDir: homeDirectory });
  const projectKey = resolveSessionProject(repo).projectKey;
  const runtime = new BotRuntime({ homeDirectory });
  const botA = runtime.profiles.create('create-a', {
    name: 'Guard A',
    slug: 'guard-a',
    soul: '守卫 A',
    allowedProjectKeys: [projectKey],
  });
  runtime.profiles.setStatus('start-a', botA.botId, botA.profileRevision, 'active');
  const botB = runtime.profiles.create('create-b', {
    name: 'Guard B',
    slug: 'guard-b',
    soul: '守卫 B',
    allowedProjectKeys: [projectKey],
  });
  runtime.profiles.setStatus('start-b', botB.botId, botB.profileRevision, 'active');
  return { homeDirectory, repo, projectKey, runtime, botA, botB };
}

it('整聊与话题绑定互斥、不同话题允许分绑，且暂停不回落普通路由、解绑恢复普通路由', async () => {
  const { homeDirectory, projectKey, runtime, botA, botB } = setup();
  try {
    const binding = runtime.channels.bind('bind-1', botA.botId, 2, {
      channel: 'feishu',
      chatId: 'oc_1',
      targetProjectKey: projectKey,
      mode: 'task_trigger',
    });
    // 同 chatId 整聊已占用，另一 Bot 无法再绑该聊天的任何话题
    expect(() =>
      runtime.channels.bind('bind-conflict', botB.botId, 2, {
        channel: 'feishu',
        chatId: 'oc_1',
        threadId: 'omt_1',
        targetProjectKey: projectKey,
        mode: 'readonly_qa',
      }),
    ).toThrow('BOT_CHANNEL_CONFLICT');

    // 不同 chatId 的不同话题可以分别绑定不同 Bot
    const slackThreadA = runtime.channels.bind('bind-s1', botA.botId, 3, {
      channel: 'slack',
      chatId: 'C1',
      threadId: '100.1',
      targetProjectKey: projectKey,
      mode: 'readonly_qa',
      allowNonOwnerReadonly: true,
    });
    const slackThreadB = runtime.channels.bind('bind-s2', botB.botId, 2, {
      channel: 'slack',
      chatId: 'C1',
      threadId: '100.2',
      targetProjectKey: projectKey,
      mode: 'readonly_qa',
      allowNonOwnerReadonly: false,
    });
    expect(slackThreadA.threadId).toBe('100.1');
    expect(slackThreadB.threadId).toBe('100.2');

    const fallbackCalls: string[] = [];
    const router = new ChannelSessionRouter(
      {
        channel: 'feishu',
        botUserId: 'bot_self',
        ownerUserId: 'u_owner',
        enabledChatIds: ['oc_1'],
      },
      async (_routeKey, messages) => {
        fallbackCalls.push(messages.map((m) => m.messageId).join(','));
      },
      undefined,
      (msg, cfg) => {
        const res = runtime.channels.admitIncoming(msg, runtime.router, {
          ownerUserId: cfg.ownerUserId,
          enabledChatIds: cfg.enabledChatIds,
        });
        if (res.routed === 'unbound') return { routed: 'unbound' };
        if (res.routed === 'rejected') return { routed: 'rejected', reason: res.reason };
        return { routed: 'bot', routeKey: `bot:${res.botId}:${res.receipt.triggerId}` };
      },
    );

    const baseMsg = (overrides: Partial<ChannelIncomingMessage>): ChannelIncomingMessage => ({
      channel: 'feishu',
      messageId: 'om_1',
      chatId: 'oc_1',
      replyToMessageId: 'om_1',
      senderId: 'u_owner',
      senderType: 'human',
      isDirectMessage: false,
      text: '帮我看下 CI 失败原因',
      timestamp: Date.now(),
      ...overrides,
    });

    // 1. 绑定生效时禁用 /new 与 /continue
    const locked = await router.handleIncoming(baseMsg({ messageId: 'om_cmd', text: '/new' }));
    expect(locked).toEqual({ accepted: false, reason: 'CHANNEL_COMMAND_LOCKED' });

    // 2. task_trigger 拒绝非拥有者
    const nonOwner = await router.handleIncoming(
      baseMsg({ messageId: 'om_other', senderId: 'u_guest' }),
    );
    expect(nonOwner).toEqual({ accepted: false, reason: 'BOT_CHANNEL_OWNER_REQUIRED' });

    // 3. 拥有者消息路由到 Bot 且同 messageId 幂等，replyToMessageId 与 threadId 分离保留
    const fixedTs = Date.now();
    const first = await router.handleIncoming(
      baseMsg({ messageId: 'om_ok', threadId: 'omt_9', timestamp: fixedTs }),
    );
    const dup = await router.handleIncoming(
      baseMsg({ messageId: 'om_ok', threadId: 'omt_9', timestamp: fixedTs }),
    );
    expect(first.accepted).toBe(true);
    expect(dup.accepted).toBe(true);
    if (first.accepted && dup.accepted) expect(first.routeKey).toBe(dup.routeKey);
    expect(runtime.router.list(botA.botId)).toHaveLength(1);
    expect(fallbackCalls).toHaveLength(0);

    // 4. 暂停 Bot 后拒绝新触发，绝不回落普通路由
    runtime.profiles.setStatus('pause-a', botA.botId, 4, 'paused');
    const paused = await router.handleIncoming(baseMsg({ messageId: 'om_paused' }));
    expect(paused).toEqual({ accepted: false, reason: 'BOT_PAUSED' });
    expect(fallbackCalls).toHaveLength(0);

    // 5. 显式解绑后恢复普通路由
    runtime.channels.unbind('unbind-1', botA.botId, 5, binding.bindingId);
    const afterUnbind = await router.handleIncoming(baseMsg({ messageId: 'om_plain' }));
    expect(afterUnbind.accepted).toBe(true);
    await router.waitIdle();
    expect(fallbackCalls).toEqual(['om_plain']);
  } finally {
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});
