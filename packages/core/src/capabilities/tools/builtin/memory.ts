/**
 * @fileoverview 项目持久记忆工具（`memory_read` / `memory_write`）。
 *
 * 设计取舍：
 * - Core 保持 Headless，只定义存储接口与工具语义；真实路径、双上限截断与原子写由宿主实现。
 * - 读取默认返回主索引 `MEMORY.md`，并附带目录内其它 Markdown 主题文件清单，供模型按需展开。
 * - 写入是显式副作用，需走正常权限审批；明显密钥模式在执行前直接拒绝且不回显原文。
 */

import { KapibalaError } from '../../../errors/index.js';
import { digestLogPath } from '../../../extensibility/logging/index.js';
import { type Tool, defineTool } from '../index.js';

/** 记忆目录中的一个 Markdown 文件条目；只暴露相对路径与计量，不暴露绝对位置。 */
export interface MemoryFileInfo {
  path: string;
  bytes: number;
  lines: number;
}

/** 单次记忆读取结果；`truncated` 表示宿主按读取上限截断，原文仍在磁盘。 */
export interface MemoryReadResult extends MemoryFileInfo {
  content: string;
  truncated: boolean;
  files: readonly MemoryFileInfo[];
}

/** 记忆写入结果；`deleted` 为 true 表示本次执行的是删除。 */
export interface MemoryWriteResult {
  path: string;
  bytes: number;
  lines: number;
  deleted: boolean;
}

/**
 * 宿主注入的项目记忆存储。
 *
 * 前置约束：`path` 始终是记忆根内的相对 Markdown 路径（主索引固定 `MEMORY.md`）；
 * 实现必须拒绝绝对路径与 `..` 越界，并以原子替换写入。
 */
export interface MemoryFileStore {
  /** 主索引相对路径，固定为 `MEMORY.md`。 */
  readonly indexPath: string;
  /** 主索引注入行数上限（默认 200）。 */
  readonly maxIndexLines: number;
  /** 主索引注入字节上限（默认 25000）。 */
  readonly maxIndexBytes: number;
  /** 读取相对路径；文件不存在返回 undefined，超出读取上限时由实现截断并标记。 */
  read(
    path?: string,
  ): Promise<{ content: string; truncated: boolean; bytes: number; lines: number } | undefined>;
  /** 列出记忆目录内全部 Markdown 文件；按路径排序，不含主索引之外的临时文件。 */
  list(): Promise<readonly MemoryFileInfo[]>;
  /** 原子写入相对路径；返回写入后的字节与行数。 */
  write(path: string, content: string): Promise<{ bytes: number; lines: number }>;
  /** 删除相对路径；不存在返回 false。 */
  remove(path: string): Promise<boolean>;
}

/** 明显凭证模式：命中即拒绝写入，避免把密钥持久化到用户主目录。 */
const SECRET_PATTERN =
  /(?:\bBearer\s+\S{8,}|\b(?:sk|api|key|rk|pk|ghp|gho|github_pat|xox[baprs])-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}|\bAKIA[0-9A-Z]{16}\b)/;

/** 记忆文件名安全语法：单层、Markdown、仅字母数字与 `._-`。 */
const MEMORY_PATH = /^[A-Za-z0-9._-]+\.md$/;

/** 校验并归一记忆相对路径；拒绝绝对路径、目录分隔符与越界片段。 */
export function normalizeMemoryPath(path: string | undefined, indexPath: string): string {
  const candidate = (path ?? indexPath).trim();
  if (!MEMORY_PATH.test(candidate) || candidate === '.' || candidate === '..')
    throw new KapibalaError(`Invalid memory path: ${candidate}`, {
      code: 'MEMORY_PATH_INVALID',
      safeMessage: '记忆路径必须是记忆目录内的单层 Markdown 文件名',
    });
  return candidate;
}

/** 明显凭证检测；命中即拒绝写入，错误消息不回显原文。 */
export function assertMemoryContentSafe(content: string): void {
  if (SECRET_PATTERN.test(content))
    throw new KapibalaError('Memory content appears to contain a credential', {
      code: 'MEMORY_SECRET_BLOCKED',
      safeMessage: '记忆内容疑似包含明文凭证，已拒绝写入',
    });
}

/** 统计行数；以换行符数量计，空文件为 0。 */
function countLines(content: string): number {
  if (!content) return 0;
  let lines = 0;
  for (const char of content) if (char === '\n') lines++;
  return content.endsWith('\n') ? lines : lines + 1;
}

/**
 * 创建记忆工具对；同一存储实例可被多个会话共享，工具本身无状态。
 */
