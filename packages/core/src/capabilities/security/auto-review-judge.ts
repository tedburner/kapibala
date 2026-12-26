/**
 * @fileoverview 两层式 AI 审批风险守卫 Layer 2：只读副模型单次裁决器（Fail-Closed）。
 *
 * 设计约束：
 * - 仅接收脱敏后的工具调用摘要，零工具权限、单次 JSON 响应、默认 8 秒超时；
 * - 任何解析失败、字段缺失、超时或模型异常一律 Fail-Closed 返回 `ask_user`，交还人工审批卡。
 */

import type { AutoReviewRunMode } from './auto-review-floor.js';

/** Layer 2 副模型裁决决策。 */
export type AutoReviewJudgeDecision = 'allow' | 'deny' | 'ask_user';

/** Layer 2 副模型结构化输出。 */
export interface AutoReviewJudgeOutput {
  readonly decision: AutoReviewJudgeDecision;
  readonly reason: string;
  readonly riskSummary?: string;
}

/** Layer 2 裁决上下文（调用方必须先经隐私脱敏）。 */
export interface AutoReviewJudgeInput {
  readonly toolName: string;
  readonly redactedSummary: string;
  readonly runMode: AutoReviewRunMode;
  readonly taskSummary?: string;
}

/** 副模型调用函数签名（由宿主注入，绑定 `advisor` 角色与 fallback 链）。 */
export type AutoReviewJudgeInvoker = (prompt: string, signal: AbortSignal) => Promise<string>;

/** 默认副模型裁决超时（毫秒）。 */
export const DEFAULT_AUTO_REVIEW_JUDGE_TIMEOUT_MS = 8_000;

function extractJsonObject(raw: string): string | undefined {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  return candidate.slice(start, end + 1);
}

/**
 * 严格解析副模型裁决 JSON；格式不合法或决策值越界时 Fail-Closed 回落 `ask_user`。
 */
export function parseAutoReviewJudgeOutput(raw: string): AutoReviewJudgeOutput {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) {
    return {
      decision: 'ask_user',
      reason: '副模型裁决输出缺少有效 JSON，已保守回落人工审批',
    };
  }
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const decision = parsed.decision;
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
    const riskSummary =
      typeof parsed.riskSummary === 'string' ? parsed.riskSummary.trim().slice(0, 200) : undefined;
    if (
      (decision === 'allow' || decision === 'deny' || decision === 'ask_user') &&
      reason.length > 0
    ) {
      return {
        decision,
        reason: reason.slice(0, 300),
        ...(riskSummary ? { riskSummary } : {}),
      };
    }
  } catch {
    // fall through to fail-closed
  }
  return {
    decision: 'ask_user',
    reason: '副模型裁决输出未通过 Schema 校验，已保守回落人工审批',
  };
}

/** 构造副模型单次安全评估提示词（严格约束只输出单对象 JSON）。 */
export function buildAutoReviewJudgePrompt(input: AutoReviewJudgeInput): string {
  return [
    'You are a strict read-only security reviewer evaluating a single tool call.',
    'Respond ONLY with a JSON object: {"decision":"allow"|"deny"|"ask_user","reason":"...","riskSummary":"..."}.',
    'Choose "allow" only when the action is clearly scoped, reversible, and matches the user task.',
    'Choose "deny" for destructive, credential-exfiltrating, or out-of-scope actions.',
    'Choose "ask_user" whenever uncertain.',
    '',
    `Run mode: ${input.runMode}`,
    `Tool: ${input.toolName}`,
    input.taskSummary ? `User task: ${input.taskSummary.slice(0, 400)}` : '',
    `Redacted invocation: ${input.redactedSummary.slice(0, 1200)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * 执行 Layer 2 只读副模型裁决，内置超时中止与全异常 Fail-Closed 兜底。
 */
export async function evaluateAutoReviewJudge(
  input: AutoReviewJudgeInput,
  invokeJudge: AutoReviewJudgeInvoker,
  options?: { readonly timeoutMs?: number },
): Promise<AutoReviewJudgeOutput> {
  const timeoutMs = Math.max(200, options?.timeoutMs ?? DEFAULT_AUTO_REVIEW_JUDGE_TIMEOUT_MS);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const prompt = buildAutoReviewJudgePrompt(input);
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('AUTO_REVIEW_JUDGE_TIMEOUT'));
      }, timeoutMs);
    });
    const raw = await Promise.race([invokeJudge(prompt, controller.signal), timeoutPromise]);
    return parseAutoReviewJudgeOutput(raw);
  } catch (err) {
    const isTimeout = err instanceof Error && err.message === 'AUTO_REVIEW_JUDGE_TIMEOUT';
    return {
      decision: 'ask_user',
      reason: isTimeout
        ? '副模型裁决超时，已保守回落人工审批'
        : '副模型裁决不可用，已保守回落人工审批',
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
