import path from 'node:path';
import { createDefaultLogSinks, formatCurrencyLedger } from '@kiturone/kapibala';
import { resolveCommandOutput } from '../command-output.js';
import { formatContextUsage } from '../ui/metrics.js';
import type { CommandHandler } from './dispatcher.js';

/** 会话概况只读展示；管道不包含 ANSI，历史缺失 usage 明确标记未知。 */
export const statusCommand: CommandHandler = (_args, ctx) => {
  const stats = ctx.session.getStats();
  const snapshot = stats.contextSnapshot;
  resolveCommandOutput(ctx).log('\n=== 会话状态统计 ===');
  resolveCommandOutput(ctx).log(
    `会话: ${stats.conversationId ?? ctx.session.conversationId ?? '未提供'}`,
  );
  if (ctx.controller)
    resolveCommandOutput(ctx).log(`标题: ${ctx.controller.handle.metadata?.title ?? '缓存未知'}`);
  resolveCommandOutput(ctx).log(`活跃模型: ${stats.activeModel}`);
  resolveCommandOutput(ctx).log(`主任务角色: ${ctx.session.getModelRole?.() ?? 'default'}`);
  resolveCommandOutput(ctx).log(
    `交互轮次: ${stats.totalTurns} | 工具数: ${stats.loadedToolsCount}`,
  );
  resolveCommandOutput(ctx).log(`权限模式: ${ctx.session.getMode()}`);
  resolveCommandOutput(ctx).log(
    `命令环境: ${ctx.session.tools.get('run_command')?.description ?? '已关闭或不可用'}`,
  );
  const sinks = createDefaultLogSinks(
    ctx.homeDir ? path.join(ctx.homeDir, '.kapibala') : undefined,
  );
  resolveCommandOutput(ctx).log(`运行日志: ${sinks.operationSink.directory}`);
  resolveCommandOutput(ctx).log(
    `审批审计: ${sinks.auditSink.directory} (${sinks.auditSink.getUsageBytes()} bytes)`,
  );
  const cachedHit =
    stats.totalTokens.promptTokens > 0 && stats.totalTokens.cachedPromptTokens !== undefined
      ? ` | 缓存命中 ${Math.round((stats.totalTokens.cachedPromptTokens / stats.totalTokens.promptTokens) * 100)}%`
      : '';
  const ledgerText = formatCurrencyLedger(stats.costsByCurrency, Boolean(stats.costAvailable));
  resolveCommandOutput(ctx).log(
    `主任务消耗: prompt ${stats.totalTokens.promptTokens} / completion ${stats.totalTokens.completionTokens} / total ${stats.totalTokens.totalTokens}${cachedHit} | 累计费用: ${ledgerText}${stats.usageKnown === false ? '（历史消耗不完整，未知部分未计入）' : ''}`,
  );
  const summary = stats.summaryUsage;
  resolveCommandOutput(ctx).log(
    `摘要消耗: ${summary?.totalTokens ?? '未知'}${stats.summaryUsageKnown === false ? '（有未知部分）' : ''}`,
  );
  resolveCommandOutput(ctx).log(`最近请求上下文: ${formatContextUsage(stats.contextUsage, ' / ')}`);
  resolveCommandOutput(ctx).log(
    `有效检查点: ${snapshot?.checkpointId ?? '无'} | 摘要成功: ${snapshot?.summaryCount ?? 0} | 剪裁结果: ${snapshot?.prunedResults ?? 0}`,
  );
  resolveCommandOutput(ctx).log(
    `自动摘要: ${snapshot?.automaticSummaryPaused ? '已暂停' : '可用'} | 快照: ${snapshot?.stale ? '过期或动态内容未知' : snapshot ? '最近最终请求' : '未知'}`,
  );
  if (stats.lastRunMetrics) {
    const metric = stats.lastRunMetrics;
    const speed =
      metric.outputTokensPerSecond !== undefined
        ? ` | ${Math.round(metric.outputTokensPerSecond)} tok/s`
        : '';
    resolveCommandOutput(ctx).log(
      `最近任务: ${metric.status} | ${metric.totalDurationMs}ms | TTFT ${metric.ttftMs ?? '未知'}${speed} | ${metric.turns} 步 / ${metric.toolCalls} 次工具`,
    );
  }
};
