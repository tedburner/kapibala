import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { toNativePhysicalPath } from '@kiturone/kapibala';
import {
  type CommandContext,
  type CommandOutput,
  type SelectConfig,
  createDefaultCommandDispatcher,
} from '@kiturone/kapibala-cli/commands';
import { type LoadedSettings, loadSettings, redactText } from '@kiturone/kapibala-host/host';
import {
  EXPLICIT_SKILL_KICKOFF,
  importSkills,
  scanImportableSkills,
} from '@kiturone/kapibala-host/internal';
import { LIMITS, type Output, RESULTS, type RunReceipt } from '../../shared/contracts.js';
import type { DesktopHost } from '../desktop-host.js';
import type { Slot } from '../session-kernel/types.js';
import { DESKTOP_UNHANDLED_COMMANDS } from './host-utils.js';
import {
  closeIdleResourcesInWorktree,
  resolveVerifiedExecutionRoot,
} from './worktree-checkpoint-ops.js';

export async function branchConversationWithSummary(
  host: DesktopHost,
  workspaceId: string,
  conversationId: string,
  branchName?: string,
  baseRecordId?: string,
): Promise<Output<'session.branchWithSummary'>> {
  const ws = host.workspaces.get(workspaceId, true);
  const targetBranchId =
    branchName && /^[a-zA-Z0-9_-]+$/.test(branchName)
      ? branchName
      : `branch-${Date.now().toString(36)}`;
  const openSlot = host.kernel.findSlot(workspaceId, conversationId);
  if (openSlot) {
    host.kernel.runs.settleIfDone(openSlot);
    if (openSlot.cleanupFailed) throw new Error('SESSION_CLEANUP_FAILED');
    if (
      openSlot.closing ||
      openSlot.handle.isBusy() ||
      (openSlot.run && openSlot.run.phase !== 'idle')
    ) {
      throw new Error('SESSION_BUSY');
    }
    return await openSlot.handle.createBranchWithSummary(targetBranchId, {
      ...(baseRecordId ? { baseRecordId } : {}),
    });
  }
  const tempHandle = await host.assemble({
    projectRoot: ws.root,
    workspaceRoot: ws.root,
    checkpoints: host.checkpoints,
    worktrees: host.worktrees,
    executionCoordinator: host.executionCoordinator,
    observability: host.observability,
    blobStore: host.blobStore,
    process: 'agent-host',
    homeDirectory: host.workspaces.home,
    conversationId,
    approvalChannel: { requestApproval: async () => 'deny_once' },
    leaseCoordinator: host.kernel.leases,
    maxReadBytes: LIMITS.history,
  });
  try {
    return await tempHandle.createBranchWithSummary(targetBranchId, {
      ...(baseRecordId ? { baseRecordId } : {}),
    });
  } finally {
    await tempHandle.dispose();
  }
}

