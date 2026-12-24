import type { EventLogger, LogInput } from '@kiturone/kapibala';
import { describe, expect, it } from 'vitest';
import {
  ChannelSessionRouter,
  FeishuBridgeClient,
  MAX_CONSECUTIVE_BOT_MESSAGES,
  SlackSocketBridgeClient,
  decodeFeishuProtoFrame,
  encodeFeishuProtoFrame,
  normalizeFeishuMessageEvent,
  normalizeSlackEventEnvelope,
} from '../src/host/channels/index.js';
import { GitHubWorkbenchService, sanitizeGhStderr } from '../src/host/github/index.js';

describe('v0.1.15 M3 IM channel bridges & gh CLI GitHub workbench', () => {
  it('ChannelSessionRouter enforces dedup, self-exclusion, authorization, and 5-message bot streak breaker', async () => {
    const executed: string[][] = [];
    const audits: LogInput[] = [];
    const logger: EventLogger = {
      async record() {},
      async recordAudit(e) {
        audits.push(e);
      },
    };

    const router = new ChannelSessionRouter(
      {
        channel: 'feishu',
        botUserId: 'bot-self',
        ownerUserId: 'user-owner',
        enabledChatIds: ['chat-group-1'],
      },
      async (_routeKey, batch) => {
        executed.push(batch.map((m) => m.messageId));
      },
      logger,
    );

    const feishu = new FeishuBridgeClient({ appId: 'id', appSecret: 'sec' }, router, { logger });
    await feishu.markConnected();
    expect(feishu.isConnected).toBe(true);

    // 1. 自身消息拒绝
    const selfRes = await router.handleIncoming({
      channel: 'feishu',
      messageId: 'm-self',
      chatId: 'chat-group-1',
      senderId: 'bot-self',
      senderType: 'bot',
      isDirectMessage: false,
      text: 'echo',
      timestamp: 1,
    });
    expect(selfRes).toEqual({ accepted: false, reason: 'self_message' });

    // 2. 未启用群聊拒绝
    const unauthRes = await router.handleIncoming({
      channel: 'feishu',
      messageId: 'm-unauth',
      chatId: 'chat-other',
      senderId: 'user-owner',
      senderType: 'human',
      isDirectMessage: false,
      text: 'hi',
      timestamp: 2,
    });
    expect(unauthRes).toEqual({ accepted: false, reason: 'chat_not_enabled' });

    // 3. 连续 5 条外部机器人消息放行，第 6 条熔断
    for (let i = 1; i <= MAX_CONSECUTIVE_BOT_MESSAGES; i++) {
      const r = await router.handleIncoming({
        channel: 'feishu',
        messageId: `bot-${i}`,
        chatId: 'chat-group-1',
        threadId: 'th-1',
        senderId: 'other-bot',
        senderType: 'bot',
        isDirectMessage: false,
        text: `ping ${i}`,
        timestamp: 10 + i,
      });
      expect(r.accepted).toBe(true);
    }
    const blocked6th = await router.handleIncoming({
      channel: 'feishu',
      messageId: 'bot-6',
      chatId: 'chat-group-1',
      threadId: 'th-1',
      senderId: 'other-bot',
      senderType: 'bot',
      isDirectMessage: false,
      text: 'ping 6',
      timestamp: 20,
    });
    expect(blocked6th).toEqual({ accepted: false, reason: 'bot_streak_limit' });

    // 4. 重复消息 ID 幂等拒绝
    const dup = await router.handleIncoming({
      channel: 'feishu',
      messageId: 'bot-1',
      chatId: 'chat-group-1',
      threadId: 'th-1',
      senderId: 'user-owner',
      senderType: 'human',
      isDirectMessage: false,
      text: 'dup',
      timestamp: 21,
    });
    expect(dup).toEqual({ accepted: false, reason: 'duplicate_message' });

    // 5. 真人消息清零连续机器人计数并正常受理
    const humanRes = await router.handleIncoming({
      channel: 'feishu',
      messageId: 'human-1',
      chatId: 'chat-group-1',
      threadId: 'th-1',
      senderId: 'user-owner',
      senderType: 'human',
      isDirectMessage: false,
      text: '继续处理',
      timestamp: 22,
    });
    expect(humanRes.accepted).toBe(true);

    await router.waitIdle();
    expect(executed.flat()).toContain('human-1');
    expect(audits.some((a) => a.event === 'channel.connected')).toBe(true);
    expect(audits.some((a) => a.event === 'channel.message_accepted')).toBe(true);
    expect(audits.some((a) => a.event === 'channel.message_rejected')).toBe(true);
  });

  it('SlackSocketBridgeClient opens socket URL and ACKs Socket Mode envelopes', async () => {
    const router = new ChannelSessionRouter(
      {
        channel: 'slack',
        botUserId: 'U_BOT',
        ownerUserId: 'U_OWNER',
        enabledChatIds: ['C_DEV'],
      },
      async () => {},
    );
    const slack = new SlackSocketBridgeClient(
      { botToken: 'xoxb-test', appToken: 'xapp-test' },
      router,
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ ok: true, url: 'wss://wss-primary.slack.com/link' }), {
            status: 200,
          }),
      },
    );

    const url = await slack.openSocketUrl();
    expect(url).toBe('wss://wss-primary.slack.com/link');

    const res = await slack.ingestEnvelope({
      envelope_id: 'env-123',
      payload: {
        event: {
          type: 'app_mention',
          client_msg_id: 'sl-1',
          channel: 'C_DEV',
          thread_ts: '170000.1',
          user: 'U_OWNER',
          text: '<@U_BOT> 帮我看下 PR',
        },
      },
    });
    expect(res.ack).toEqual({ envelope_id: 'env-123' });
    expect(res.decision.accepted).toBe(true);
  });

  it('GitHubWorkbenchService queries issues/PRs and blocks unconfirmed writes', async () => {
    const audits: LogInput[] = [];
    const calls: string[][] = [];
    const gh = new GitHubWorkbenchService({
      logger: {
        async record() {},
        async recordAudit(e) {
          audits.push(e);
        },
      },
      execFn: async (args) => {
        calls.push([...args]);
        if (args[0] === 'issue' && args[1] === 'list') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              {
                number: 42,
                title: 'Fix crash',
                state: 'OPEN',
                author: { login: 'thor' },
                labels: [{ name: 'bug' }],
              },
            ]),
          };
        }
        if (args[0] === 'pr' && args[1] === 'diff') {
          return { exitCode: 0, stderr: '', stdout: 'a'.repeat(20_000) };
        }
        return {
          exitCode: 0,
          stderr: '',
          stdout: 'https://github.com/org/repo/issues/42#issuecomment-1',
        };
      },
    });

    const issues = await gh.listIssues('/repo');
    expect(issues).toHaveLength(1);
    expect(issues[0]!.number).toBe(42);

    const diff = await gh.getPullRequestDiff('/repo', 7);
    expect(diff.truncated).toBe(true);

    // 未经人工确认的写操作必须被拒绝
    await expect(
      gh.submitConfirmedWrite('/repo', {
        action: 'comment_issue',
        number: 42,
        body: 'auto comment',
        confirmedByUser: false,
      }),
    ).rejects.toThrow(/人工确认/);
    expect(audits.some((a) => a.event === 'github.write_rejected')).toBe(true);

    // 确认后正常执行
    const ok = await gh.submitConfirmedWrite('/repo', {
      action: 'comment_issue',
      number: 42,
      body: 'LGTM',
      confirmedByUser: true,
    });
    expect(ok.ok).toBe(true);
    expect(audits.some((a) => a.event === 'github.write_confirmed')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain('LGTM');
  });

  it('recovers serial barrier after executor error/abort, round-trips Feishu Protobuf frames, and sanitizes gh stderr', async () => {
    // 1. 串行屏障遇 executor 抛错（含 AbortError）不死锁，后续批次继续执行
    const seen: string[] = [];
    const router = new ChannelSessionRouter(
      {
        channel: 'feishu',
        botUserId: 'bot-1',
        ownerUserId: 'u-owner',
        enabledChatIds: ['c-1'],
      },
      async (_route, batch) => {
        const text = batch.map((m) => m.text).join(',');
        seen.push(text);
        if (text === 'fail-once') throw new DOMException('Aborted', 'AbortError');
      },
    );
    await router.handleIncoming({
      channel: 'feishu',
      messageId: 'id-1',
      chatId: 'c-1',
      senderId: 'u-owner',
      senderType: 'human',
      isDirectMessage: false,
      text: 'fail-once',
      timestamp: 1,
    });
    await router.waitIdle();
    await router.handleIncoming({
      channel: 'feishu',
      messageId: 'id-2',
      chatId: 'c-1',
      senderId: 'u-owner',
      senderType: 'human',
      isDirectMessage: false,
      text: 'after-abort',
      timestamp: 2,
    });
    await router.waitIdle();
    expect(seen).toEqual(['fail-once', 'after-abort']);

    // 2. 飞书二进制 Protobuf pbbp2.Frame 编解码往返
    const encoded = encodeFeishuProtoFrame({
      seqId: 42n,
      logId: 99n,
      service: 7,
      method: 1,
      headers: [{ key: 'type', value: 'event' }],
      payload: Buffer.from(JSON.stringify({ code: 200 }), 'utf8'),
    });
    const decoded = decodeFeishuProtoFrame(encoded);
    expect(decoded.seqId).toBe(42n);
    expect(decoded.logId).toBe(99n);
    expect(decoded.service).toBe(7);
    expect(decoded.method).toBe(1);
    expect(decoded.headers).toEqual([{ key: 'type', value: 'event' }]);
    expect(Buffer.from(decoded.payload ?? []).toString('utf8')).toBe('{"code":200}');

    // 3. gh stderr 脱敏 token 与本地路径
    const clean = sanitizeGhStderr(
      'fatal: https://ghp_1234567890abcdef@github.com/org/repo in C:\\Users\\Alice\\repo',
    );
    expect(clean).not.toContain('ghp_1234567890abcdef');
    expect(clean).not.toContain('C:\\Users\\Alice');
  });

  it('separates Feishu replyToMessageId from threadId, filters Slack system subtypes, and prevents concurrent bot-streak TOCTOU', async () => {
    // 1. 飞书话题消息：threadId 保留 omt_... 用于路由键，replyToMessageId 使用 root_id/message_id (om_...)
    const feishuMsg = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_1' }, sender_type: 'user' },
        message: {
          message_id: 'om_leaf',
          root_id: 'om_root',
          thread_id: 'omt_topic_1',
          chat_id: 'oc_1',
          chat_type: 'group',
          content: JSON.stringify({ text: 'hello' }),
        },
      },
    });
    expect(feishuMsg?.threadId).toBe('omt_topic_1');
    expect(feishuMsg?.replyToMessageId).toBe('om_root');

    // 2. Slack 系统子类型（如 channel_join）必须被忽略
    const joinRes = normalizeSlackEventEnvelope({
      envelope_id: 'env-join',
      payload: {
        event: {
          type: 'message',
          subtype: 'channel_join',
          channel: 'C1',
          user: 'U1',
          ts: '1700000000.000100',
          text: '<@U1> has joined the channel',
        },
      },
    });
    expect(joinRes.message).toBeUndefined();

    // 3. 并发机器人消息在异步 recordAudit 挂起时仍严格受 MAX_CONSECUTIVE_BOT_MESSAGES 限制，且跨频道同 ts 不误去重
    const asyncLogger: EventLogger = {
      async record() {},
      async recordAudit() {
        await new Promise((r) => setTimeout(r, 15));
      },
    };
    const router = new ChannelSessionRouter(
      {
        channel: 'slack',
        botUserId: 'B_SELF',
        ownerUserId: 'U_OWNER',
        enabledChatIds: ['C1', 'C2'],
      },
      async () => {},
      asyncLogger,
    );
    const burst = await Promise.all(
      Array.from({ length: MAX_CONSECUTIVE_BOT_MESSAGES + 3 }, (_, idx) =>
        router.handleIncoming({
          channel: 'slack',
          messageId: `ts-burst-${idx}`,
          chatId: 'C1',
          senderId: 'B_OTHER',
          senderType: 'bot',
          isDirectMessage: false,
          text: `bot ${idx}`,
          timestamp: idx + 1,
        }),
      ),
    );
    expect(burst.filter((d) => d.accepted)).toHaveLength(MAX_CONSECUTIVE_BOT_MESSAGES);

    // 跨频道相同 ts 不应误判重复
    const d1 = await router.handleIncoming({
      channel: 'slack',
      messageId: '1700000000.000999',
      chatId: 'C1',
      senderId: 'U_OWNER',
      senderType: 'human',
      isDirectMessage: false,
      text: 'in C1',
      timestamp: 100,
    });
    const d2 = await router.handleIncoming({
      channel: 'slack',
      messageId: '1700000000.000999',
      chatId: 'C2',
      senderId: 'U_OWNER',
      senderType: 'human',
      isDirectMessage: false,
      text: 'in C2',
      timestamp: 101,
    });
    expect(d1.accepted).toBe(true);
    expect(d2.accepted).toBe(true);
    router.abortAll();
    await router.waitIdle();
  });
});
