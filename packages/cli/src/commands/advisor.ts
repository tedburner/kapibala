import { randomUUID } from 'node:crypto';
import { v0115HostApi } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

const { buildAdvisorBriefing, parseAdvisorInput, pickAdvisorProfile, runAdvisor } = v0115HostApi;

/**
 * `/advisor [--model <id>] [--keep] <question>`：拉起只读顾问提供异构二意见。
 *
 * 边界：默认单次只读返回结论；传入 `--keep` 且宿主支持 `runtime.spawn` 时派生可续聊只读委派会话。
 */
export const advisorCommand: CommandHandler = async (args, ctx) => {
  const raw = (args[0] ?? '').trim();
  const out = resolveCommandOutput(ctx);
  const parsed = parseAdvisorInput(raw);
  if (parsed.flagError) {
    out.error(parsed.flagError);
    return;
  }
  if (!parsed.question) {
    out.log('用法: /advisor [--model <id>] [--external <harness>] [--keep] <需要评审的问题>');
    return;
  }

  const activeProfile =
    typeof ctx.session.getActiveProfile === 'function' ? ctx.session.getActiveProfile() : undefined;
  const activeModelId = activeProfile?.id;
  const currentProfile = activeModelId
    ? ctx.settings.profiles.find((candidate) => candidate.id === activeModelId)
    : ctx.settings.profiles.find((candidate) => candidate.id === ctx.settings.defaultModel);
  if (!currentProfile) {
    out.error(
      activeModelId
        ? `当前活跃模型 '${activeModelId}' 未在模型配置中找到，为避免误判异构厂商，已中止启动顾问。`
        : '当前未找到可用模型配置，无法启动顾问。',
    );
    return;
  }

  const messages = ctx.controller
    ? await ctx.controller.handle.store.load()
    : ctx.session.getHistory();
  if (parsed.externalHarnessId) {
    if (!ctx.external) {
      out.error('当前宿主未启用外部代理工作台，无法通过 --external 启动外部顾问。');
      return;
    }
    const briefing = buildAdvisorBriefing(parsed.question, messages);
    // 强制以只读 plan 模式启动外部代理；不支持 plan 只读模式的外部代理将被 fail-closed 拒绝，防止越权写盘。
    const opened = await ctx.external.startSession({
      workspaceRoot: ctx.executionRoot ?? ctx.session.workspaceRoot,
      projectRoot: ctx.projectRoot ?? ctx.session.workspaceRoot,
      harnessId: parsed.externalHarnessId,
      prompt: briefing,
      title: `[Advisor] ${parsed.question.slice(0, 48)}`,
      modeId: 'plan',
      ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
    });
    out.log(
      `已通过外部代理 '${parsed.externalHarnessId}'（plan 只读模式）启动顾问会话 [${opened.session.id}]，可通过 /external show ${opened.session.id} 查看。`,
    );
    return;
  }
  if (parsed.keep && ctx.runtime) {
    const picked = pickAdvisorProfile(ctx.settings, currentProfile, parsed.modelId, ctx.homeDir);
    const briefing = buildAdvisorBriefing(parsed.question, messages);
    const stamp = randomUUID().slice(0, 8);
    const branchId = ctx.controller?.handle.store.getActiveBranchId?.() ?? 'main';
    const workspaceRoot = ctx.session.workspaceRoot;
    const receipt = await ctx.runtime.prepareSpawn(
      {
        leaseCoordinator: ctx.session.getLeaseCoordinator(),
        sessionId: ctx.session.conversationId,
        branchId,
        runId: `cli-advisor-${stamp}`,
        toolCallId: `cli-advisor-${stamp}`,
        depth: 0,
        workspaceRoot,
        executionCwd: ctx.executionRoot ?? workspaceRoot,
      },
      {
        description: `[Advisor] ${parsed.question.slice(0, 48)}`,
        prompt: briefing,
        role: 'advisor',
        mode: 'detached',
        modelOverride: picked.profile.id,
      },
    );
    await ctx.runtime.activateSpawn(receipt.agentId);
    if (ctx.eventLogger) {
      await ctx.eventLogger.recordAudit({
        level: 'info',
        event: 'collaboration.advisor_started',
        domain: 'host.collaboration',
        sessionId: ctx.session.conversationId ?? 'unknown',
        fields: {
          collabKind: 'advisor',
          modelId: currentProfile.id,
          targetModelId: picked.profile.id,
          keepSession: true,
        },
      });
    }
    out.log(
      `已创建持久只读顾问会话 [${receipt.agentId}]（模型: ${picked.profile.id}${picked.crossVendor ? ' · 异构厂商' : ''}），可通过 /delegations 查看与续聊。`,
    );
    return;
  }

  if (parsed.keep && !ctx.runtime) {
    out.log('提示：当前宿主未启用后台委派运行时，--keep 已降级为单次只读顾问分析。');
  }

  const result = await runAdvisor({
    settings: ctx.settings,
    currentProfile,
    messages,
    question: parsed.question,
    requestedModelId: parsed.modelId,
    homeDir: ctx.homeDir,
    keep: false,
    logger: ctx.eventLogger,
    sessionId: ctx.session.conversationId,
  });

  out.log(
    `\n[只读顾问 · ${result.modelId}${result.crossVendor ? ' · 异构视角' : ''} · ${result.durationMs}ms]\n${result.advice}\n`,
  );
};
