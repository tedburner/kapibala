import { randomUUID } from 'node:crypto';
import { createModelBinding, v0115HostApi } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

const { generateHandoffBriefing, parseHandoffInput } = v0115HostApi;

/**
 * `/handoff [--model <id>] [--worktree[=<branch>]] [--branch <branch>] [补充说明]`：
 * 将当前会话浓缩为 8 段自包含交接简报，并派发到全新独立会话继续执行。
 */
export const handoffCommand: CommandHandler = async (args, ctx) => {
  const raw = (args[0] ?? '').trim();
  const out = resolveCommandOutput(ctx);
  const parsed = parseHandoffInput(raw);
  if (parsed.flagError) {
    out.error(parsed.flagError);
    return;
  }

  const activeProfile =
    typeof ctx.session.getActiveProfile === 'function' ? ctx.session.getActiveProfile() : undefined;
  const targetModelId =
    parsed.modelId ??
    ctx.settings.modelRouting?.summary ??
    activeProfile?.id ??
    ctx.settings.defaultModel;
  const profile = ctx.settings.profiles.find((candidate) => candidate.id === targetModelId);
  if (parsed.modelId && !profile) {
    out.error(`未找到指定的交接模型 '${parsed.modelId}'，请先用 /model 检查已配置模型。`);
    return;
  }
  const binding = profile
    ? createModelBinding(profile, ctx.settings, {
        allowMissingCredentials: true,
        homeDir: ctx.homeDir,
        sessionId: ctx.session.conversationId,
        logger: ctx.eventLogger,
      })
    : undefined;
  const messages = ctx.controller
    ? await ctx.controller.handle.store.load()
    : ctx.session.getHistory();

  const result = await generateHandoffBriefing({
    provider: binding?.provider,
    profile: binding?.profile,
    messages,
    note: parsed.note,
    sourceSessionId: ctx.session.conversationId,
    worktree: parsed.worktree,
    logger: ctx.eventLogger,
  });

  if (parsed.externalHarnessId) {
    if (!ctx.external) {
      out.error('当前宿主未启用外部代理工作台，无法通过 --external 交接给外部代理。');
      return;
    }
    const baseRoot = ctx.projectRoot ?? ctx.session.workspaceRoot;
    let targetRoot = ctx.executionRoot ?? ctx.session.workspaceRoot;
    let allocatedWorktree:
      | Awaited<ReturnType<NonNullable<typeof ctx.worktrees>['create']>>
      | undefined;
    if (parsed.worktree) {
      if (!ctx.worktrees) {
        out.error('当前宿主未启用 Worktree 服务，无法为外部代理创建隔离工作树。');
        return;
      }
      allocatedWorktree = await ctx.worktrees.create({
        projectRoot: baseRoot,
        name: parsed.note || 'handoff',
        ...(parsed.branch ? { branch: parsed.branch } : {}),
      });
      targetRoot = allocatedWorktree.binding.worktreePath;
    }
    let opened: Awaited<ReturnType<typeof ctx.external.openSession>>;
    try {
      opened = await ctx.external.openSession({
        workspaceRoot: targetRoot,
        projectRoot: baseRoot,
        ...(allocatedWorktree ? { worktree: allocatedWorktree.binding } : {}),
        harnessId: parsed.externalHarnessId,
        title: `[Handoff] ${(parsed.note || '交接任务').slice(0, 48)}`,
        customTitle: true,
        requireIdleWorkspace: true,
        ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
      });
    } catch (error) {
      if (allocatedWorktree && ctx.worktrees) {
        await ctx.worktrees
          .remove({ id: allocatedWorktree.binding.id, force: true })
          .catch(() => {});
      }
      throw error;
    }
    // 立即返回不阻塞原会话，首轮交接简报在后台异步投递；投递失败时上报错误以便用户感知。
    void ctx.external
      .promptSession({ sessionId: opened.session.id, text: result.briefing })
      .catch((error) => {
        out.error(
          `外部代理会话 [${opened.session.id}] 投递交接简报失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    out.log(
      `已生成 8 段交接简报并派发至外部代理 '${parsed.externalHarnessId}' 会话 [${opened.session.id}]${allocatedWorktree ? `（Worktree: ${allocatedWorktree.binding.branch}）` : ''}，原会话已保留。`,
    );
    return;
  }

  if (ctx.runtime) {
    const stamp = randomUUID().slice(0, 8);
    const branchId = ctx.controller?.handle.store.getActiveBranchId?.() ?? 'main';
    const workspaceRoot = ctx.projectRoot ?? ctx.session.workspaceRoot;
    const runId = `cli-handoff-${stamp}`;
    if (parsed.worktree && parsed.branch && ctx.worktrees) {
      ctx.worktrees.registerSubagentBranchHint(runId, parsed.branch);
    }
    const receipt = await ctx.runtime.prepareSpawn(
      {
        leaseCoordinator: ctx.session.getLeaseCoordinator(),
        sessionId: ctx.session.conversationId,
        branchId,
        runId,
        toolCallId: runId,
        depth: 0,
        workspaceRoot,
        executionCwd: ctx.executionRoot ?? workspaceRoot,
      },
      {
        description: `[Handoff] ${(parsed.note || '交接任务').slice(0, 48)}`,
        prompt: result.briefing,
        role: 'implement',
        mode: 'detached',
        ...(parsed.worktree ? { isolation: 'worktree' as const } : {}),
        ...(parsed.modelId ? { modelOverride: parsed.modelId } : {}),
      },
    );
    await ctx.runtime.activateSpawn(receipt.agentId);
    out.log(
      `已生成 8 段交接简报并创建独立承接会话 [${receipt.agentId}]${parsed.worktree ? '（Worktree 隔离）' : ''}${result.usedFallback ? '（本地模板回退）' : ''}，原会话已保留。`,
    );
    return;
  }

  out.log(
    `\n=== 任务交接简报${result.usedFallback ? '（本地模板）' : ''} ===\n${result.briefing}\n`,
  );
};
