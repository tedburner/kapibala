import { ToolError } from '../../../errors/index.js';
import { defineTool } from '../index.js';
import {
  type AtomicEditOutput,
  executeAtomicEditTransaction,
  toAtomicEditExecutionResult,
} from './atomic-edit.js';

/** `multi_edit` 单条字符串替换项。 */
export interface MultiEditItem {
  readonly old_string: string;
  readonly new_string: string;
  readonly replace_all?: boolean;
}

/** `multi_edit` 入参契约（单次 `1..50` 处顺序编辑）。 */
export type MultiEditInput = {
  readonly path: string;
  readonly edits: readonly MultiEditItem[];
};

const MAX_MULTI_EDITS = 50;

/**
 * 内置单文件原子多处编辑工具 `multi_edit`。
 *
 * 前置约束与失败边界：
 * - 单次调用接受 `1..50` 条顺序替换，后一条编辑在前一条的内存结果之上继续匹配；
 * - 任一条编辑未命中、或 `replace_all !== true` 时命中超过 1 处，整批零落盘直接抛出 `ToolError`；
 * - 自动保持原文件 UTF-8 BOM 与 LF/CRLF 行尾风格，并使用函数式替换避免 `$&` / `$$` 模式污染。
 */
export const multiEditTool = defineTool({
  name: 'multi_edit',
  description:
    'Perform multiple sequential exact string replacements in a single file atomically. If any edit fails to match, none of the edits are written.',
  metadata: {
    source: 'builtin',
    permissions: ['fs:write'],
  },
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The path of the file to edit.',
      },
      edits: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_MULTI_EDITS,
        description: 'Ordered list of string replacements (1 to 50 edits) applied sequentially.',
        items: {
          type: 'object',
          properties: {
            old_string: {
              type: 'string',
              description: 'Exact non-empty snippet to find in the file.',
            },
            new_string: {
              type: 'string',
              description: 'Replacement string (must differ from old_string).',
            },
            replace_all: {
              type: 'boolean',
              description: 'Replace all occurrences of old_string when true (default false).',
            },
          },
          required: ['old_string', 'new_string'],
        },
      },
    },
    required: ['path', 'edits'],
  },
  validateInput(input: MultiEditInput) {
    if (!input || typeof input.path !== 'string' || !input.path.trim()) {
      return { valid: false, message: 'path must be a non-empty string' };
    }
    if (!Array.isArray(input.edits) || input.edits.length < 1) {
      return { valid: false, message: 'edits must contain at least 1 replacement item' };
    }
    if (input.edits.length > MAX_MULTI_EDITS) {
      return {
        valid: false,
        message: `edits exceeds maximum limit of ${MAX_MULTI_EDITS} items per call`,
      };
    }
    for (const [idx, item] of input.edits.entries()) {
      if (!item || typeof item.old_string !== 'string' || item.old_string.length === 0) {
        return { valid: false, message: `Edit #${idx + 1}: old_string must be a non-empty string` };
      }
      if (typeof item.new_string !== 'string') {
        return { valid: false, message: `Edit #${idx + 1}: new_string must be a string` };
      }
      if (item.old_string === item.new_string) {
        return {
          valid: false,
          message: `Edit #${idx + 1}: old_string and new_string must be different`,
        };
      }
    }
    return { valid: true };
  },
  toExecutionResult: toAtomicEditExecutionResult,
  async execute(input: MultiEditInput, ctx): Promise<AtomicEditOutput> {
    const validation = multiEditTool.validateInput?.(input);
    if (validation && !validation.valid) {
      throw new ToolError(validation.message ?? 'Invalid multi_edit input');
    }

    return executeAtomicEditTransaction(
      [
        {
          kind: 'update',
          path: input.path,
          transform: (initialBody) => {
            let content = initialBody;
            for (const [idx, edit] of input.edits.entries()) {
              const target = edit.old_string.replace(/\r\n/g, '\n');
              const replacement = edit.new_string.replace(/\r\n/g, '\n');
              if (!content.includes(target)) {
                throw new ToolError(
                  `Edit #${idx + 1} failed: old_string not found in ${input.path}. Read the file first and verify exact context.`,
                );
              }
              const occurrences = content.split(target).length - 1;
              if (occurrences > 1 && edit.replace_all !== true) {
                throw new ToolError(
                  `Edit #${idx + 1} failed: old_string occurs ${occurrences} times in ${input.path}. Provide more surrounding context or set replace_all: true.`,
                );
              }
              if (edit.replace_all === true) {
                content = content.split(target).join(replacement);
              } else {
                content = content.replace(target, () => replacement);
              }
            }
            return content;
          },
        },
      ],
      ctx,
    );
  },
});
