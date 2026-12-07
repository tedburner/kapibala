/**
 * @fileoverview `/memory` 与 `/stats` 诊断命令。
 *
 * 边界：
 * - `/memory` 只操作当前项目用户级记忆目录；写入/清空是显式变更，必须带确认参数。
 * - `/stats` 读取全局派生索引并即时增量结算；`--rebuild` 从会话 JSONL 重建，不修改会话原文。
 */

import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_PROFILES,
  InsightsService,
  ProjectMemoryStore,
  loadSettings,
} from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

/** 优先按宿主登记的逻辑项目根读取，避免受管 Worktree 另建记忆桶。 */
function createMemoryStore(ctx: Parameters<CommandHandler>[1]): ProjectMemoryStore {
  return new ProjectMemoryStore({
    homeDirectory: ctx.homeDir ?? os.homedir(),
    workspaceRoot: ctx.projectRoot ?? ctx.session.rootDir,
  });
}

/** `/memory [show [path] | clear --yes]`。 */
export const memoryCommand: CommandHandler = async (args, ctx) => {
  const output = resolveCommandOutput(ctx);
  const store = createMemoryStore(ctx);
  const sub = args[0] ?? 'show';
  if (sub === 'clear') {
    if (args[1] !== '--yes') {
      output.log('清空主索引需要显式确认: /memory clear --yes');
      return;
    }
    const removed = await store.remove(store.indexPath);
    output.log(removed ? `已删除 ${store.indexPath}` : `${store.indexPath} 不存在`);
    return;
  }
  if (sub === 'show') {
    const path = args[1];
    if (path) {
      const file = await store.read(path);
      if (!file) {
        output.log(`记忆文件不存在: ${path}`);
        return;
      }
      if (file.truncated) output.log(`（已按读取上限截断，原文件 ${file.bytes} 字节）`);
      output.log(file.content);
      return;
    }
    const state = await store.readIndex();
    output.log(
      `记忆目录: ${state.path}（${state.lines} 行 / ${state.bytes} 字节${state.truncated ? '，注入已截断' : ''}）`,
    );
    if (!state.exists) output.log('尚无 MEMORY.md；可通过 memory_write 工具或桌面设置创建。');
    else output.log(state.content);
    if (state.files.length > 0) {
      output.log('主题笔记:');
      for (const file of state.files)
        if (file.path !== store.indexPath) output.log(`  ${file.path}（${file.lines} 行）`);
    }
    output.log(`注入预算: ${store.maxIndexLines} 行 / ${store.maxIndexBytes} 字节。`);
    return;
  }
  output.log('用法: /memory [show [<path>] | clear --yes]');
};

/** `/stats [--days <n>] [--json] [--rebuild]`。 */
export const statsCommand: CommandHandler = async (args, ctx) => {
  const output = resolveCommandOutput(ctx);
  let days = 7;
  let json = false;
  let rebuild = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') json = true;
    else if (arg === '--rebuild') rebuild = true;
    else if (arg === '--days') {
      const value = Number(args[++index]);
      if (!Number.isSafeInteger(value) || value < 1 || value > 90) {
        output.log('--days 必须是 1–90 的整数');
        return;
      }
      days = value;
    } else {
      output.log('用法: /stats [--days <1-90>] [--json] [--rebuild]');
      return;
    }
  }
  const home = ctx.homeDir ?? os.homedir();
  const { settings } = loadSettings({ homeDir: home });
  const pricing = new Map(
    [...BUILTIN_PROFILES, ...settings.profiles]
      .filter((profile) => profile.pricing)
      .map((profile) => [profile.id, profile.pricing!]),
  );
  const service = new InsightsService({
    homeDirectory: home,
    sessionsDirectory: path.join(home, '.kapibala', 'sessions'),
    resolvePricing: (modelId) => pricing.get(modelId),
  });
  const snapshot = rebuild ? service.rebuild(days) : service.snapshot(days);
  if (json) {
    output.log(JSON.stringify(snapshot, null, 2));
    return;
  }
  output.log(`洞察窗口: ${snapshot.from} → ${snapshot.to}（${snapshot.days} 天）`);
  output.log(
    `Token: ${snapshot.totals.tokens}（输入 ${snapshot.totals.promptTokens} / 输出 ${snapshot.totals.completionTokens}），缓存命中率 ${(snapshot.cacheHitRate * 100).toFixed(1)}%`,
  );
  output.log(`会话: ${snapshot.totals.sessions}，子代理: ${snapshot.totals.subagents}`);
  const costs = Object.entries(snapshot.costMicrosByCurrency);
  output.log(
    costs.length
      ? `费用: ${costs.map(([currency, micros]) => `${currency} ${(micros / 1_000_000).toFixed(4)}`).join(' / ')}`
      : '费用: 未配置可计费模型单价',
  );
  if (snapshot.models.length) {
    output.log('模型用量:');
    for (const model of snapshot.models.slice(0, 5))
      output.log(`  ${model.modelId}: ${model.tokens} token / ${model.calls} 次`);
  }
  if (snapshot.tools.length) {
    output.log('工具成功率:');
    for (const tool of snapshot.tools.slice(0, 8))
      output.log(
        `  ${tool.name}: ${(tool.successRate * 100).toFixed(1)}%（${tool.successes}/${tool.calls}）`,
      );
  }
  output.log('热力（近 7 格）:');
  output.log(
    snapshot.heatmap
      .slice(-7)
      .map((day) => `${day.date.slice(5)} ${day.tokens}`)
      .join(' | '),
  );
};
