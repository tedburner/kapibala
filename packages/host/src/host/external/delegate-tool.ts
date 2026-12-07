/**
 * @fileoverview 宿主桥接工具 `delegate_external`：把最小任务派发给外部代理并强制独立 Worktree。
 *
 * 硬约束：
 * - 首版不存在“只读免隔离”例外：每次派发都新建受管 Git Worktree，与本地父轮排他租约根完全正交；
 * - 非 Git 项目、未启用/不允许程序化派发的代理、同代理并发超过 1 都直接拒绝；
 * - 只回传脱敏终态摘要与改动行数，不回传外部会话全文，也不打包父会话历史；
 * - `antigravity` 由预设固化 `allowProgrammaticDispatch: false`，仅允许用户交互式使用。
 */

import { spawnSync } from 'node:child_process';
import {
  type ApprovalChannel,
  KapibalaError,
  type SessionWorktreeBinding,
  type Tool,
  defineTool,
} from '@kiturone/kapibala';
import type { ViewMessage } from '../../view-model/index.js';
import { redactCommonSecrets } from '../redaction.js';
import type { WorktreeService } from '../worktree/service.js';
import type { ExternalSessionService } from './service.js';

/** 工具输入；只接受单代理、单任务。 */
export interface DelegateExternalInput {
  harnessId: string;
  prompt: string;
  title?: string;
  modelId?: string;
  /** 可选墙钟超时秒数（默认 900 秒，范围 15..3600 秒），防止挂起的外部代理无限阻塞父轮。 */
  timeoutSeconds?: number;
}

/** 工具输出；摘要已截断为 4000 字符预览。 */
export interface DelegateExternalResult {
  harnessId: string;
  sessionId: string;
  status: string;
  worktree: { id: string; branch: string };
  summary: string;
  diff?: { additions: number; deletions: number; files: number; truncated: boolean };
  durationMs: number;
}

/** 构造依赖；`getExternal` 为惰性解析，允许会话先于外部服务创建。 */
export interface DelegateExternalDeps {
  getExternal: () => ExternalSessionService | undefined;
  worktrees: WorktreeService;
  /** 独立人工审批通道；缺省或代理仅提供长期授权选项时拒绝该外部动作。 */
  approvalChannel?: ApprovalChannel;
}

/** 单条摘要上限；设计规定的 4000 字符硬边界。 */
const MAX_SUMMARY_CHARS = 4000;
/** 外部派发默认墙钟超时（15 分钟）与上下界。 */
const DEFAULT_TIMEOUT_SECONDS = 900;
const MIN_TIMEOUT_SECONDS = 15;
const MAX_TIMEOUT_SECONDS = 3600;

/** 从终态快照提取最后一条助手文本并裁剪。 */
function extractSummary(messages: readonly ViewMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const text = message.blocks
      .filter((block) => block.kind === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text) return Array.from(redactCommonSecrets(text)).slice(0, MAX_SUMMARY_CHARS).join('');
  }
  return '';
}

/** 逐条转交外部审批；当前轮次结束或取消时打断挂起的终端输入，避免遗留提示。 */
function relayApprovals(
  external: ExternalSessionService,
  sessionId: string,
  worktree: SessionWorktreeBinding,
  harnessId: string,
  channel: ApprovalChannel | undefined,
  signal: AbortSignal | undefined,
): () => Promise<void> {
  const finished = new AbortController();
  const turnSignal = signal ? AbortSignal.any([signal, finished.signal]) : finished.signal;
  const pending = new Map<string, AbortController>();
  let chain = Promise.resolve();
  const unsubscribe = external.subscribeSession(sessionId, (snapshot) => {
    const current = new Set(snapshot.approvals.map((approval) => approval.approvalId));
    for (const [id, controller] of pending) {
      if (!current.has(id)) {
        controller.abort();
        pending.delete(id);
      }
    }
    for (const approval of snapshot.approvals) {
      if (pending.has(approval.approvalId)) continue;
      const controller = new AbortController();
      pending.set(approval.approvalId, controller);
      chain = chain
        .then(async () => {
          const approvalSignal = AbortSignal.any([turnSignal, controller.signal]);
          if (approvalSignal.aborted) return;
          const allowOnce = approval.options.find((option) => option.kind === 'allow_once');
          const choice =
            allowOnce && channel
              ? await channel
                  .requestApproval(
                    {
                      toolName: 'delegate_external_approval',
                      rootDir: worktree.worktreePath,
                      capabilities: ['external:call'],
                      input: {
                        harnessId,
                        action: approval.toolTitle,
                        target: approval.target,
                        warning: approval.warning,
                      },
                      sessionAllowed: false,
                    },
                    approvalSignal,
                  )
                  .catch(() => 'cancel' as const)
              : 'deny_once';
          if (approvalSignal.aborted) return;
          await external.approveSession({
            sessionId,
            approvalId: approval.approvalId,
            expectedWorkspaceRoot: worktree.projectRoot,
            ...(choice === 'allow_once' && allowOnce
              ? { optionId: allowOnce.optionId }
              : { cancel: true }),
          });
        })
        .catch(() => {});
    }
  });
  return async () => {
    unsubscribe();
    finished.abort();
    await chain;
  };
}

