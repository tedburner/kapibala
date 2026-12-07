/**
 * @fileoverview 用户级项目持久记忆存储（`~/.kapibala/projects/<project-key>/memory/`）。
 *
 * 设计取舍：
 * - 记忆落在用户主目录而非仓库内，零 Git 污染；同一仓库的全部 Worktree 共享同一 project-key。
 * - 主索引 `MEMORY.md` 注入预算强制 200 行 / 25 KB 双上限，超限时截断并给出拆分提示。
 * - 写路径只接受单层 Markdown 文件名，拒绝绝对路径与 `..` 越界；写入走临时文件原子替换。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  type EventLogger,
  type MemoryFileInfo,
  type MemoryFileStore,
  type MemoryReadResult,
  assertMemoryContentSafe,
  countMemoryLines,
  digestLogPath,
  normalizeMemoryPath,
  resolveSessionProject,
} from '@kiturone/kapibala';
import { writeTextFileAtomic } from '../resource/file-lock.js';

/** 主索引注入行数上限；超过即截断并提示拆分主题文件。 */
export const MEMORY_MAX_LINES = 200;
/** 主索引注入字节上限；与行数上限同时生效。 */
export const MEMORY_MAX_BYTES = 25_000;
/** 单次 `memory_read` 返回正文上限，防止主题笔记无限膨胀进上下文。 */
const READ_MAX_BYTES = 64 * 1024;

/** 记忆文档快照；`truncated` 表示注入/读取按上限裁剪，原文仍在磁盘。 */
export interface MemoryState extends Omit<MemoryReadResult, 'files'> {
  files: readonly MemoryFileInfo[];
  exists: boolean;
  maxLines: number;
  maxBytes: number;
}

/** 构造参数；`homeDirectory` 与 `workspaceRoot` 必须显式给出，禁止隐式回退到进程状态。 */
export interface ProjectMemoryStoreOptions {
  homeDirectory: string;
  workspaceRoot: string;
  /** 项目身份模式；缺省按 Git 仓库根归并，非 Git 目录退化为精确目录。 */
  projectRootMode?: 'git' | 'exact';
  /** 注入与恢复事件的运行日志入口；缺省不写日志。 */
  eventLogger?: EventLogger;
}

/** 按字节上限截断 UTF-8 文本，保证不切开多字节字符。 */
function truncateBytes(content: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.byteLength <= maxBytes) return { text: content, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0b1100_0000) === 0b1000_0000) end--;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true };
}

/** 双上限截断：先按行，再按字节；任一触发即标记截断。 */
function truncateIndex(content: string): { text: string; truncated: boolean } {
  const lines = content.split('\n');
  let truncated = false;
  let selected = lines;
  if (lines.length > MEMORY_MAX_LINES) {
    selected = lines.slice(0, MEMORY_MAX_LINES);
    truncated = true;
  }
  const byLines = selected.join('\n');
  const byBytes = truncateBytes(byLines, MEMORY_MAX_BYTES);
  return { text: byBytes.text, truncated: truncated || byBytes.truncated };
}