export function createMemoryTools(
  store: MemoryFileStore,
): readonly [Tool<MemoryReadInput, MemoryReadResult>, Tool<MemoryWriteInput, MemoryWriteResult>] {
  const readTool = defineTool<MemoryReadInput, MemoryReadResult>({
    name: 'memory_read',
    description:
      'Read the project persistent memory. Without a path, returns the MEMORY.md index plus the list of topic notes; pass path to read a topic note. Memory lives outside the Git repository and is shared by every worktree of this project.',
    metadata: {
      source: 'builtin',
      readOnlyHint: true,
      permissions: ['fs:read'],
    },
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Relative Markdown file name inside the project memory directory (default MEMORY.md).',
        },
      },
      required: [],
    },
    async execute(input, ctx) {
      const path = normalizeMemoryPath(input.path, store.indexPath);
      const file = await store.read(path);
      if (!file)
        throw new KapibalaError(`Memory file not found: ${path}`, {
          code: 'MEMORY_NOT_FOUND',
          safeMessage: `记忆文件 ${path} 不存在`,
        });
      await ctx.eventLogger?.recordAudit({
        level: 'info',
        domain: 'host.memory',
        event: 'memory.read',
        sessionId: ctx.sessionId ?? 'anonymous',
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.toolCallId ? { toolUseId: ctx.toolCallId } : {}),
        fields: {
          toolName: 'memory_read',
          pathDigest: digestLogPath(path),
          memoryBytes: file.bytes,
          memoryLines: file.lines,
          status: 'ok',
        },
      });
      return {
        path,
        content: file.content,
        bytes: file.bytes,
        lines: file.lines,
        truncated: file.truncated,
        files: await store.list(),
      };
    },
  });

  const writeTool = defineTool<MemoryWriteInput, MemoryWriteResult>({
    name: 'memory_write',
    description:
      'Create, replace, or delete a project persistent memory file. Use MEMORY.md as the concise index (200 lines / 25 KB injection budget) and split long topics into separate notes. Obvious credentials are rejected.',
    metadata: {
      source: 'builtin',
      permissions: ['fs:write'],
      dangerous: true,
    },
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Relative Markdown file name inside the project memory directory (default MEMORY.md).',
        },
        content: {
          type: 'string',
          description: 'Complete new file content. Omit when delete is true.',
        },
        delete: {
          type: 'boolean',
          description: 'Delete the target file instead of writing content.',
        },
      },
      required: [],
    },
    validateInput(input) {
      if (input.delete === true && typeof input.content === 'string' && input.content.length > 0)
        return { valid: false, message: 'delete 与 content 不能同时提供' };
      if (input.delete !== true && typeof input.content !== 'string')
        return { valid: false, message: '写入记忆必须提供 content' };
      if (typeof input.content === 'string' && SECRET_PATTERN.test(input.content))
        return { valid: false, message: '记忆内容疑似包含明文凭证，已拒绝写入' };
      return { valid: true };
    },
    async execute(input, ctx) {
      const path = normalizeMemoryPath(input.path, store.indexPath);
      if (SECRET_PATTERN.test(input.content ?? ''))
        throw new KapibalaError('Memory content appears to contain a credential', {
          code: 'MEMORY_SECRET_BLOCKED',
          safeMessage: '记忆内容疑似包含明文凭证，已拒绝写入',
        });
      const deleted = input.delete === true;
      let bytes: number;
      let lines: number;
      if (deleted) {
        const removed = await store.remove(path);
        if (!removed)
          throw new KapibalaError(`Memory file not found: ${path}`, {
            code: 'MEMORY_NOT_FOUND',
            safeMessage: `记忆文件 ${path} 不存在`,
          });
        bytes = 0;
        lines = 0;
      } else {
        const content = input.content ?? '';
        const written = await store.write(path, content);
        bytes = written.bytes;
        lines = written.lines;
      }
      await ctx.eventLogger?.recordAudit({
        level: 'info',
        domain: 'host.memory',
        event: 'memory.written',
        sessionId: ctx.sessionId ?? 'anonymous',
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.toolCallId ? { toolUseId: ctx.toolCallId } : {}),
        fields: {
          toolName: 'memory_write',
          pathDigest: digestLogPath(path),
          memoryBytes: bytes,
          memoryLines: lines,
          status: deleted ? 'deleted' : 'written',
        },
      });
      return { path, bytes, lines, deleted };
    },
  });

  return [readTool, writeTool];
}

/** `memory_read` 输入。 */
export interface MemoryReadInput {
  path?: string;
}

/** `memory_write` 输入；`delete` 与 `content` 互斥。 */
export interface MemoryWriteInput {
  path?: string;
  content?: string;
  delete?: boolean;
}

/** 供宿主复用的行数计量；与工具结果保持一致。 */
export { countLines as countMemoryLines };