/** 判断项目根是否位于 Git 工作树内；非 Git 必须在创建 Worktree 前显式报错。 */
function isGitWorktree(projectRoot: string): boolean {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 10_000,
  });
  return result.status === 0;
}

/**
 * 创建 `delegate_external` 工具。
 *
 * `external:call` 由执行器逐次请求人工确认，Plan 模式由通用策略隐藏并拒绝。
 * 取消信号传入外部服务，分支名只使用代理身份以免把任务正文写进 Git 引用。
 */
export function createDelegateExternalTool(
  deps: DelegateExternalDeps,
): Tool<Record<string, unknown>, DelegateExternalResult> {
  const active = new Set<string>();
  return defineTool<Record<string, unknown>, DelegateExternalResult>({
    name: 'delegate_external',
    description:
      'Delegate a minimal task to an enabled external coding agent. Always creates an isolated Git worktree for this project; returns a redacted final summary and diff stats. Requires explicit human approval and is unavailable in Plan mode.',
    metadata: {
      source: 'builtin',
      permissions: ['agent:spawn', 'external:call'],
      dangerous: true,
      managesTimeout: true,
    },
    parameters: {
      type: 'object',
      properties: {
        harnessId: {
          type: 'string',
          description: 'External harness id, e.g. claude-code, codex, opencode.',
        },
        prompt: {
          type: 'string',
          description:
            'Minimal task prompt for the external agent. The parent conversation is not forwarded automatically.',
        },
        title: { type: 'string', description: 'Optional short session title.' },
        modelId: { type: 'string', description: 'Optional external model override.' },
        timeoutSeconds: {
          type: 'number',
          description: 'Optional wall-clock timeout in seconds (15-3600, default 900).',
        },
      },
      required: ['harnessId', 'prompt'],
    },
    async execute(raw, ctx) {
      ctx.signal?.throwIfAborted();
      const input = raw as unknown as DelegateExternalInput;
      const external = deps.getExternal();
      if (!external)
        throw new KapibalaError('External agent service is unavailable', {
          code: 'EXTERNAL_DISPATCH_UNAVAILABLE',
          safeMessage: '当前进程未启用外部代理服务',
        });
      const projectRoot = ctx.rootDir;
      const harness = external
        .listHarnesses()
        .harnesses.find((candidate) => candidate.id === input.harnessId);
      if (!harness || !harness.enabled || harness.allowProgrammaticDispatch === false)
        throw new KapibalaError(`Programmatic dispatch not allowed: ${input.harnessId}`, {
          code: 'EXTERNAL_DISPATCH_NOT_ALLOWED',
          safeMessage: `外部代理 ${input.harnessId} 未启用或不允许被程序化派发（antigravity 仅限交互式使用）`,
        });
      if (!isGitWorktree(projectRoot))
        throw new KapibalaError('delegate_external requires a Git worktree', {
          code: 'EXTERNAL_DISPATCH_NOT_GIT',
          safeMessage: '当前项目不是 Git 工作树，无法创建隔离 Worktree；请先在 Git 仓库内使用',
        });
      if (active.has(input.harnessId))
        throw new KapibalaError(`Harness ${input.harnessId} already has a running dispatch`, {
          code: 'EXTERNAL_DISPATCH_BUSY',
          safeMessage: `外部代理 ${input.harnessId} 已有进行中的派发，单代理并发上限为 1`,
        });

      active.add(input.harnessId);
      const startedAt = Date.now();
      let externalDispatchWorktreeId: string | undefined;
      let sessionOpened = false;
      try {
        await ctx.eventLogger?.recordAudit({
          level: 'info',
          domain: 'host.external',
          event: 'external.dispatch_started',
          sessionId: ctx.sessionId ?? 'anonymous',
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx.toolCallId ? { toolUseId: ctx.toolCallId } : {}),
          fields: { toolName: 'delegate_external', status: 'started' },
        });
        const worktree = await deps.worktrees.create({
          projectRoot,
          name: `delegate-${input.harnessId}`,
        });
        externalDispatchWorktreeId = worktree.binding.id;
        ctx.signal?.throwIfAborted();
        const timeoutSec =
          typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds)
            ? Math.min(
                MAX_TIMEOUT_SECONDS,
                Math.max(MIN_TIMEOUT_SECONDS, Math.floor(input.timeoutSeconds)),
              )
            : DEFAULT_TIMEOUT_SECONDS;
        const timeoutSignal = AbortSignal.timeout(timeoutSec * 1000);
        const dispatchSignal = ctx.signal
          ? AbortSignal.any([ctx.signal, timeoutSignal])
          : timeoutSignal;
        const snapshot = await external.startSession(
          {
            workspaceRoot: worktree.binding.projectRoot,
            projectRoot: worktree.binding.projectRoot,
            worktree: worktree.binding,
            harnessId: input.harnessId,
            prompt: input.prompt,
            ...(input.title ? { title: input.title } : {}),
            ...(input.modelId ? { modelId: input.modelId } : {}),
            beforePrompt: ({ session }) => {
              sessionOpened = true;
              return relayApprovals(
                external,
                session.id,
                worktree.binding,
                input.harnessId,
                deps.approvalChannel,
                dispatchSignal,
              );
            },
          },
          dispatchSignal,
        );
        sessionOpened = true;
        if (timeoutSignal.aborted && !ctx.signal?.aborted) {
          throw new KapibalaError('External delegation timed out', {
            code: 'EXTERNAL_DISPATCH_TIMEOUT',
            safeMessage: `外部委派超过 ${timeoutSec} 秒超时，已中止并保留受管工作树供核查`,
          });
        }
        if (ctx.signal?.aborted || snapshot.operation?.result === 'aborted') {
          throw new KapibalaError('External delegation was cancelled', {
            code: 'EXTERNAL_DISPATCH_ABORTED',
            safeMessage: '外部委派已取消，可从受管工作树查看已产生的变更',
          });
        }
        if (snapshot.session.status === 'failed' || snapshot.operation?.result === 'failed') {
          throw new KapibalaError('External delegation failed', {
            code: 'EXTERNAL_DISPATCH_FAILED',
            safeMessage: '外部委派失败，详情见外部会话',
          });
        }
        const diff = await deps.worktrees.diff(worktree.binding.id).catch(() => undefined);
        const result: DelegateExternalResult = {
          harnessId: input.harnessId,
          sessionId: snapshot.session.id,
          status: String(snapshot.session.status),
          worktree: { id: worktree.binding.id, branch: worktree.binding.branch },
          summary: extractSummary(snapshot.messages),
          ...(diff
            ? {
                diff: {
                  additions: diff.additions,
                  deletions: diff.deletions,
                  files: diff.files.length,
                  truncated: diff.truncated,
                },
              }
            : {}),
          durationMs: Date.now() - startedAt,
        };
        await ctx.eventLogger?.recordAudit({
          level: 'info',
          domain: 'host.external',
          event: 'external.dispatch_finished',
          sessionId: ctx.sessionId ?? 'anonymous',
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx.toolCallId ? { toolUseId: ctx.toolCallId } : {}),
          fields: { toolName: 'delegate_external', status: 'finished' },
        });
        return result;
      } catch (error) {
        // 只回滚尚未交给外部代理的工作树；非强制移除保留任何已存在的变更。
        if (!sessionOpened && externalDispatchWorktreeId) {
          await deps.worktrees.remove?.({ id: externalDispatchWorktreeId }).catch(() => {});
        }
        await ctx.eventLogger?.recordAudit({
          level: 'warn',
          domain: 'host.external',
          event: 'external.dispatch_finished',
          sessionId: ctx.sessionId ?? 'anonymous',
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx.toolCallId ? { toolUseId: ctx.toolCallId } : {}),
          fields: {
            toolName: 'delegate_external',
            status: 'failed',
            ...(externalDispatchWorktreeId ? { externalDispatchWorktreeId } : {}),
          },
        });
        throw error;
      } finally {
        active.delete(input.harnessId);
      }
    },
  });
}
