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
import { KapibalaError, type Tool, defineTool } from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import type { WorktreeService } from '../worktree/service.js';
import type { ExternalSessionService } from './service.js';

/** 工具输入；只接受单代理、单任务。 */
export interface DelegateExternalInput {
  harnessId: string;
  prompt: string;
  title?: string;
  modelId?: string;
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
}

/** 单条摘要上限；设计规定的 4000 字符硬边界。 */
const MAX_SUMMARY_CHARS = 4000;

/** 从终态快照提取最后一条助手文本并裁剪。 */
function extractSummary(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const text = blocks
      .filter(
        (block): block is { type: 'text'; text: string } =>
          Boolean(block) &&
          typeof block === 'object' &&
          (block as { type?: unknown }).type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string',
      )
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text) return Array.from(redactCommonSecrets(text)).slice(0, MAX_SUMMARY_CHARS).join('');
  }
  return '';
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
        const snapshot = await external.startSession(
          {
            workspaceRoot: projectRoot,
            projectRoot,
            worktree: worktree.binding,
            harnessId: input.harnessId,
            prompt: input.prompt,
            ...(input.title ? { title: input.title } : {}),
            ...(input.modelId ? { modelId: input.modelId } : {}),
          },
          ctx.signal,
        );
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