/** 斜杠命令执行：与 CLI 同一分发器；输出收集为 feedback，交互经对话框往返。 */
export async function command(
  host: DesktopHost,
  p: {
    workspaceId: string;
    sessionId: string;
    input: string;
  },
): Promise<Output<'run.command'>> {
  host.workspaces.get(p.workspaceId, true);
  const slot = host.kernel.slot(p);
  host.kernel.claimLocal(slot);
  const workspace = host.workspaces.get(p.workspaceId);
  const loaded: LoadedSettings = loadSettings({
    homeDir: host.workspaces.home,
    cwd: workspace.root,
    includeProject: workspace.trusted,
  });
  const feedback: string[] = [];
  // 斜杠命令取首个 token，裸退出别名（exit/quit）只匹配单词条：'exit now' 这类
  // 带空格的自然语言输入不是命令，必须继续交给模型处理。
  const trimmed = p.input.trim();
  const isCommand = trimmed.startsWith('/') || /^\S+$/.test(trimmed);
  const commandToken = isCommand
    ? trimmed.replace(/^\//, '').split(/\s+/)[0]?.toLowerCase()
    : undefined;
  const definition = commandToken ? getCommands(host).getDefinition(commandToken) : undefined;
  // getDefinition 已把别名归一到主名（quit → exit），未注册的输入交给 dispatcher 报未知命令。
  const unhandled = definition ? DESKTOP_UNHANDLED_COMMANDS.get(definition.name) : undefined;
  if (unhandled) {
    // 明确反馈而不是静默空操作：占位回调式的假成功会直接损害对命令系统的信任。
    feedback.push(unhandled);
    return { handled: true, feedback };
  }
  // /skill <名称> 无任务直发：与 CLI 同样使用宿主合成启动任务满足 core 的非空 userInput 约束，
  // 在此提前进入 start 收据管线，确保忙碌门禁与同步拒绝直接呈现为命令反馈。
  const skillOnly = /^\/skill\s+(\S+)\s*$/.exec(trimmed);
  const skillSubcommands = new Set(['import', 'install', 'update', 'uninstall']);
  if (skillOnly && !skillSubcommands.has(skillOnly[1].toLowerCase())) {
    const kickoff = EXPLICIT_SKILL_KICKOFF;
    try {
      await host.kernel.runs.start(
        {
          workspaceId: p.workspaceId,
          sessionId: p.sessionId,
          operationId: randomUUID(),
          input: kickoff,
        },
        (handle) => handle.runSkill(skillOnly[1], kickoff),
      );
    } catch (error) {
      feedback.push(`技能执行失败: ${(error as Error).message}`);
    }
    return { handled: true, feedback };
  }
  const handled = await getCommands(host).dispatch(
    p.input,
    commandContext(host, slot, feedback, loaded),
  );
  return { handled, feedback };
}

export function getCommands(host: DesktopHost) {
  if (!host.commandDispatcher) host.commandDispatcher = createDefaultCommandDispatcher();
  return host.commandDispatcher;
}

/**
 * 会话技能目录的有界投影，供 `/` 补全面板的技能组。
 * 过滤口径与 CLI 的 `/skill ` 名字补全一致（userInvocable 且 available 且未禁用）：
 * 面板据此承诺「当前会话现在就能跑」——运行时 registry 不含会话启动后新增或
 * 改变信任状态的技能，不会虚列。诊断、激活态与目录预算不进此面（仍走
 * session.inspect），description 截 256 字符并给 truncated 标志，防止超大
 * 技能目录撑爆 wire 载荷。
 */
export function skillCatalog(
  host: DesktopHost,
  p: { workspaceId: string; sessionId: string },
): Output<'run.skillCatalog'> {
  const slot = host.kernel.slot(p);
  const catalog = slot.handle.session.getSkills();
  const limit = 500;
  const filtered = catalog.skills.filter(
    (skill) => skill.userInvocable && skill.available && !skill.disabled,
  );
  const skills = filtered.slice(0, limit).map((skill) => ({
    name: skill.name,
    description:
      skill.description.length > 256 ? `${skill.description.slice(0, 256)}…` : skill.description,
    scope: skill.scope,
  }));
  return {
    installed: catalog.skills.length > 0,
    skills,
    truncated: filtered.length > limit,
  };
}

/**
 * 构造桌面侧 CommandContext：会话来自托管槽位，交互经对话框往返，输出进命令反馈。
 * question/select/readSecret 三个交互端口由对话框真实承接；依赖 CLI 宿主回调的
 * 命令（model/exit）已被 dispatch 前的门禁拦截，回调在此仅作兜底——若被绕过
 * 必须显式抛错，绝不静默空操作制造假成功。
 */
export function commandContext(
  host: DesktopHost,
  slot: Slot,
  feedback: string[],
  loaded: LoadedSettings,
): CommandContext {
  // 对话框往返交给内核统一挂起：与审批共用容量和失联清理，命令路径不再自建挂起表。
  const requestInteraction = (
    kind: 'question' | 'secret' | 'select',
    prompt: string,
    options?: { value: string; label: string }[],
  ) => host.kernel.interactions.requestInteraction(slot, kind, prompt, options);
  const output: CommandOutput = {
    log: (message) => feedback.push(message),
    error: (message) => feedback.push(message),
    write: (text) => feedback.push(text),
  };
  const workspace = host.workspaces.get(slot.scope.workspaceId);
  return {
    session: slot.handle.session,
    settings: loaded.settings,
    output,
    // 透传隔离 HOME、实际配置路径与项目根：命令介导的全局/项目写入（默认模型/路由/密钥/MCP/技能导入）
    // 必须落在当前工作区与 workspaces.home，settings 读取也要如实报告来源而不是「使用内置默认」。
    homeDir: host.workspaces.home,
    settingsPath: loaded.sourcePath,
    projectRoot: workspace.root,
    eventLogger: host.observability.logger,
    watches: {
      list: () => slot.handle.watches(),
      cancel: (watchId) => slot.handle.cancelWatch(watchId),
    },
    scanImportableSkills: (scope) =>
      scanImportableSkills({
        homeDir: host.workspaces.home,
        projectRoot: workspace.root,
        projectTrusted: workspace.trusted,
        settings: loadSettings({
          homeDir: host.workspaces.home,
          cwd: workspace.root,
          includeProject: workspace.trusted,
        }).settings,
        scope,
      }),
    importSkills: (request) =>
      importSkills({
        homeDir: host.workspaces.home,
        projectRoot: workspace.root,
        projectTrusted: workspace.trusted,
        settings: loadSettings({
          homeDir: host.workspaces.home,
          cwd: workspace.root,
          includeProject: workspace.trusted,
        }).settings,
        scope: request.scope,
        items: request.items,
        overwrite: request.overwrite,
      }),
    // 门禁外的兜底：正常路径不会到达（model/exit 已在 dispatch 前拦截）。
    onModelSwitched: () => {
      throw new Error('桌面端不支持会话内模型切换；请使用设置面板管理模型。');
    },
    onExit: async () => {
      throw new Error('桌面端没有退出命令；请直接关闭窗口或会话标签。');
    },
    isInputBusy: () => false,
    question: (prompt) => requestInteraction('question', prompt),
    readSecret: async (prompt) => (await requestInteraction('secret', prompt)) ?? '',
    select: async <T>(config: SelectConfig<T>) => {
      const reply = await requestInteraction(
        'select',
        config.message,
        config.options.map((option) => ({
          value: String(option.value),
          label: option.label,
        })),
      );
      if (reply === undefined) return null;
      const match = config.options.find((option) => String(option.value) === reply);
      return match ? match.value : null;
    },
    dispatcher: getCommands(host),
    external: host.external,
    checkpoints: host.checkpoints,
    worktrees: host.worktrees,
    executionRoot: (() => {
      const slotWt = slot.handle.worktree();
      return slotWt &&
        fs.existsSync(slotWt.worktreePath) &&
        host.worktrees.verifyLink(workspace.root, slotWt.worktreePath)
        ? toNativePhysicalPath(slotWt.worktreePath)
        : workspace.root;
    })(),
    onCheckpointRestored: () => {
      host.kernel.inspectionChanged(slot);
    },
    onBeforeRemoveWorktree: async (rec) => {
      await closeIdleResourcesInWorktree(host, workspace.id, workspace.root, rec.worktreePath);
    },
    runSkill: async (name, task) => {
      // 显式技能走与 run.start 相同的收据管线：忙碌反映、事件流、取消语义保持一致。
      // 必须 await：start 的同步门禁（忙碌/展示未就绪/限额）拒绝时要把失败
      // 交回 dispatcher 输出为命令反馈——fire-and-forget 会让失败静默消失，
      // 用户只会看到「什么都没发生」。
      await host.kernel.runs.start(
        {
          workspaceId: slot.scope.workspaceId,
          sessionId: slot.scope.sessionId,
          operationId: randomUUID(),
          input: task,
        },
        (handle) => handle.runSkill(name, task),
      );
    },
  };
}

export async function startWithOptionalRestore(
  host: DesktopHost,
  p: import('../../shared/contracts.js').Params<'run.start'>,
): Promise<RunReceipt> {
  // 本地发送即本地持有：命中远程独占会话时原子接管，沿用原槽位。
  const slot = host.kernel.slot(p);
  host.kernel.claimLocal(slot);
  const receipt = await host.kernel.runs.start(p);
  if (p.collaboration && slot.running) {
    const intent = p.collaboration;
    void slot.running.then(async () => {
      if (slot.run?.result !== 'completed') return;
      const targetKind = intent.targetKind ?? 'turn_delta';
      const latestCp =
        targetKind === 'turn_delta'
          ? (await slot.handle.checkpoints().catch(() => []))[0]
          : undefined;
      const assistantReply =
        targetKind === 'reply_advisory'
          ? host.collaboration.extractLastAssistantReply(slot.handle.snapshot().messages)
          : undefined;
      await host.collaboration
        .startReviewOrRecordFailure({
          workspaceId: p.workspaceId,
          sessionId: p.sessionId,
          isExternal: false,
          anchorTurnId: receipt.runId,
          reviewer: intent.reviewer,
          target:
            targetKind === 'commit' && intent.commitSha
              ? { kind: 'commit', commitSha: intent.commitSha }
              : targetKind === 'reply_advisory'
                ? {
                    kind: 'reply_advisory',
                    turnId: receipt.runId,
                    replyText: assistantReply ?? '',
                  }
                : targetKind === 'turn_delta'
                  ? {
                      kind: 'turn_delta',
                      turnId: receipt.runId,
                      ...(latestCp?.startTree ? { baselineTree: latestCp.startTree } : {}),
                      ...(latestCp?.endTree ? { snapshotTree: latestCp.endTree } : {}),
                    }
                  : { kind: 'uncommitted_changes' },
          taskSummary: p.input.slice(0, 2000),
          mode:
            intent.action === 'multi_review' ? 'fixed_snapshot_multi_review' : 'iterative_review',
          ...(intent.maxRounds !== undefined ? { maxRounds: intent.maxRounds } : {}),
          ...(intent.multiReviewCount !== undefined
            ? { multiReviewCount: intent.multiReviewCount }
            : {}),
          autoFix: intent.autoFix === true,
          ...(intent.requireChecksPassed !== undefined
            ? { requireChecksPassed: intent.requireChecksPassed }
            : {}),
        })
        .catch((err) => {
          host.observability.logger
            ?.record({
              level: 'warn',
              domain: 'host.collaboration',
              event: 'collaboration.review_started',
              sessionId: p.sessionId,
              fields: {
                status: 'failed',
                reason: err instanceof Error ? err.message.slice(0, 160) : 'auto_start_failed',
              },
            })
            .catch(() => {});
        });
    });
  }
  return receipt;
}

export async function regenerate(
  host: DesktopHost,
  p: import('../../shared/contracts.js').Params<'run.regenerate'>,
): Promise<RunReceipt> {
  host.kernel.claimLocal(host.kernel.slot(p));
  return host.kernel.runs.start({
    workspaceId: p.workspaceId,
    sessionId: p.sessionId,
    operationId: p.operationId ?? randomUUID(),
    input: p.input?.trim() || '<regenerate>',
    regenerate: true,
    ...(p.restoreFiles !== undefined ? { restoreFiles: p.restoreFiles } : {}),
    ...(p.force !== undefined ? { force: p.force } : {}),
    ...(p.targetMessageId !== undefined ? { targetMessageId: p.targetMessageId } : {}),
  });
}
