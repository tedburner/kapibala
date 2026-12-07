import os from 'node:os';
/**
 * @fileoverview 后台子代理任务树与自定义代理目录管理命令（/agents）。
 *
 * 约束、边界与为什么：
 * 1. 任务树生命周期与状态观测：
 *    提供对后台子代理任务状态机（preparing、accepted、running、waiting_children、
 *    completed、failed、cancelled、interrupted）的直接观测能力。
 * 2. 分支安全调度与收集（Branch-Safe Collection）：
 *    收集子代理通知与执行结果时，若当前会话未处于子代理派生的来源分支，
 *    严格提示用户切换至来源分支，绝不发生跨分支自动乱插历史。
 */

import { AgentRegistry, SessionInbox, sanitizeSessionTitle } from '@kiturone/kapibala';
import {
  getCliAgentRoots,
  importAgents,
  isProjectTrusted,
  scanImportableAgents,
} from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandContext, CommandHandler } from './dispatcher.js';

/**
 * 使用当前会话的设置与项目边界重新发现声明式代理。
 *
 * 每次调用都新建注册表：设置页或外部导入刚写入的代理无需重启会话即可见；
 * 未信任项目只返回 `available: false` 条目，不静默删除。
 */
async function loadAgentRegistry(ctx: CommandContext): Promise<AgentRegistry> {
  const registry = new AgentRegistry(
    getCliAgentRoots(ctx.settings, {
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      projectRoot: ctx.projectRoot ?? ctx.session.workspaceRoot,
    }),
  );
  await registry.refresh();
  return registry;
}

/**
 * 子代理任务树管理命令处理器。
 * 支持：
 * - `/agents`：列出当前后台所有子代理任务树及状态；
 * - `/agents show <id>`：查看指定子代理任务的详细配置与运行结果；
 * - `/agents cancel <id>`：取消指定子代理任务及其所有派生后代；
 * - `/agents collect <id>`：手动收集指定子代理的结果到当前会话分支；
 * - `/agents list` / `inspect <name>`：查看声明式自定义代理目录与详情；
 * - `/agents import [harness/name] [--scope global|project] [--overwrite]`：跨生态一次性导入。
 */