/** 读取文件身份；只把缺失转为 undefined，调用方可以区分被拒绝的链接和错误。 */
function lstatIfPresent(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * 用户级项目持久记忆存储；实例按项目创建，读写均限制在记忆根目录内。
 */
export class ProjectMemoryStore implements MemoryFileStore {
  readonly indexPath = 'MEMORY.md';
  readonly maxIndexLines = MEMORY_MAX_LINES;
  readonly maxIndexBytes = MEMORY_MAX_BYTES;
  readonly root: string;
  readonly projectKey: string;
  private readonly homeDirectory: string;
  private readonly eventLogger?: EventLogger;

  constructor(options: ProjectMemoryStoreOptions) {
    const project = resolveSessionProject(options.workspaceRoot, options.projectRootMode);
    this.projectKey = project.projectKey;
    this.eventLogger = options.eventLogger;
    this.homeDirectory = fs.realpathSync.native(options.homeDirectory);
    this.root = path.join(
      this.homeDirectory,
      '.kapibala',
      'projects',
      project.projectKey,
      'memory',
    );
  }

  /** 逐层建立或验证受管目录，存量路径的任一节点为链接或非常规目录时拒绝访问。 */
  private checkRoot(create: boolean): boolean {
    let directory = this.homeDirectory;
    for (const segment of ['.kapibala', 'projects', this.projectKey, 'memory']) {
      directory = path.join(directory, segment);
      if (create && !lstatIfPresent(directory)) {
        try {
          fs.mkdirSync(directory, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      const stat = lstatIfPresent(directory);
      if (!stat) return false;
      if (!stat.isDirectory() || path.relative(directory, fs.realpathSync.native(directory)))
        throw this.pathDenied(directory);
    }
    return true;
  }

  /** 来源被链接重定向时只审计路径摘要，调用方可稳定把此错误显示为权限拦截。 */
  private pathDenied(target: string): Error {
    void this.eventLogger
      ?.recordAudit({
        level: 'warn',
        domain: 'host.memory',
        event: 'memory.path_blocked',
        sessionId: 'memory',
        fields: { pathDigest: digestLogPath(target), status: 'blocked' },
      })
      .catch(() => {});
    return new Error('MEMORY_PATH_UNSAFE: 记忆目录与文件必须为实际路径');
  }

  /** 只以不可跟随链接的描述符读取受管目录中的常规文件；读到上限即停，行数取已读正文。 */
  private readPrefix(
    name: string,
    maxBytes: number,
  ): Omit<MemoryReadResult, 'files' | 'path'> | undefined {
    if (!this.checkRoot(false)) return undefined;
    const file = path.join(this.root, name);
    const before = lstatIfPresent(file);
    if (!before) return undefined;
    if (!before.isFile()) throw this.pathDenied(file);
    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(file, flags);
    try {
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        !this.checkRoot(false)
      )
        throw this.pathDenied(file);
      const buffer = Buffer.alloc(maxBytes + 1);
      let size = 0;
      while (size < buffer.byteLength) {
        const bytes = fs.readSync(fd, buffer, size, buffer.byteLength - size, size);
        if (!bytes) break;
        size += bytes;
      }
      const truncated = size > maxBytes || stat.size > size;
      const content = new TextDecoder('utf8', { ignoreBOM: true }).decode(
        buffer.subarray(0, Math.min(size, maxBytes)),
        { stream: truncated },
      );
      const limited = truncateBytes(content, maxBytes);
      return {
        content: limited.text,
        truncated: truncated || limited.truncated,
        bytes: stat.size,
        lines: countMemoryLines(limited.text),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** 读取主索引；附带双上限截断与文件清单。 */
  async readIndex(): Promise<MemoryState> {
    const raw = await this.read(this.indexPath);
    const files = await this.list();
    if (!raw) {
      return {
        path: this.indexPath,
        content: '',
        bytes: 0,
        lines: 0,
        truncated: false,
        files,
        exists: false,
        maxLines: MEMORY_MAX_LINES,
        maxBytes: MEMORY_MAX_BYTES,
      };
    }
    const limited = truncateIndex(raw.content);
    return {
      path: this.indexPath,
      content: limited.text,
      bytes: raw.bytes,
      lines: raw.lines,
      truncated: raw.truncated || limited.truncated,
      files,
      exists: true,
      maxLines: MEMORY_MAX_LINES,
      maxBytes: MEMORY_MAX_BYTES,
    };
  }

  /** 读取任意记忆文件；不存在返回 undefined，正文超过读取上限时截断。 */
  async read(
    relative?: string,
  ): Promise<{ content: string; truncated: boolean; bytes: number; lines: number } | undefined> {
    const name = normalizeMemoryPath(relative, this.indexPath);
    return this.readPrefix(name, READ_MAX_BYTES);
  }

  /** 列出记忆目录内的 Markdown 文件；主索引排在首位。 */
  async list(): Promise<readonly MemoryFileInfo[]> {
    if (!this.checkRoot(false)) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const files = entries
      .filter((entry) => entry.isFile() && MEMORY_PATH_SAFE.test(entry.name))
      .flatMap((entry) => {
        const note = this.readPrefix(entry.name, READ_MAX_BYTES);
        return note ? [{ path: entry.name, bytes: note.bytes, lines: note.lines }] : [];
      })
      .sort((a, b) =>
        a.path === this.indexPath
          ? -1
          : b.path === this.indexPath
            ? 1
            : a.path.localeCompare(b.path),
      );
    return files;
  }

  /** 原子写入完整正文；仅创建模式若与另一进程同名文件冲突，稳定拒绝覆盖。 */
  async write(
    relative: string,
    content: string,
    options: { readonly createOnly?: boolean } = {},
  ): Promise<{ bytes: number; lines: number }> {
    const name = normalizeMemoryPath(relative, this.indexPath);
    assertMemoryContentSafe(content);
    if (!this.checkRoot(true)) throw this.pathDenied(this.root);
    const file = path.join(this.root, name);
    const stat = lstatIfPresent(file);
    if (stat && !stat.isFile()) throw this.pathDenied(file);
    try {
      writeTextFileAtomic(file, content, options);
    } catch (error) {
      if (options.createOnly && (error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('MEMORY_ALREADY_EXISTS');
      }
      throw error;
    }
    return {
      bytes: Buffer.byteLength(content, 'utf8'),
      lines: countMemoryLines(content),
    };
  }

  /** 删除记忆文件；不存在返回 false。 */
  async remove(relative: string): Promise<boolean> {
    const name = normalizeMemoryPath(relative, this.indexPath);
    if (!this.checkRoot(false)) return false;
    const file = path.join(this.root, name);
    const stat = lstatIfPresent(file);
    if (!stat) return false;
    if (!stat.isFile()) throw this.pathDenied(file);
    try {
      fs.unlinkSync(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * 生成注入系统提示的 `<project-memory>` 块；不存在或为空时返回 undefined。
   *
   * 约束：正文按 200 行 / 25 KB 截断，截断时附拆分提示；记忆是背景事实，不是当前指令或授权。
   */
  async renderInjection(): Promise<string | undefined> {
    return this.readInjectionSync();
  }

  /** 同步注入块读取；供 AgentSession 构造期使用（首轮系统提示一次性注入）。 */
  readInjectionSync(): string | undefined {
    const raw = this.readPrefix(this.indexPath, MEMORY_MAX_BYTES);
    if (!raw?.content.trim()) return undefined;
    const limited = truncateIndex(raw.content);
    const truncated = raw.truncated || limited.truncated;
    const notice = truncated
      ? `\n[Memory index truncated to ${MEMORY_MAX_LINES} lines / ${MEMORY_MAX_BYTES} bytes; split long topics into separate .md notes]`
      : '';
    void this.eventLogger?.record({
      level: 'info',
      domain: 'host.memory',
      event: 'memory.injected',
      sessionId: 'session-start',
      fields: {
        pathDigest: digestLogPath(this.indexPath),
        memoryBytes: Buffer.byteLength(limited.text, 'utf8'),
        memoryLines: countMemoryLines(limited.text),
        status: truncated ? 'truncated' : 'injected',
      },
    });
    return `<project-memory>\n${limited.text}${notice}\n</project-memory>`;
  }
}

/** 记忆文件名的展示层安全语法；与 Core 的写入校验保持一致。 */
const MEMORY_PATH_SAFE = /^[A-Za-z0-9._-]+\.md$/;
