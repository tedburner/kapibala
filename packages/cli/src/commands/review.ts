/**
 * @fileoverview `/review` 斜杠命令：发起受限隔离多 Agent 代码审查（支持未提交变更、指定提交与方案评审）。
 *
 * 边界：
 * - 空闲态默认必须显式选择范围（缺省按 `uncommitted_changes`），严禁臆测本轮归属；
 * - 审查者仅限已通过 M0 无工具隔离门禁的 `claude-cli` 预设，不静默降级为同名原生模型。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeProjectKey } from '@kiturone/kapibala';
import { type CollaborationTarget, v0116HostApi } from '@kiturone/kapibala-host';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandDefinition } from './catalog.js';
import type { CommandHandler } from './dispatcher.js';

const { CollaborationReviewService, probeClaudeRestrictedReview, runClaudeRestrictedReview } =
  v0116HostApi;

/** `/review` 解析结果。 */
export interface ParsedReviewCommandArgs {
  readonly reviewerId: string;
  readonly targetKind: 'uncommitted_changes' | 'commit' | 'reply_advisory';
  readonly commitSha?: string;
  readonly maxRounds: number;
  readonly autoFix: boolean;
  readonly taskSummary: string;
  readonly flagError?: string;
}

/** 解析 `/review [--reviewer <id>] [--scope uncommitted|commit:<sha>|advisory] [--rounds <1-3>] [--auto-fix] [说明]`。 */
export function parseReviewCommandArgs(rawTail: string): ParsedReviewCommandArgs {
  const tokens = rawTail.trim() ? rawTail.trim().split(/\s+/) : [];
  let reviewerId = 'claude-code';
  let targetKind: 'uncommitted_changes' | 'commit' | 'reply_advisory' = 'uncommitted_changes';
  let commitSha: string | undefined;
  let maxRounds = 1;
  const autoFix = false;
  const rest: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '--reviewer') {
      const next = tokens[i + 1];
      if (!next || next.startsWith('--')) {
        return {
          reviewerId,
          targetKind,
          maxRounds,
          autoFix,
          taskSummary: '',
          flagError: '选项 --reviewer 必须指定审查者 ID（如 claude-code）',
        };
      }
      reviewerId = next;
      i++;
      continue;
    }
    if (token === '--scope') {
      const next = tokens[i + 1];
      if (!next || next.startsWith('--')) {
        return {
          reviewerId,
          targetKind,
          maxRounds,
          autoFix,
          taskSummary: '',
          flagError: '选项 --scope 仅支持 uncommitted、commit:<sha> 或 advisory',
        };
      }
      if (next === 'uncommitted' || next === 'uncommitted_changes') {
        targetKind = 'uncommitted_changes';
      } else if (next === 'advisory' || next === 'reply_advisory') {
        targetKind = 'reply_advisory';
      } else if (next.startsWith('commit:') && next.length > 'commit:'.length) {
        targetKind = 'commit';
        commitSha = next.slice('commit:'.length).trim();
      } else {
        return {
          reviewerId,
          targetKind,
          maxRounds,
          autoFix,
          taskSummary: '',
          flagError: `不支持的审查范围 '${next}'，请使用 uncommitted、commit:<sha> 或 advisory`,
        };
      }
      i++;
      continue;
    }
    if (token === '--rounds') {
      const next = tokens[i + 1];
      const n = Number(next);
      if (!next || !Number.isInteger(n) || n < 1 || n > 3) {
        return {
          reviewerId,
          targetKind,
          maxRounds,
          autoFix,
          taskSummary: '',
          flagError: '选项 --rounds 必须是 1 至 3 之间的整数',
        };
      }
      maxRounds = n;
      i++;
      continue;
    }
    if (token === '--auto-fix') {
      return {
        reviewerId,
        targetKind,
        maxRounds,
        autoFix: false,
        taskSummary: '',
        flagError: 'CLI /review 暂不支持 --auto-fix 自动回传修复，请在桌面端发起或人工回传修复。',
      };
    }
    if (token.startsWith('--')) {
      return {
        reviewerId,
        targetKind,
        maxRounds,
        autoFix,
        taskSummary: '',
        flagError: `未知选项 ${token}；支持 --reviewer、--scope、--rounds`,
      };
    }
    rest.push(token);
  }
  return {
    reviewerId,
    targetKind,
    ...(commitSha ? { commitSha } : {}),
    maxRounds,
    autoFix,
    taskSummary: rest.join(' ').trim() || '请对目标变更执行受限隔离代码审查并输出结构化报告。',
  };
}

/** `/review` 静态命令定义，注册到全局命令目录与补全面板。 */
export const REVIEW_COMMAND_DEFINITION: CommandDefinition = {
  name: 'review',
  interactionLevel: 'none',
  rawTail: true,
  usage:
    '/review [--reviewer <id>] [--scope uncommitted|commit:<sha>|advisory] [--rounds <1-3>] [--auto-fix] [任务说明]',
  description: '使用受限无工具隔离审查者对未提交变更、指定提交或最近回复发起结构化多轮审查',
  group: 'session',
  mutates: (args) => parseReviewCommandArgs(args[0] ?? '').autoFix,
  validate: (args) => parseReviewCommandArgs(args[0] ?? '').flagError,
};

