import { ToolError } from '../../../errors/index.js';
import { defineTool } from '../index.js';
import {
  type AtomicEditOutput,
  type AtomicFileOperation,
  executeAtomicEditTransaction,
  toAtomicEditExecutionResult,
} from './atomic-edit.js';

/** V4A 补丁单行类型：`context` 为上下文基准行，`remove` 为删除行，`add` 为新增行。 */
export interface PatchHunkLine {
  readonly kind: 'context' | 'remove' | 'add';
  readonly text: string;
}

/** V4A `*** Update File:` 内的单个 `@@` 变更块。 */
export interface PatchUpdateHunk {
  readonly changeContext?: string;
  readonly lines: readonly PatchHunkLine[];
  readonly isEndOfFile: boolean;
}

/** 解析后的 V4A 补丁文件级动作联合。 */
export type ParsedPatchAction =
  | {
      readonly kind: 'add';
      readonly path: string;
      readonly content: string;
    }
  | {
      readonly kind: 'delete';
      readonly path: string;
    }
  | {
      readonly kind: 'update';
      readonly path: string;
      readonly moveToPath?: string;
      readonly hunks: readonly PatchUpdateHunk[];
    };

/**
 * 将弯引号、排版破折号与不间断/全角空白归一化为 ASCII，供 `seekSequence` 第 4 级兜底匹配使用。
 *
 * 设计取舍：仅用于匹配定位判断，未改动的上下文行在回写时仍保留源文件原始字符，避免污染既有排版。
 */
export function normalizeUnicodeForSeek(text: string): string {
  return text
    .trim()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
}

/**
 * 四级递进模糊行序列定位器（对标 Codex `seek_sequence.rs`）：
 * 1. 精确全等匹配；
 * 2. 忽略行尾空白（`trimEnd`）；
 * 3. 忽略首尾缩进与空白（`trim`）；
 * 4. Unicode 弯引号、长短破折号及特殊空白字符归一化后匹配。
 *
 * 当 `eof === true`（补丁块声明了 `*** End of File`）时，每一级均优先尝试锚定文件末尾位置。
 * 未命中时返回 `-1`，由调用方中止整批原子事务。
 */
export function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof: boolean,
): number {
  if (pattern.length === 0) {
    return eof ? lines.length : Math.min(Math.max(0, start), lines.length);
  }
  if (pattern.length > lines.length) {
    return -1;
  }

  const clampedStart = Math.max(0, start);
  const maxStart = lines.length - pattern.length;
  if (clampedStart > maxStart) {
    return -1;
  }

  const passes: ReadonlyArray<(line: string) => string> = [
    (s) => s,
    (s) => s.trimEnd(),
    (s) => s.trim(),
    normalizeUnicodeForSeek,
  ];

  const matchesAt = (pos: number, transform: (s: string) => string): boolean => {
    if (pos < 0 || pos > maxStart) return false;
    for (let i = 0; i < pattern.length; i++) {
      if (transform(lines[pos + i]!) !== transform(pattern[i]!)) {
        return false;
      }
    }
    return true;
  };

  for (const transform of passes) {
    if (eof && maxStart >= clampedStart && matchesAt(maxStart, transform)) {
      return maxStart;
    }
    for (let pos = clampedStart; pos <= maxStart; pos++) {
      if (matchesAt(pos, transform)) {
        return pos;
      }
    }
  }

  return -1;
}

const ADD_PREFIX = '*** Add File:';
const DELETE_PREFIX = '*** Delete File:';
const UPDATE_PREFIX = '*** Update File:';
const MOVE_PREFIX = '*** Move to:';
const BEGIN_MARKER = '*** Begin Patch';
const END_MARKER = '*** End Patch';
const EOF_MARKER = '*** End of File';

/**
 * 在工具真正执行前静态提取 `apply_patch` 文本中涉及的全部工作区路径（含 `Add`、`Delete`、`Update` 与 `Move to` 目标），
 * 供 `approval.ts` 硬禁区拦截、`summary.ts` 文件事实追踪与 `evidence.ts` 归因关联共享。
 *
 * 边界：纯词法扫描、零文件 I/O、零抛错；即使补丁正文格式不完整，只要头部行出现敏感路径即可被审批前预检捕获。
 */
