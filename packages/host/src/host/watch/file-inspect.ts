import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KapibalaError } from '@kiturone/kapibala';

/** 单文件内容哈希上限；超过只依赖 size + mtime 判定，避免把大文件整体读进内存。 */
export const MAX_WATCH_HASH_BYTES = 10 * 1024 * 1024;
/** file_change 明确忽略的目录段：这三类变化不构成「外部条件」。 */
export const WATCH_IGNORED_SEGMENTS = new Set(['.git', 'node_modules', 'dist']);

/** 文件系统子集；注入后可用内存实现做确定性测试。 */
export interface WatchFileSystem {
  /** 读取签名（size + mtimeMs）；文件不存在或不可读时返回 undefined。 */
  stat(file: string): { size: number; mtimeMs: number } | undefined;
  /** 读取内容用于哈希；不可读时返回 undefined。 */
  read(file: string): Buffer | undefined;
  /** 规范化真实路径；不存在或越界时返回 undefined。 */
  realpath(file: string): string | undefined;
}

/** 默认文件系统实现：全部错误都收敛为 undefined，由调用方按「不可判定」处理。 */
export const defaultWatchFileSystem: WatchFileSystem = {
  stat(file) {
    try {
      const stat = fs.statSync(file);
      return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
    } catch {
      return undefined;
    }
  },
  read(file) {
    try {
      return fs.readFileSync(file);
    } catch {
      return undefined;
    }
  },
  realpath(file) {
    try {
      return fs.realpathSync.native(file);
    } catch {
      return undefined;
    }
  },
};

/** 仅用于展示与边界校验的路径包含判断：Windows 下大小写不敏感，避免同一文件被判成越界。 */
function isInside(root: string, candidate: string): boolean {
  const normalize = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const relative = path.relative(normalize(root), normalize(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * 把相对或绝对目标路径解析为工作区内的真实路径；越界或命中被忽略目录时抛出 `KapibalaError`。
 * 目标文件可以尚未创建（等待首次出现）；已存在路径会额外做 `realpath` 防外链逃逸。
 */
export function resolveWatchFileTarget(
  workspaceRoot: string,
  target: string,
  fileSystem: WatchFileSystem,
): string {
  const absolute = path.resolve(workspaceRoot, target);
  if (!isInside(workspaceRoot, absolute)) {
    throw new KapibalaError('Watch target escapes workspace', {
      code: 'WATCH_TARGET_OUTSIDE',
      safeMessage: '监视目标必须位于当前工作区内',
    });
  }
  for (const segment of path.relative(workspaceRoot, absolute).split(/[\\/]/)) {
    if (WATCH_IGNORED_SEGMENTS.has(segment)) {
      throw new KapibalaError('Watch target is ignored', {
        code: 'WATCH_TARGET_IGNORED',
        safeMessage: '不能监视 .git / node_modules / dist 内部路径',
      });
    }
  }
  // 只对已存在的路径做物理身份校验；目标可以尚未创建（等待首次出现）。
  const real = fileSystem.realpath(absolute);
  if (real && !isInside(workspaceRoot, real)) {
    throw new KapibalaError('Watch target escapes workspace', {
      code: 'WATCH_TARGET_OUTSIDE',
      safeMessage: '监视目标必须位于当前工作区内',
    });
  }
  return real ?? absolute;
}

/**
 * 流式异步计算文件 SHA-256 哈希，避免在轮询热路径同步读取大文件（最高 10 MiB）阻塞事件循环。
 * 读取出错或文件并发消失时收敛为 `undefined`。
 */
export function hashFileStreaming(
  file: string,
): Promise<{ hash: string; bytes: number } | undefined> {
  return new Promise((resolve) => {
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      hash.update(buf);
    });
    stream.on('error', () => resolve(undefined));
    stream.on('end', () => resolve({ hash: hash.digest('hex'), bytes }));
  });
}

/**
 * 登记或恢复时读取文件的初始签名与内容哈希；之后轮询只在签名变化时才重新读盘。
 * 超过哈希上限或不可读时降级为仅签名比较（`hash` 缺省）。
 */
export function initialWatchFileSignature(
  file: string,
  fileSystem: WatchFileSystem,
): { signature: string; hash?: string } | undefined {
  const stat = fileSystem.stat(file);
  if (!stat) return undefined;
  const signature = `${stat.size}:${Math.round(stat.mtimeMs)}`;
  if (stat.size > MAX_WATCH_HASH_BYTES) return { signature };
  const content = fileSystem.read(file);
  if (!content) return { signature };
  return { signature, hash: createHash('sha256').update(content).digest('hex') };
}

/** 单次文件变化检测的返回结果。 */
export interface WatchFileInspectionResult {
  readonly signature: string;
  readonly hash?: string;
  /** 仅当确认文件内容（或超大文件签名）发生变化时非空，供调用方进入去抖并触发通知。 */
  readonly changedSummary?: string;
}

/**
 * 文件变化检测：先比对 `size + mtimeMs` 签名，签名未变时零读盘；
 * 签名变化才读内容算 SHA-256 确认。默认真实文件系统路径采用异步 `fs.promises.stat` + 流式哈希，
 * 防止大文件阻塞事件循环；自定义注入 `fileSystem` 时走同步接口以保持确定性单测语义。
 */
export async function inspectWatchFile(params: {
  readonly workspaceRoot: string;
  readonly target: string;
  readonly fileSystem: WatchFileSystem;
  readonly useCustomFileSystem: boolean;
  readonly prevSignature?: string;
  readonly prevHash?: string;
  readonly isActive: () => boolean;
}): Promise<WatchFileInspectionResult | undefined> {
  const file = resolveWatchFileTarget(params.workspaceRoot, params.target, params.fileSystem);
  let stat: { size: number; mtimeMs: number } | undefined;
  if (params.useCustomFileSystem) {
    stat = params.fileSystem.stat(file);
  } else {
    try {
      const s = await fs.promises.stat(file);
      stat = s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : undefined;
    } catch {
      stat = undefined;
    }
  }
  if (!params.isActive() || !stat) return undefined;
  const signature = `${stat.size}:${Math.round(stat.mtimeMs)}`;
  if (params.prevSignature === signature) return undefined;

  // 超过哈希上限或暂时不可读的文件降级为仅签名判定，不把内容整体读进内存。
  if (stat.size > MAX_WATCH_HASH_BYTES) {
    return { signature, changedSummary: `${stat.size} 字节` };
  }

  let hash: string;
  let bytes: number;
  if (params.useCustomFileSystem) {
    const content = params.fileSystem.read(file);
    if (!content) {
      return { signature, changedSummary: `${stat.size} 字节` };
    }
    hash = createHash('sha256').update(content).digest('hex');
    bytes = content.length;
  } else {
    const streamed = await hashFileStreaming(file);
    if (!params.isActive()) return undefined;
    if (!streamed) {
      return { signature, changedSummary: `${stat.size} 字节` };
    }
    hash = streamed.hash;
    bytes = streamed.bytes;
  }
  if (params.prevHash !== undefined && params.prevHash === hash) {
    return { signature };
  }
  return { signature, hash, changedSummary: `${bytes} 字节，摘要 ${hash.slice(0, 12)}` };
}
