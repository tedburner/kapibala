import { extractPatchTargetPaths } from '@kiturone/kapibala';
import { redactText, sanitizeDisplayText } from './redaction.js';

/** 工具目标与结果预览的字符上限；预览不能占满单帧预算，也不冒充完整结果。 */
export const MAX_TOOL_TARGET_LENGTH = 2_000;
export const MAX_TOOL_RESULT_LENGTH = 4_000;

/** 只读取可以安全概括调用目标的字段，不序列化整个工具输入。 */
const TARGET_FIELDS = [
  'path',
  'file',
  'file_path',
  'command',
  'query',
  'url',
  'pattern',
  'name',
  'target',
] as const;

function clean(
  value: string,
  redact: ((text: string) => string) | undefined,
  maximum: number,
): string | undefined {
  return sanitizeDisplayText(redact ? redact(value) : redactText(value, []), maximum);
}

/** 把工具输入概括为单行目标；未知工具退化为工具名，不能回显完整参数。 */
export function summarizeToolTarget(
  name: string,
  input: Record<string, unknown>,
  redact?: (text: string) => string,
): string {
  if (name === 'apply_patch' && typeof input.patch === 'string') {
    const paths = extractPatchTargetPaths(input.patch);
    if (paths.length > 0) {
      const joined = paths.length === 1 ? paths[0]! : `${paths[0]} 等 ${paths.length} 个文件`;
      const summary = clean(joined, redact, MAX_TOOL_TARGET_LENGTH);
      if (summary) return summary;
    }
  }
  if (name === 'web_fetch' && typeof input.url === 'string') {
    let rawUrl = input.url.trim();
    try {
      const parsed = new URL(rawUrl);
      rawUrl = `${parsed.origin}${parsed.pathname}`;
    } catch {
      rawUrl = rawUrl.split(/[?#]/)[0] ?? '';
    }
    const summary = clean(rawUrl, redact, MAX_TOOL_TARGET_LENGTH);
    if (summary) return summary;
  }
  if (name === 'ask_question' && Array.isArray(input.questions) && input.questions.length > 0) {
    const first = input.questions[0];
    if (first && typeof first === 'object') {
      const header = (first as Record<string, unknown>).header;
      const question = (first as Record<string, unknown>).question;
      const rawLabel =
        (typeof header === 'string' && header.trim()) ||
        (typeof question === 'string' && question.trim()) ||
        '';
      if (rawLabel) {
        const suffix = input.questions.length > 1 ? `（共 ${input.questions.length} 题）` : '';
        const summary = clean(`${rawLabel}${suffix}`, redact, MAX_TOOL_TARGET_LENGTH);
        if (summary) return summary;
      }
    }
  }
  for (const field of TARGET_FIELDS) {
    const value = input[field];
    if (typeof value !== 'string' || !value.trim()) continue;
    const summary = clean(value, redact, MAX_TOOL_TARGET_LENGTH);
    if (summary) return summary;
  }
  return clean(name, redact, MAX_TOOL_TARGET_LENGTH) ?? '工具调用';
}

/** 返回脱敏、单行化的结果预览；truncated 只表示原始结果超过预览上限。 */
export function previewToolResult(
  value: string,
  redact?: (text: string) => string,
): { result: string; truncated: boolean } {
  const redacted = redact ? redact(value) : redactText(value, []);
  return {
    result:
      sanitizeDisplayText(redacted.slice(0, MAX_TOOL_RESULT_LENGTH), MAX_TOOL_RESULT_LENGTH) ?? '',
    truncated: redacted.length > MAX_TOOL_RESULT_LENGTH,
  };
}
