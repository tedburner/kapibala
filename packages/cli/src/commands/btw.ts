import { createModelBinding, v0115HostApi } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

const { runSideAsk } = v0115HostApi;

/**
 * `/btw <question>`：在不中断主会话、不污染主历史 JSONL 的前提下执行单轮无工具旁路问询。
 *
 * 边界：直接复用当前会话活跃模型配置以最大化服务端 Prompt Cache 命中；无参数时输出用法提示。
 */
export const btwCommand: CommandHandler = async (args, ctx) => {
  const question = (args[0] ?? '').trim();
  const out = resolveCommandOutput(ctx);
  if (!question) {
    out.log('用法: /btw <问题>（不中断主任务、不写入历史的单轮无工具旁路问询）');
    return;
  }

  const activeProfile =
    typeof ctx.session.getActiveProfile === 'function' ? ctx.session.getActiveProfile() : undefined;
  const activeModelId = activeProfile?.id;
  const profile = activeModelId
    ? ctx.settings.profiles.find((candidate) => candidate.id === activeModelId)
    : ctx.settings.profiles.find((candidate) => candidate.id === ctx.settings.defaultModel);
  if (!profile) {
    out.error(
      activeModelId
        ? `当前活跃模型 '${activeModelId}' 未在模型配置中找到，为避免上下文发往错误厂商，已中止旁路问询。`
        : '当前未找到可用模型配置，无法发起旁路问询。',
    );
    return;
  }

  const binding = createModelBinding(profile, ctx.settings, {
    homeDir: ctx.homeDir,
    sessionId: ctx.session.conversationId,
    logger: ctx.eventLogger,
  });
  const messages = ctx.controller
    ? await ctx.controller.handle.store.load()
    : ctx.session.getHistory();
  const systemPrompt =
    typeof ctx.session.getSystemPrompt === 'function' ? ctx.session.getSystemPrompt() : undefined;
  const result = await runSideAsk({
    provider: binding.provider,
    profile: binding.profile,
    messages,
    question,
    systemPrompt,
    logger: ctx.eventLogger,
    sessionId: ctx.session.conversationId,
  });

  out.log(`\n[旁路 Ask · ${result.modelId} · ${result.durationMs}ms]\n${result.answer}\n`);
};