/** `/review` 命令处理器：复用 `CollaborationReviewService` 与 `runClaudeRestrictedReview`。 */
export const reviewCommand: CommandHandler = async (args, ctx) => {
  const out = resolveCommandOutput(ctx);
  const parsed = parseReviewCommandArgs(args[0] ?? '');
  if (parsed.flagError) {
    out.error(parsed.flagError);
    return;
  }
  if (!ctx.external) {
    out.error('当前运行环境未挂载外部代理服务，无法发起受限隔离审查。');
    return;
  }
  const harnesses = ctx.external.listHarnesses().harnesses;
  const targetHarness = harnesses.find((h) => h.id === parsed.reviewerId);
  if (!targetHarness || !targetHarness.enabled || !targetHarness.restrictedReview) {
    out.error(
      targetHarness?.restrictedReviewReason ??
        `审查者 '${parsed.reviewerId}' 未启用或未通过无工具受限隔离门禁，已拒绝静默降级。`,
    );
    return;
  }

  const reviewDef = {
    id: targetHarness.id,
    name: targetHarness.name,
    transport: targetHarness.transport,
    command: targetHarness.command,
    args: targetHarness.args,
    envFrom: targetHarness.envFrom,
    enabled: targetHarness.enabled,
  };
  const probe = await probeClaudeRestrictedReview({
    def: reviewDef,
  });
  if (!probe.restrictedReview) {
    out.error(`受限审查预检未通过：${probe.reason ?? 'Claude CLI 不可用或未登录'}`);
    return;
  }

  const projectRoot = ctx.projectRoot ?? process.cwd();
  const homeDir = os.homedir();
  const physicalRoot = (() => {
    try {
      return fs.realpathSync.native(path.resolve(projectRoot));
    } catch {
      return path.resolve(projectRoot);
    }
  })();
  const projectKey = computeProjectKey(physicalRoot);
  const execHash = createHash('sha256').update(physicalRoot).digest('hex').slice(0, 16);
  const sideGitDir = path.join(homeDir, '.kapibala', 'checkpoints', projectKey, execHash, 'git');
  const sessionId = ctx.controller?.handle.conversationId ?? 'cli-session';
  const knownSecrets = v0116HostApi.collectDualProjectSecrets({
    currentProjectRoot: physicalRoot,
    homeDir,
  });

  let target: CollaborationTarget;
  if (parsed.targetKind === 'commit' && parsed.commitSha) {
    target = { kind: 'commit', commitSha: parsed.commitSha };
  } else if (parsed.targetKind === 'reply_advisory') {
    const history = ctx.controller
      ? await ctx.controller.handle.store.load()
      : ctx.session.getHistory();
    const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant');
    const replyText = lastAssistant
      ? lastAssistant.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
      : '';
    if (!replyText.trim()) {
      out.error('当前会话尚无可评审的助手回复。');
      return;
    }
    target = { kind: 'reply_advisory', replyText };
  } else {
    target = { kind: 'uncommitted_changes' };
  }

  await ctx.external.reclaimIdleSlotForReview().catch(() => {});
  let activeRunId: string | undefined;
  const service = new CollaborationReviewService({
    homeDir,
    onUpdate: (ev) => {
      activeRunId = ev.runId;
    },
    runReviewer: async (req) => {
      const res = await runClaudeRestrictedReview({
        def: reviewDef,
        prompt: req.prompt,
        signal: req.signal,
      });
      if (res.status === 'sandbox_violation') {
        return {
          status: 'sandbox_violation',
          reason: res.reason,
          durationMs: res.durationMs,
        };
      }
      if (res.status === 'timeout') {
        return { status: 'timeout', durationMs: res.durationMs };
      }
      if (res.status !== 'completed') {
        return {
          status: 'failed',
          reason: res.reason ?? '受限审查进程执行失败',
          durationMs: res.durationMs,
        };
      }
      return { status: 'completed', rawOutput: res.rawText, durationMs: res.durationMs };
    },
  });

  out.log(`正在由 ${targetHarness.name}（受限无工具隔离）发起代码审查...`);
  const onSigint = () => {
    if (activeRunId) void service.cancelRun(projectKey, activeRunId).catch(() => {});
  };
  process.once('SIGINT', onSigint);
  try {
    const run = await service.startRun({
      projectKey,
      sessionId,
      projectRoot: physicalRoot,
      executionRoot: physicalRoot,
      sideGitDir,
      executor: { kind: 'native', id: 'cli', label: 'CLI' },
      reviewer: { kind: 'external', id: targetHarness.id, label: targetHarness.name },
      target,
      taskSummary: parsed.taskSummary,
      maxRounds: parsed.maxRounds,
      autoFix: false,
      knownSecrets,
    });
    const latestRound = run.rounds[run.rounds.length - 1];
    out.log(
      `审查完成 [runId=${run.runId}] 状态=${run.status} 结论=${latestRound?.verdict ?? 'unknown'} 问题数=${run.findings.length}（阻塞=${latestRound?.openBlockingCount ?? 0}）`,
    );
    for (const finding of run.findings.slice(0, 10)) {
      const loc = finding.lineRange
        ? `${finding.path}:L${finding.lineRange.start}-L${finding.lineRange.end}`
        : finding.path || '(general)';
      out.log(`  - [${finding.severity}] ${finding.title} (${loc})`);
    }
  } catch (error) {
    out.error(error instanceof Error ? error.message : String(error));
  } finally {
    process.off('SIGINT', onSigint);
  }
};
