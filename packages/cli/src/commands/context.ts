import {
  UnicodeTokenEstimator,
  createContextBudget,
  estimateImageTokens,
  filterToolsForModel,
  formatCurrencyLedger,
  visibleTools,
} from '@kiturone/kapibala';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

const CATEGORY_LABELS = {
  system: '系统',
  tools: '工具定义',
  injections: '注入',
  skills: '技能',
  user: '用户',
  thinking: '思考',
  assistant: '回复',
  toolResults: '工具结果',
} as const;

/**
 * 从已发布快照与当前投影只读渲染 8 维上下文构成、最重工具 Schema 与编队成本摘要；
 * 不执行 Hook 或 Provider，非 TTY 下绝不输出 ANSI 控制码。
 */
export const contextCommand: CommandHandler = (_args, ctx) => {
  const out = resolveCommandOutput(ctx);
  const profile = ctx.session.getActiveProfile();
  const snapshot = ctx.session.getContextSnapshot();
  const stats = ctx.session.getStats();
  const budget =
    snapshot?.budget ?? createContextBudget(profile.contextWindow, profile.maxOutputTokens);
  out.log(
    `上下文 ${snapshot?.modelId ?? profile.id} | ${snapshot ? (!snapshot.dynamicKnown ? '静态估算，动态 Hook 未知' : snapshot.stale ? '过期快照' : '最近最终请求快照') : '尚无请求快照'} | 窗口${budget.estimatedWindow ? '保守估算' : '模型配置'}`,
  );
  out.log(
    `窗口 ${budget.contextWindow} | 输出预留 ${budget.outputReserve} | 安全余量 ${budget.safetyReserve}`,
  );
  out.log(`输入预算 ${budget.inputBudget} | 触发阈值 ${budget.trigger} | 目标 ${budget.target}`);
  if (!snapshot) {
    out.log('本次动态 Hook 内容和输入占用未知，下一请求准备后刷新。');
    return;
  }
  const e = snapshot.estimate;
  const retained = Math.max(0, e.history - snapshot.summaryTokens);
  out.log(
    `输入 ${e.total}（${e.source === 'calibrated' ? 'usage 校准估算' : '估算'}）| 系统 ${e.system} | 工具 ${e.tools} | 摘要 ${snapshot.summaryTokens} | 保留消息 ${retained} | 协议 ${e.overhead}`,
  );

  // 8 维构成与最重工具 Schema 拆解（纯同步本地估算，零 I/O）
  const estimator = new UnicodeTokenEstimator();
  const modelHint = `${profile.id}:${profile.modelName}`;
  const estText = (text: string) =>
    text
      ? estimator.estimate(
          { messages: [{ role: 'user', content: [{ type: 'text', text }] }] },
          modelHint,
        ).history
      : 0;
  const projected = ctx.session.getContextHistory();
  const catTokens: Record<keyof typeof CATEGORY_LABELS, number> = {
    system: e.system,
    tools: e.tools,
    injections: snapshot.summaryTokens,
    skills: 0,
    user: 0,
    thinking: 0,
    assistant: 0,
    toolResults: 0,
  };
  for (const msg of projected) {
    if (msg.contextSummary) continue;
    if (msg.subagentSource || msg.watchSource) {
      for (const b of msg.content) {
        if (b.type === 'text') catTokens.injections += estText(b.text);
      }
      continue;
    }
    for (const block of msg.content) {
      if (block.type === 'text') {
        const tok = estText(block.text);
        if (block.skillSource) catTokens.skills += tok;
        else if (block.referenceSource || block.promptSource || msg.role === 'system')
          catTokens.injections += tok;
        else if (msg.role === 'user') catTokens.user += tok;
        else catTokens.assistant += tok;
      } else if (block.type === 'thinking') {
        catTokens.thinking += estText(block.thinking);
      } else if (block.type === 'image') {
        catTokens.user += estimateImageTokens(block);
      } else if (block.type === 'tool_use') {
        catTokens.assistant += estText(`${block.name}(${JSON.stringify(block.input)})`);
      } else if (block.type === 'tool_result') {
        const tok = estText(block.content);
        if (block.skillSource) catTokens.skills += tok;
        else catTokens.toolResults += tok;
        if (block.attachments?.length) {
          for (const att of block.attachments) {
            catTokens.toolResults += estimateImageTokens(att);
          }
        }
      }
    }
  }
  const catSummary = (Object.keys(CATEGORY_LABELS) as Array<keyof typeof CATEGORY_LABELS>)
    .map((key) => `${CATEGORY_LABELS[key]} ${catTokens[key]}`)
    .join(' | ');
  out.log(`8维构成: ${catSummary}`);

  const activeProfile =
    typeof ctx.session.getActiveProfile === 'function' ? ctx.session.getActiveProfile() : undefined;
  const modeVisible = visibleTools(
    ctx.session.tools.list(),
    ctx.session.getMode(),
    ctx.session.getPermissionRules(),
  );
  const visible = (activeProfile ? filterToolsForModel(modeVisible, activeProfile) : modeVisible)
    .map((tool) => ({
      name: tool.name,
      source: tool.metadata?.source ?? 'builtin',
      tokens: estimator.estimate(
        {
          messages: [],
          tools: [{ name: tool.name, description: tool.description, parameters: tool.parameters }],
        },
        modelHint,
      ).tools,
    }))
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  if (visible.length > 0) {
    const topTools = visible
      .slice(0, 5)
      .map((t) => `${t.name} [${t.source}] (${t.tokens})`)
      .join(', ');
    out.log(`工具 Schema Top (${visible.length} 项): ${topTools}`);
  }

  if (!ctx.output && process.stdout.isTTY && !process.env.NO_COLOR) {
    if (budget.inputBudget > 0) {
      const segments = [
        e.system,
        e.tools,
        snapshot.summaryTokens,
        retained,
        e.overhead,
        Math.max(0, budget.inputBudget - e.total),
      ];
      const colors = [34, 33, 35, 32, 36, 90];
      const bar = segments
        .map(
          (value, i) =>
            `\x1b[${colors[i]}m${'█'.repeat(Math.round(Math.min(value / budget.inputBudget, 1) * 36))}\x1b[0m`,
        )
        .join('');
      out.log(`[${bar}] ${((e.total / budget.inputBudget) * 100).toFixed(1)}%`);
      out.log('比例条: 系统 / 工具 / 摘要 / 保留消息 / 协议 / 可用余量');
    } else {
      out.log('比例条: 不可用（输入预算为 0）');
    }
  }
  out.log(
    `保护 ${snapshot.protectedMessageIds.length} 条原始消息 | 原始 ${snapshot.rawMessageCount} / 投影 ${snapshot.projectedMessageCount}`,
  );
  out.log(
    `检查点 ${snapshot.checkpointId ?? '无'} | 摘要成功 ${snapshot.summaryCount} | 剪裁结果 ${snapshot.prunedResults} | ${snapshot.persistence}`,
  );
  out.log(
    `自动摘要 ${snapshot.automaticSummaryPaused ? '已暂停' : '可用'} | 连续失败 ${snapshot.consecutiveFailures}`,
  );

  const totalPrompt = stats.totalTokens.promptTokens;
  const totalCached = stats.totalTokens.cachedPromptTokens;
  const sessionHitPct =
    totalPrompt > 0 && totalCached !== undefined
      ? `${Math.round((totalCached / totalPrompt) * 100)}%`
      : '未知';
  out.log(
    `实测最近 prompt tokens: ${snapshot.actualPromptTokens ?? '未知'} | 缓存 usage: ${snapshot.actualCachedPromptTokens ?? '未知'} | 会话缓存命中率: ${sessionHitPct}`,
  );

  const childTasks = ctx.runtime?.listTasks({ parentSessionId: ctx.session.conversationId }) ?? [];
  const childTokens = childTasks.reduce((sum, t) => sum + (t.usage?.totalTokens ?? 0), 0);
  const fleetCosts: Partial<Record<'CNY' | 'USD', number>> = { ...stats.costsByCurrency };
  let anyPricedMember = Boolean(stats.costAvailable);
  let anyUnpricedMember = stats.totalTokens.totalTokens > 0 && !stats.costAvailable;
  for (const t of childTasks) {
    if (t.costsByCurrency?.CNY !== undefined) {
      fleetCosts.CNY = (fleetCosts.CNY ?? 0) + t.costsByCurrency.CNY;
    }
    if (t.costsByCurrency?.USD !== undefined) {
      fleetCosts.USD = (fleetCosts.USD ?? 0) + t.costsByCurrency.USD;
    }
    if (t.costAvailable) anyPricedMember = true;
    if ((t.usage?.totalTokens ?? 0) > 0 && !t.costAvailable) anyUnpricedMember = true;
  }
  const fleetCostAvailable = !anyUnpricedMember && anyPricedMember;
  const currentCostText = formatCurrencyLedger(stats.costsByCurrency, Boolean(stats.costAvailable));
  const fleetCostText = formatCurrencyLedger(
    Object.keys(fleetCosts).length > 0 ? fleetCosts : undefined,
    fleetCostAvailable,
  );
  out.log(
    `编队账本: 当前 ${stats.totalTokens.totalTokens} tok (${currentCostText}) | 子代理 ×${childTasks.length} (${childTokens} tok) | 合计 ${stats.totalTokens.totalTokens + childTokens} tok (${fleetCostText})`,
  );
};

/** 手动压缩不新增用户消息；无可压缩前缀时零调用并明确提示。 */
export const compactCommand: CommandHandler = async (_args, ctx) => {
  let attempted = false;
  const stream = ctx.controller ? ctx.controller.compact() : ctx.session.compact();
  for await (const event of stream) {
    if (event.type === 'compaction_start') attempted = true;
    if (ctx.renderEvent) ctx.renderEvent(event);
    else if (event.type === 'compaction_finish')
      resolveCommandOutput(ctx).log(
        `压缩已提交: ${event.beforeTokens} → ${event.afterTokens} (${event.kind})`,
      );
    else if (event.type === 'compaction_failed')
      resolveCommandOutput(ctx).log(`摘要失败，保留最近有效投影: ${event.error}`);
  }
  if (!attempted)
    resolveCommandOutput(ctx).log('没有可摘要的旧完整交互，当前任务与最近成功交互保持原文。');
};
