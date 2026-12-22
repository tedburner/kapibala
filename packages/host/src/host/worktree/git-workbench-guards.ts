import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { executeGit } from '../git-exec.js';
/** 工作台保留稳定错误码，避免上层依赖具体 Git 版本的输出。 */
export class GitWorkbenchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GitWorkbenchError';
    this.code = code;
  }
}

/** 统一执行失败类型，调用方据此区分超时和缺失依赖。 */
export function makeGitError(message: string, reason?: 'unavailable' | 'timeout'): Error {
  return new GitWorkbenchError(
    reason === 'timeout'
      ? 'GIT_TIMEOUT'
      : reason === 'unavailable'
        ? 'GIT_UNAVAILABLE'
        : 'GIT_FAILED',
    message,
  );
}

/** 只接受物理根目录内的子路径，禁止对根本身操作。 */
export function isWithinCanonicalRoot(canonicalRoot: string, candidate: string): boolean {
  const rel = path.relative(canonicalRoot, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 校验相对路径安全：
 * - 禁止空串、绝对路径、Windows 盘符、前导 `:`（Git pathspec magic）；
 * - 禁止 `.`、`..` 及任意位置大小写无关的 `.git` 目录段；
 * - 基于 `canonicalRoot` 规范化并校验最近已存在祖先目录的真实路径，防符号链接目录逃逸。
 */
export function sanitizeGitRelativePath(workspaceRoot: string, rawPath: string): string {
  const normalized = process.platform === 'win32' ? rawPath.replace(/\\/g, '/') : rawPath;
  if (
    !normalized ||
    normalized.includes('\0') ||
    normalized.endsWith('/') ||
    normalized.startsWith('/') ||
    normalized.startsWith(':') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new GitWorkbenchError('GIT_PATH_INVALID', '仅允许工作区内的相对路径');
  }
  const parts = normalized.split('/').filter(Boolean);
  if (
    parts.length === 0 ||
    parts.some((seg) => seg === '.' || seg === '..' || seg.toLowerCase() === '.git')
  ) {
    throw new GitWorkbenchError('GIT_PATH_INVALID', '路径越界或触及受保护的 .git 目录');
  }
  const canonicalRoot = fs.realpathSync.native(workspaceRoot);
  const joined = path.resolve(canonicalRoot, ...parts);
  if (!isWithinCanonicalRoot(canonicalRoot, joined)) {
    throw new GitWorkbenchError('GIT_PATH_INVALID', '目标路径超出工作区根目录');
  }
  // 校验路径上已存在的中间父目录（不含叶节点本身，允许对已存在的符号链接叶节点执行暂存/删除）
  let cursor = canonicalRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    try {
      const realParent = fs.realpathSync.native(cursor);
      if (!isWithinCanonicalRoot(canonicalRoot, realParent)) {
        throw new GitWorkbenchError('GIT_PATH_INVALID', '路径中间目录经符号链接越出工作区');
      }
    } catch (err) {
      if (err instanceof GitWorkbenchError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      break;
    }
  }
  return parts.join('/');
}

/**
 * 仅授权仓库根或已验证的工作树根。子目录下 Git 会自动向上寻找父仓库，
 * porcelain 路径与提交范围因此可能脱离用户选定的目录，读写入口均须先校验。
 */
export async function checkRoot(cwd: string, signal?: AbortSignal): Promise<boolean> {
  const result = await executeGit(
    {
      cwd,
      args: ['rev-parse', '--is-inside-work-tree', '--show-prefix'],
      allowedExitCodes: [0, 128],
      signal,
    },
    'git rev-parse',
    makeGitError,
  );
  if (result.exitCode !== 0) return false;
  const output = result.stdout.toString('utf8');
  if (!/^true\r?\n/.test(output)) return false;
  // 文件名可以包含换行，只有完整输出的第二行为空且无剩余内容才是根目录。
  if (!/^true\r?\n\r?\n$/.test(output)) {
    throw makeGitError('请直接打开 Git 仓库根目录，禁止从子目录操作父仓库');
  }
  return true;
}

/** 写入、切换和生成草稿之前拒绝非仓库目录，避免工具自动向上查找。 */
export async function requireRoot(cwd: string) {
  if (!(await checkRoot(cwd))) throw makeGitError('当前目录不是 Git 仓库');
}

/** 用完整暂存差异核对用户看到的索引，包含相同路径下的内容变更。 */
export async function indexVersion(cwd: string, signal?: AbortSignal) {
  const res = await executeGit(
    {
      cwd,
      args: ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z'],
      maxStdoutBytes: 8 * 1024 * 1024,
      signal,
    },
    'git diff --cached',
    makeGitError,
  );
  return res.stdoutTruncated ? undefined : createHash('sha256').update(res.stdout).digest('hex');
}