export function extractPatchTargetPaths(patch: string): string[] {
  if (typeof patch !== 'string' || !patch) return [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  const recordPath = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  for (const rawLine of patch.replace(/\r\n/g, '\n').split('\n')) {
    if (rawLine.startsWith(ADD_PREFIX)) {
      recordPath(rawLine.slice(ADD_PREFIX.length));
    } else if (rawLine.startsWith(DELETE_PREFIX)) {
      recordPath(rawLine.slice(DELETE_PREFIX.length));
    } else if (rawLine.startsWith(UPDATE_PREFIX)) {
      recordPath(rawLine.slice(UPDATE_PREFIX.length));
    } else if (rawLine.startsWith(MOVE_PREFIX)) {
      recordPath(rawLine.slice(MOVE_PREFIX.length));
    }
  }
  return ordered;
}

function unwrapOptionalCodeFence(rawPatch: string): string[] {
  const lines = rawPatch.replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  if (
    end - start >= 2 &&
    lines[start]!.trim().startsWith('```') &&
    lines[end - 1]!.trim() === '```'
  ) {
    return lines.slice(start + 1, end - 1);
  }
  return lines.slice(start, end);
}

/**
 * 解析标准 Codex V4A 补丁语法（`*** Begin Patch` … `*** End Patch`）。
 *
 * 前置约束与失败边界：
 * - 强制要求首尾具备 `*** Begin Patch` 与 `*** End Patch` 定界符（兼容外层包裹单层 Markdown 代码围栏）；
 * - 支持 `*** Add File:`、`*** Delete File:`、`*** Update File:`（含可选 `*** Move to:`）、`@@` 上下文块与 `*** End of File`；
 * - 任何缺失路径、未知指令前缀或空补丁块均抛出 `ToolError`，绝不半解析落盘。
 */
export function parseV4APatch(rawPatch: string): ParsedPatchAction[] {
  if (typeof rawPatch !== 'string' || !rawPatch.trim()) {
    throw new ToolError('Patch must be a non-empty string');
  }

  const lines = unwrapOptionalCodeFence(rawPatch);
  if (lines.length < 2 || lines[0]!.trim() !== BEGIN_MARKER) {
    throw new ToolError("Invalid patch format: first line must be '*** Begin Patch'");
  }
  if (lines[lines.length - 1]!.trim() !== END_MARKER) {
    throw new ToolError("Invalid patch format: last line must be '*** End Patch'");
  }

  const actions: ParsedPatchAction[] = [];
  let i = 1;
  const bodyEnd = lines.length - 1;

  const isActionHeader = (line: string): boolean =>
    line.startsWith(ADD_PREFIX) || line.startsWith(DELETE_PREFIX) || line.startsWith(UPDATE_PREFIX);

  while (i < bodyEnd) {
    const line = lines[i]!;
    if (line.trim() === '') {
      i++;
      continue;
    }

    if (line.startsWith(ADD_PREFIX)) {
      const targetPath = line.slice(ADD_PREFIX.length).trim();
      if (!targetPath) {
        throw new ToolError("Invalid '*** Add File:' header: missing file path");
      }
      i++;
      const addedLines: string[] = [];
      while (i < bodyEnd && !isActionHeader(lines[i]!)) {
        const current = lines[i]!;
        if (current.trim() === EOF_MARKER) {
          i++;
          break;
        }
        if (!current.startsWith('+')) {
          throw new ToolError(
            `Invalid line in Add File '${targetPath}': expected '+' prefix, got '${current.slice(0, 40)}'`,
          );
        }
        addedLines.push(current.slice(1));
        i++;
      }
      const content = addedLines.length > 0 ? `${addedLines.join('\n')}\n` : '';
      actions.push({ kind: 'add', path: targetPath, content });
      continue;
    }

    if (line.startsWith(DELETE_PREFIX)) {
      const targetPath = line.slice(DELETE_PREFIX.length).trim();
      if (!targetPath) {
        throw new ToolError("Invalid '*** Delete File:' header: missing file path");
      }
      i++;
      actions.push({ kind: 'delete', path: targetPath });
      continue;
    }

    if (line.startsWith(UPDATE_PREFIX)) {
      const targetPath = line.slice(UPDATE_PREFIX.length).trim();
      if (!targetPath) {
        throw new ToolError("Invalid '*** Update File:' header: missing file path");
      }
      i++;
      let moveToPath: string | undefined;
      if (i < bodyEnd && lines[i]!.startsWith(MOVE_PREFIX)) {
        moveToPath = lines[i]!.slice(MOVE_PREFIX.length).trim();
        if (!moveToPath) {
          throw new ToolError(`Invalid '*** Move to:' header in Update File '${targetPath}'`);
        }
        i++;
      }

      const hunks: PatchUpdateHunk[] = [];
      while (i < bodyEnd && !isActionHeader(lines[i]!)) {
        const headerCandidate = lines[i]!;
        if (headerCandidate.trim() === '' && hunks.length === 0) {
          i++;
          continue;
        }

        let changeContext: string | undefined;
        if (headerCandidate === '@@') {
          i++;
        } else if (headerCandidate.startsWith('@@ ')) {
          const ctx = headerCandidate.slice(3).trim();
          changeContext = ctx || undefined;
          i++;
        } else if (
          hunks.length === 0 &&
          (headerCandidate.startsWith(' ') ||
            headerCandidate.startsWith('+') ||
            headerCandidate.startsWith('-'))
        ) {
          // 兼容无显式首行 `@@` 直接给出 diff 行的 Update 块
          changeContext = undefined;
        } else {
          throw new ToolError(
            `Unexpected line in Update File '${targetPath}': '${headerCandidate.slice(0, 60)}'`,
          );
        }

        const hunkLines: PatchHunkLine[] = [];
        let isEndOfFile = false;
        while (i < bodyEnd && !isActionHeader(lines[i]!)) {
          const hLine = lines[i]!;
          if (hLine === '@@' || hLine.startsWith('@@ ')) {
            break;
          }
          if (hLine.trim() === EOF_MARKER) {
            isEndOfFile = true;
            i++;
            break;
          }
          if (hLine === '') {
            // 仅当裸空行紧邻 @@、新文件动作头或 *** End Patch 时视作块间视觉分隔行跳过；
            // 显式单空格 `' '` 始终作为真实空上下文行保留。
            const nextLine = lines[i + 1];
            const isBoundarySeparator =
              i + 1 >= bodyEnd ||
              (nextLine !== undefined &&
                (nextLine === '@@' ||
                  nextLine.startsWith('@@ ') ||
                  isActionHeader(nextLine) ||
                  nextLine.trim() === END_MARKER));
            if (isBoundarySeparator) {
              i++;
              continue;
            }
            // V4A 补丁中空白上下文行常省略前导单空格
            hunkLines.push({ kind: 'context', text: '' });
          } else if (hLine.startsWith(' ')) {
            hunkLines.push({ kind: 'context', text: hLine.slice(1) });
          } else if (hLine.startsWith('-')) {
            hunkLines.push({ kind: 'remove', text: hLine.slice(1) });
          } else if (hLine.startsWith('+')) {
            hunkLines.push({ kind: 'add', text: hLine.slice(1) });
          } else {
            throw new ToolError(
              `Invalid hunk line in '${targetPath}': expected ' ', '+', or '-', got '${hLine.slice(0, 40)}'`,
            );
          }
          i++;
        }

        if (hunkLines.length === 0 && !moveToPath) {
          throw new ToolError(`Empty hunk in Update File '${targetPath}'`);
        }
        if (hunkLines.length > 0) {
          hunks.push({
            ...(changeContext ? { changeContext } : {}),
            lines: hunkLines,
            isEndOfFile,
          });
        }
      }

      if (hunks.length === 0 && !moveToPath) {
        throw new ToolError(`Update File '${targetPath}' contains no hunks and no Move target`);
      }

      actions.push({
        kind: 'update',
        path: targetPath,
        ...(moveToPath ? { moveToPath } : {}),
        hunks,
      });
      continue;
    }

    throw new ToolError(`Unexpected patch directive: '${line.slice(0, 60)}'`);
  }

  if (actions.length === 0) {
    throw new ToolError('Patch contains no file operations');
  }
  return actions;
}

/**
 * 将解析后的多个 `PatchUpdateHunk` 顺序应用到单文件 LF 归一化文本。
 *
 * 保证：
 * - 使用 4 级 `seekSequence` 定位上下文与删除行；
 * - 未改动的 `' '` 上下文行原样保留原文件对应行的缩进与标点，仅替换 `remove` / `add` 变更行；
 * - 保留原文件末尾换行有无状态（空文件新增内容时补齐末尾换行）。
 */
export function applyUpdateHunksToContent(
  filePath: string,
  currentContent: string,
  hunks: readonly PatchUpdateHunk[],
): string {
  if (hunks.length === 0) return currentContent;

  const hadTrailingNewline = currentContent.length === 0 || currentContent.endsWith('\n');
  const fileLines = currentContent.length === 0 ? [] : currentContent.split('\n');
  if (currentContent.endsWith('\n') && fileLines.at(-1) === '') {
    fileLines.pop();
  }

  let searchCursor = 0;

  for (const hunk of hunks) {
    let effectiveStart = searchCursor;
    let ctxIdx = -1;
    if (hunk.changeContext) {
      ctxIdx = seekSequence(fileLines, [hunk.changeContext], searchCursor, false);
      if (ctxIdx >= 0) {
        // 若首条非新增行本身就是 changeContext，则从 ctxIdx 起算，否则从下一行起算
        const firstPattern = hunk.lines.find((l) => l.kind !== 'add')?.text;
        effectiveStart =
          firstPattern !== undefined &&
          normalizeUnicodeForSeek(firstPattern) === normalizeUnicodeForSeek(hunk.changeContext)
            ? ctxIdx
            : ctxIdx + 1;
      }
    }

    const pattern = hunk.lines.filter((l) => l.kind !== 'add').map((l) => l.text);
    let matchIndex: number;
    if (pattern.length === 0) {
      if (hunk.changeContext !== undefined && ctxIdx < 0) {
        throw new ToolError(
          `Failed to find change context anchor in ${filePath}: ${hunk.changeContext}`,
        );
      }
      // 纯新增 hunk：若有 changeContext 则紧跟其后，否则追加至文件末尾（或当前游标）
      matchIndex = hunk.isEndOfFile ? fileLines.length : Math.min(effectiveStart, fileLines.length);
    } else {
      matchIndex = seekSequence(fileLines, pattern, effectiveStart, hunk.isEndOfFile);
      if (matchIndex < 0 && effectiveStart > searchCursor) {
        // changeContext 命中过深时回退到 hunk 游标重试
        matchIndex = seekSequence(fileLines, pattern, searchCursor, hunk.isEndOfFile);
      }
      if (matchIndex < 0) {
        const preview = pattern.slice(0, 3).join('\n');
        throw new ToolError(`Failed to find expected lines in ${filePath}:\n${preview}`);
      }
    }

    const replacement: string[] = [];
    let patternOffset = 0;
    for (const item of hunk.lines) {
      if (item.kind === 'context') {
        replacement.push(fileLines[matchIndex + patternOffset]!);
        patternOffset++;
      } else if (item.kind === 'remove') {
        patternOffset++;
      } else {
        replacement.push(item.text);
      }
    }

    fileLines.splice(matchIndex, pattern.length, ...replacement);
    searchCursor = matchIndex + replacement.length;
  }

  if (fileLines.length === 0) return '';
  return hadTrailingNewline ? `${fileLines.join('\n')}\n` : fileLines.join('\n');
}

/**
 * 内置跨文件 V4A 补丁工具 `apply_patch`。
 *
 * 按模型族路由默认向 OpenAI GPT-5/6 系列暴露，底层仍常驻注册于 `ToolExecutor` 以兼容会话中途切模型。
 */
export const applyPatchTool = defineTool({
  name: 'apply_patch',
  description:
    'Apply a V4A multi-file patch (*** Begin Patch ... *** End Patch) supporting Add File, Update File (with optional Move to), and Delete File atomically.',
  metadata: {
    source: 'builtin',
    permissions: ['fs:write'],
  },
  parameters: {
    type: 'object',
    properties: {
      patch: {
        type: 'string',
        description:
          'Complete V4A patch text enclosed between "*** Begin Patch" and "*** End Patch".',
      },
    },
    required: ['patch'],
  },
  validateInput(input: { patch: string }) {
    if (!input || typeof input.patch !== 'string' || !input.patch.trim()) {
      return { valid: false, message: 'patch must be a non-empty string' };
    }
    try {
      parseV4APatch(input.patch);
      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        message: error instanceof Error ? error.message : 'Invalid V4A patch syntax',
      };
    }
  },
  toExecutionResult: toAtomicEditExecutionResult,
  async execute(input: { patch: string }, ctx): Promise<AtomicEditOutput> {
    const parsed = parseV4APatch(input.patch);
    const ops: AtomicFileOperation[] = parsed.map((action) => {
      if (action.kind === 'add') {
        return { kind: 'add', path: action.path, content: action.content };
      }
      if (action.kind === 'delete') {
        return { kind: 'delete', path: action.path };
      }
      return {
        kind: 'update',
        path: action.path,
        ...(action.moveToPath ? { moveToPath: action.moveToPath } : {}),
        transform: (current) => applyUpdateHunksToContent(action.path, current, action.hunks),
      };
    });
    return executeAtomicEditTransaction(ops, ctx);
  },
});
