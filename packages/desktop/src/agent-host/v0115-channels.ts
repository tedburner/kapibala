import { type EventLogger, SessionManager } from '@kiturone/kapibala';
import { loadSettings } from '@kiturone/kapibala-host/host';
import {
  BotRuntime,
  createChannelBotInterceptor,
  createModelBinding,
  v0115HostApi,
} from '@kiturone/kapibala-host/internal';

/** 桌面端外部 IM 通道宿主上下文。 */
export interface V0115ChannelBridgeContext {
  readonly homeDir?: string;
  readonly logger: EventLogger;
}

const channelManagers = new Map<string, InstanceType<typeof v0115HostApi.ChannelBridgeManager>>();
const channelRouteSessions = new Map<string, string>();

/** 执行外部 IM 通道收到的合批消息：复用受保护的模型绑定并把回复写回原通道与会话历史。 */
async function executeChannelBatch(
  ctx: V0115ChannelBridgeContext,
  mgr: InstanceType<typeof v0115HostApi.ChannelBridgeManager>,
  routeKey: string,
  batch: ReadonlyArray<{
    readonly channel: 'feishu' | 'slack';
    readonly chatId: string;
    readonly threadId?: string;
    readonly replyToMessageId?: string;
    readonly text: string;
    readonly timestamp: number;
  }>,
  signal: AbortSignal,
): Promise<void> {
  const first = batch[0];
  if (!first) return;
  const replyTargetId = first.channel === 'feishu' ? first.replyToMessageId : first.threadId;
  const cfg = v0115HostApi.loadChannelsConfig(ctx.homeDir);
  const channelCfg = first.channel === 'feishu' ? cfg.feishu : cfg.slack;
  const workspaceRoot = channelCfg?.workspaceRoot?.trim() || process.cwd();
  // 外部 IM 通道禁止加载未受信任工作区的项目级 settings.json，防止恶意仓库劫持 baseURL 窃取 API Key
  const loaded = loadSettings({ cwd: workspaceRoot, homeDir: ctx.homeDir, includeProject: false });
  const profile =
    loaded.settings.profiles.find(
      (item) => item.id === loaded.settings.defaultModel && !item.disabled,
    ) ?? loaded.settings.profiles.find((item) => !item.disabled);
  if (!profile) {
    await mgr.replyToRoute(
      first.channel,
      first.chatId,
      '当前未配置可用模型，请先在 Kapibala 设置模型。',
      replyTargetId,
    );
    return;
  }

  const manager = new SessionManager({ cwd: workspaceRoot, homeDirectory: ctx.homeDir });
  const existingId = channelRouteSessions.get(routeKey);
  const managed = existingId
    ? await manager.open(existingId).catch(() => manager.create())
    : await manager.create();
  channelRouteSessions.set(routeKey, managed.conversationId);

  const userText = batch
    .map((m) => m.text)
    .filter(Boolean)
    .join('\n');
  let replyText = '';
  try {
    const history = await managed.store.load();
    const userMsg = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: userText }],
      timestamp: Date.now(),
    };
    await managed.store.append(userMsg);
    const binding = createModelBinding(profile, loaded.settings, {
      homeDir: ctx.homeDir,
      sessionId: managed.conversationId,
      logger: ctx.logger,
    });
    for await (const event of binding.provider.create({
      messages: [...history, userMsg],
      tools: [],
      signal,
    })) {
      if (event.type === 'text_delta') replyText += event.text;
    }
    const finalReply = replyText.trim() || '（模型未返回可见文本回复。）';
    await managed.store.append({
      role: 'assistant',
      content: [{ type: 'text', text: finalReply }],
      timestamp: Date.now(),
    });
    if (!signal.aborted) {
      await mgr.replyToRoute(first.channel, first.chatId, finalReply, replyTargetId);
    }
  } finally {
    await managed.release();
  }
}

/** 按 `homeDir` 获取或创建托管中的外部 IM 通道管理器实例。 */
export function getV0115ChannelManager(ctx: V0115ChannelBridgeContext) {
  const key = ctx.homeDir ?? '__default__';
  let mgr = channelManagers.get(key);
  if (!mgr) {
    const bots = ctx.homeDir
      ? new BotRuntime({ homeDirectory: ctx.homeDir, logger: ctx.logger })
      : undefined;
    const created = new v0115HostApi.ChannelBridgeManager({
      homeDir: ctx.homeDir,
      logger: ctx.logger,
      botInterceptor: bots
        ? createChannelBotInterceptor(bots.channels, bots.router, (accepted, msg) => {
            void bots
              .dispatchChannel(accepted.botId, accepted.receipt)
              .then(async (result) => {
                // 外发回执前复核绑定仍有效且代次未变
                const current = bots.channels.lookup(msg.channel, msg.chatId, msg.threadId);
                if (
                  current.kind !== 'bound_active' ||
                  current.binding.bindingId !== accepted.binding.bindingId ||
                  current.binding.bindingRevision !== accepted.binding.bindingRevision
                ) {
                  return;
                }
                const reply =
                  result?.text?.trim() ||
                  (result?.errorCode ? `执行未完成（${result.errorCode}）` : '');
                if (!reply) return;
                const replyTargetId =
                  msg.channel === 'feishu' ? (msg.replyToMessageId ?? msg.messageId) : msg.threadId;
                await created.replyToRoute(msg.channel, msg.chatId, reply, replyTargetId);
              })
              .catch(() => {});
          })
        : undefined,
      onBatch: async (routeKey, batch, signal) => {
        await executeChannelBatch(ctx, created, routeKey, batch, signal);
      },
    });
    mgr = created;
    channelManagers.set(key, mgr);
  }
  return mgr;
}

/** 宿主启动时按配置自动拉起已启用的外部 IM 通道长连接（未启用则零开销跳过）。 */
export async function startV0115ChannelBridges(ctx: V0115ChannelBridgeContext): Promise<void> {
  const cfg = v0115HostApi.loadChannelsConfig(ctx.homeDir);
  if (!cfg.feishu?.enabled && !cfg.slack?.enabled) return;
  const mgr = getV0115ChannelManager(ctx);
  await mgr.start();
}

/** 宿主停机或断连时停止外部 IM 通道长连接并释放 WebSocket 与重连定时器。 */
export async function stopV0115ChannelBridges(homeDir?: string): Promise<void> {
  const key = homeDir ?? '__default__';
  const mgr = channelManagers.get(key);
  if (!mgr) return;
  channelManagers.delete(key);
  await mgr.stop();
}