export const agentsCommand: CommandHandler = async (args, ctx) => {
  const out = resolveCommandOutput(ctx);
  const sub = args[0];

  if (sub === 'list') {
    const registry = await loadAgentRegistry(ctx);
    const agents = registry.list({ includeUnavailable: true });
    if (!agents.length) {
      out.log('当前没有发现任何声明式自定义代理。');
      return;
    }
    out.log(`声明式自定义代理（共 ${agents.length} 个）:`);
    for (const agent of agents) {
      const source = agent.provenance
        ? `${agent.provenance.scope}/${agent.provenance.origin}`
        : agent.scope;
      const toolInfo = `${agent.mode}/${agent.role}，来源 ${source}`;
      out.log(
        `- ${agent.name}（${toolInfo}）${agent.available ? '' : ` — 不可用: ${agent.unavailableReason ?? '未知原因'}`}`,
      );
      out.log(`  ${agent.description}`);
    }
    for (const diagnostic of registry.diagnostics) {
      out.log(`⚠️ ${diagnostic.code}: ${diagnostic.message}`);
    }
    return;
  }

  if (sub === 'inspect') {
    const name = args[1]?.trim();
    if (!name) {
      out.log('用法: /agents inspect <name>');
      return;
    }
    const registry = await loadAgentRegistry(ctx);
    const agent = registry.get(name);
    if (!agent) {
      out.error(`❌ 未找到自定义代理: ${name}`);
      return;
    }
    out.log(`── 自定义代理 [${agent.name}] ──`);
    out.log(`描述: ${agent.description}`);
    out.log(`模式 / 角色: ${agent.mode} / ${agent.role}`);
    out.log(
      `来源: ${agent.provenance?.scope ?? agent.scope} / ${agent.provenance?.origin ?? 'kapibala'}`,
    );
    out.log(`可用: ${agent.available ? '是' : `否（${agent.unavailableReason ?? '未知原因'}）`}`);
    if (agent.model) out.log(`模型: ${agent.model}`);
    if (agent.effort) out.log(`推理力度: ${agent.effort}`);
    if (agent.tools?.length) out.log(`工具: ${agent.tools.join(', ')}`);
    if (agent.disallowedTools?.length) out.log(`禁用工具: ${agent.disallowedTools.join(', ')}`);
    if (agent.skills?.length) out.log(`预加载技能: ${agent.skills.join(', ')}`);
    try {
      const loaded = await registry.load(name);
      out.log(`正文预览:\n${loaded.body.slice(0, 2_000)}`);
    } catch (error) {
      out.log(`正文不可读取: ${(error as Error).message}`);
    }
    return;
  }

  if (sub === 'import') {
    const rest = args.slice(1);
    const scopeIndex = rest.indexOf('--scope');
    const scopeValue = scopeIndex >= 0 ? rest[scopeIndex + 1] : undefined;
    const scope: 'global' | 'project' = scopeValue === 'project' ? 'project' : 'global';
    const overwrite = rest.includes('--overwrite');
    const target = rest.find(
      (token, index) => !token.startsWith('--') && !(scopeIndex >= 0 && index === scopeIndex + 1),
    );
    const projectRoot = ctx.projectRoot ?? ctx.session.workspaceRoot;
    const trusted = isProjectTrusted(ctx.settings, projectRoot);
    if (scope === 'project' && !trusted) {
      out.error('❌ 项目尚未信任，不能写入项目级代理目录。');
      return;
    }
    const scan = await scanImportableAgents({
      homeDir: ctx.homeDir ?? os.homedir(),
      projectRoot,
      projectTrusted: trusted,
      scope,
    });
    if (!target) {
      if (!scan.candidates.length) {
        out.log('未发现可导入的外部代理。');
        return;
      }
      out.log(`可导入代理（${scan.candidates.length} 个，--scope ${scope}）:`);
      for (const candidate of scan.candidates) {
        out.log(
          `- ${candidate.harness}/${candidate.name}（${candidate.mode}）冲突: ${candidate.conflict}${candidate.unpublished ? '，不可发布' : ''}`,
        );
        out.log(`  ${candidate.description}`);
      }
      out.log('使用 /agents import <harness/name> [--scope project] [--overwrite] 执行导入。');
      return;
    }
    const [harness, name] = target.includes('/') ? target.split('/', 2) : [undefined, target];
    const candidate = scan.candidates.find(
      (item) => item.name === name && (!harness || item.harness === harness),
    );
    if (!candidate) {
      out.error(`❌ 未找到导入候选: ${target}`);
      return;
    }
    const result = await importAgents({
      homeDir: ctx.homeDir ?? os.homedir(),
      projectRoot,
      projectTrusted: trusted,
      scope,
      items: [
        {
          harness: candidate.harness,
          name: candidate.name,
          expectedSourceRef: candidate.sourceRef,
        },
      ],
      overwrite,
    });
    for (const item of result.items) {
      out.log(
        `${item.status === 'imported' ? '✅' : item.status === 'failed' ? '❌' : 'ℹ️'} ${item.harness}/${item.name}: ${item.status}${item.message ? ` — ${item.message}` : ''}`,
      );
    }
    return;
  }

  const runtime = ctx.runtime;
  if (!runtime) {
    out.log('当前运行时未启用子代理后台调度器。');
    return;
  }

  // 1. 无参：列出任务树
  if (args.length === 0) {
    const tasks = runtime.listTasks();
    if (tasks.length === 0) {
      resolveCommandOutput(ctx).log('当前没有任何后台子代理任务。');
      return;
    }
    resolveCommandOutput(ctx).log(`后台子代理任务列表（共 ${tasks.length} 个任务）:`);
    for (const t of tasks) {
      const indent = '  '.repeat(Math.max(0, t.origin.depth - 1));
      const statusIcon =
        t.status === 'completed'
          ? '✓'
          : t.status === 'running' || t.status === 'waiting_children'
            ? '⚙'
            : t.status === 'cancelled' || t.status === 'failed'
              ? '✗'
              : '•';
      const duration =
        t.finishedAt && t.startedAt
          ? ` [${Math.round((t.finishedAt - t.startedAt) / 1000)}s]`
          : t.startedAt
            ? ` [运行中 ${Math.round((Date.now() - t.startedAt) / 1000)}s]`
            : '';
      resolveCommandOutput(ctx).log(
        `${indent}${statusIcon} [${t.agentId}] (${t.role}) ${t.status}${duration} — ${sanitizeSessionTitle(t.description, 60)}`,
      );
    }
    return;
  }

  const targetId = args[1]?.trim();

  // 2. 查看详情: /agents show <id>
  if (sub === 'show') {
    if (!targetId) {
      resolveCommandOutput(ctx).log('用法: /agents show <agentId>');
      return;
    }
    const task = runtime.getTask(targetId);
    if (!task) {
      resolveCommandOutput(ctx).error(`❌ 未找到指定的子代理任务: ${targetId}`);
      return;
    }
    resolveCommandOutput(ctx).log(`── 子代理任务详情 [${task.agentId}] ──`);
    resolveCommandOutput(ctx).log(`状态: ${task.status}`);
    resolveCommandOutput(ctx).log(`角色: ${task.role}`);
    resolveCommandOutput(ctx).log(`描述: ${task.description}`);
    resolveCommandOutput(ctx).log(`模型: ${task.modelId ?? '默认场景路由'}`);
    resolveCommandOutput(ctx).log(
      `深度: ${task.origin.depth} (父: ${task.origin.parentAgentId ?? '根会话'})`,
    );
    resolveCommandOutput(ctx).log(`根任务 ID: ${task.origin.rootTaskId}`);
    resolveCommandOutput(ctx).log(
      `来源会话 / 分支: ${task.origin.parentSessionId} / ${task.origin.originBranchId}`,
    );
    resolveCommandOutput(ctx).log(`创建时间: ${new Date(task.createdAt).toISOString()}`);
    if (task.startedAt)
      resolveCommandOutput(ctx).log(`启动时间: ${new Date(task.startedAt).toISOString()}`);
    if (task.finishedAt)
      resolveCommandOutput(ctx).log(`结束时间: ${new Date(task.finishedAt).toISOString()}`);
    if (task.summary) resolveCommandOutput(ctx).log(`结果摘要:\n${task.summary}`);
    if (task.error) resolveCommandOutput(ctx).log(`错误信息: ${task.error}`);
    return;
  }

  // 3. 取消任务: /agents cancel <id>
  if (sub === 'cancel') {
    if (!targetId) {
      resolveCommandOutput(ctx).log('用法: /agents cancel <agentId>');
      return;
    }
    await runtime.cancelTask(targetId, 'User cancelled via /agents cancel');
    resolveCommandOutput(ctx).log(`已成功请求取消子代理任务及其所有后代: ${targetId}`);
    return;
  }

  // 4. 收集结果: /agents collect <id>
  if (sub === 'collect') {
    if (!targetId) {
      resolveCommandOutput(ctx).log('用法: /agents collect <agentId>');
      return;
    }
    const task = runtime.getTask(targetId);
    if (!task) {
      resolveCommandOutput(ctx).error(`❌ 未找到指定的子代理任务: ${targetId}`);
      return;
    }
    // 优先检查来源分支，异分支绝对拒绝收集
    const store = ctx.controller?.handle.store;
    if (!store) {
      resolveCommandOutput(ctx).error('❌ 当前会话存储通道不可用，无法收集任务结果。');
      return;
    }
    const currentBranchId =
      'getActiveBranchId' in store && typeof store.getActiveBranchId === 'function'
        ? store.getActiveBranchId()
        : 'main';
    if (task.origin.originBranchId !== currentBranchId) {
      resolveCommandOutput(ctx).log(
        `⚠️ 该任务来源于分支 [${task.origin.originBranchId}]，当前活动分支为 [${currentBranchId}]。请先切换至来源分支再收集: /branch switch ${task.origin.originBranchId}`,
      );
      return;
    }

    if (
      task.status === 'running' ||
      task.status === 'preparing' ||
      task.status === 'waiting_children'
    ) {
      resolveCommandOutput(ctx).log(
        `⏳ 任务 ${targetId} 仍处于 ${task.status} 状态，尚未产生终态结果。`,
      );
      return;
    }

    const outbox = runtime.getOutbox();
    let notification = outbox.getPendingNotifications().find((n) => n.agentId === targetId);
    if (!notification) {
      notification = outbox.enqueueFromTask(task);
    }
    const inbox = new SessionInbox(store);
    const newlyConsumed = await inbox.consume(notification);
    outbox.acknowledge(notification.eventId);
    if (newlyConsumed) {
      await ctx.session.syncExternalHistory();
      resolveCommandOutput(ctx).log(
        `✅ 任务 ${targetId} 已在来源分支 [${currentBranchId}] 成功收集并持久化至历史。`,
      );
    } else {
      resolveCommandOutput(ctx).log(`ℹ️ 任务 ${targetId} 此前已完成收集落盘，无需重复消费。`);
    }
    return;
  }

  resolveCommandOutput(ctx).log(
    '用法: /agents [show <id> | cancel <id> | collect <id> | list | inspect <name> | import [harness/name]]',
  );
};
