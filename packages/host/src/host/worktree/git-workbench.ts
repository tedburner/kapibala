import fs from 'node:fs';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import { executeGit } from '../git-exec.js';
import { redactCommonSecrets } from '../redaction.js';

const MAX_STATUS_ENTRIES = 2000;
const MAX_AGENTS_COMMIT_SPEC_BYTES = 4 * 1024;
const MAX_DIFF_SUMMARY_BYTES = 32 * 1024;

/** 工作区 Git 状态中的单条文件项。 */
export interface GitWorkbenchFileItem {
  readonly path: string;
  readonly status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
  readonly staged: boolean;
  readonly unstaged: boolean;
}

/** 轻量化工作台 Git 状态快照。 */
export interface GitWorkbenchStatus {
  readonly isGitRepo: boolean;
  readonly branch: string;
  readonly detached: boolean;
  readonly ahead: number;
  readonly behind: number;
  readonly files: readonly GitWorkbenchFileItem[];
  readonly truncated: boolean;
}

/** 工作区本地分支清单。 */
export interface GitWorkbenchBranchList {
  readonly current: string;
  readonly branches: readonly string[];
}

/** AI 生成提交信息草稿所需的有界只读上下文。 */
export interface GitCommitDraftContext {
  readonly branch: string;
  readonly guidelines?: string;
  readonly recentCommits: readonly string[];
  readonly diffSummary: string;
  readonly truncated: boolean;
}

class GitWorkbenchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GitWorkbenchError';
    this.code = code;
  }
}

function makeGitError(message: string, reason?: 'unavailable' | 'timeout'): Error {
  return new GitWorkbenchError(
    reason === 'timeout'
      ? 'GIT_TIMEOUT'
      : reason === 'unavailable'
        ? 'GIT_UNAVAILABLE'
        : 'GIT_FAILED',
    message,
  );
}

function isWithinCanonicalRoot(canonicalRoot: string, candidate: string): boolean {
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
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (
    !normalized ||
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
      break;
    }
  }
  return parts.join('/');
}

function classifyPorcelainCode(code: string): GitWorkbenchFileItem['status'] {
  if (code === '?') return 'untracked';
  if (code === 'A') return 'added';
  if (code === 'D') return 'deleted';
  if (code === 'R' || code === 'C') return 'renamed';
  if (code === 'U') return 'conflicted';
  return 'modified';
}

/** 读取指定工作区的轻量化 Git 状态（分支、领先/落后计数与有界文件清单）。 */
export async function readWorkspaceGitStatus(
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<GitWorkbenchStatus> {
  const top = await executeGit(
    {
      args: ['rev-parse', '--is-inside-work-tree'],
      cwd: workspaceRoot,
      allowedExitCodes: [0, 128],
      signal,
    },
    'git rev-parse',
    makeGitError,
  );
  if (top.exitCode !== 0 || top.stdout.toString('utf8').trim() !== 'true') {
    return {
      isGitRepo: false,
      branch: '',
      detached: false,
      ahead: 0,
      behind: 0,
      files: [],
      truncated: false,
    };
  }

  const res = await executeGit(
    {
      args: ['status', '--porcelain=v1', '-b', '-z'],
      cwd: workspaceRoot,
      maxStdoutBytes: 2 * 1024 * 1024,
      signal,
    },
    'git status',
    makeGitError,
  );
  const tokens = res.stdout.toString('utf8').split('\0');
  let branch = '';
  let detached = false;
  let ahead = 0;
  let behind = 0;
  const files: GitWorkbenchFileItem[] = [];
  let truncated = res.stdoutTruncated;

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.startsWith('## ')) {
      const header = entry.slice(3);
      if (header.startsWith('HEAD (no branch)')) {
        detached = true;
        branch = 'HEAD';
      } else {
        const noCommits = /^No commits yet on (.+)$/.exec(header);
        if (noCommits) {
          branch = noCommits[1]!.trim();
        } else {
          const [branchPart, rest] = header.split('...');
          branch = (branchPart ?? '').trim();
          const aheadMatch = /ahead (\d+)/.exec(rest ?? '');
          const behindMatch = /behind (\d+)/.exec(rest ?? '');
          if (aheadMatch) ahead = Number(aheadMatch[1]);
          if (behindMatch) behind = Number(behindMatch[1]);
        }
      }
      continue;
    }

    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1; // 跳过重命名的原路径 token
    }
    if (files.length >= MAX_STATUS_ENTRIES) {
      truncated = true;
      continue;
    }
    const isUntracked = x === '?' && y === '?';
    const isConflict =
      x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    const staged = !isUntracked && x !== ' ';
    const unstaged = isUntracked || y !== ' ';
    const status = isConflict
      ? 'conflicted'
      : isUntracked
        ? 'untracked'
        : classifyPorcelainCode(x !== ' ' ? x : y);
    files.push({ path: filePath, status, staged, unstaged });
  }

  return { isGitRepo: true, branch, detached, ahead, behind, files, truncated };
}

/** 暂存指定相对路径清单并写入脱敏审计日志。 */
export async function stageWorkspacePaths(
  workspaceRoot: string,
  rawPaths: readonly string[],
  logger?: EventLogger,
): Promise<void> {
  if (rawPaths.length === 0) return;
  const safePaths = rawPaths.map((p) => sanitizeGitRelativePath(workspaceRoot, p));
  await executeGit(
    {
      args: ['add', '--', ...safePaths],
      cwd: workspaceRoot,
      envOverrides: { GIT_LITERAL_PATHSPECS: '1' },
    },
    'git add',
    makeGitError,
  );
  logger?.recordAudit({
    level: 'info',
    sessionId: 'workbench',
    domain: 'host.worktree',
    event: 'git.staged',
    fields: { action: 'stage', count: safePaths.length },
  });
}

/** 取消暂存指定相对路径清单并写入脱敏审计日志。 */
export async function unstageWorkspacePaths(
  workspaceRoot: string,
  rawPaths: readonly string[],
  logger?: EventLogger,
): Promise<void> {
  if (rawPaths.length === 0) return;
  const safePaths = rawPaths.map((p) => sanitizeGitRelativePath(workspaceRoot, p));
  await executeGit(
    {
      args: ['reset', 'HEAD', '--', ...safePaths],
      cwd: workspaceRoot,
      allowedExitCodes: [0, 1],
      envOverrides: { GIT_LITERAL_PATHSPECS: '1' },
    },
    'git reset HEAD',
    makeGitError,
  );
  logger?.recordAudit({
    level: 'info',
    sessionId: 'workbench',
    domain: 'host.worktree',
    event: 'git.staged',
    fields: { action: 'unstage', count: safePaths.length },
  });
}

/**
 * 丢弃指定文件的未暂存改动（未跟踪文件经边界校验后删除，已跟踪文件执行 `git checkout --`）。
 * 调用方必须先通过桌面 `ConfirmDeck` 取得人工确认。
 */
export async function discardWorkspacePaths(
  workspaceRoot: string,
  items: readonly { readonly path: string; readonly untracked: boolean }[],
  logger?: EventLogger,
): Promise<void> {
  if (items.length === 0) return;
  const tracked: string[] = [];
  const untracked: string[] = [];
  for (const item of items) {
    const safe = sanitizeGitRelativePath(workspaceRoot, item.path);
    if (item.untracked) untracked.push(safe);
    else tracked.push(safe);
  }
  if (tracked.length > 0) {
    await executeGit(
      {
        args: ['checkout', '--', ...tracked],
        cwd: workspaceRoot,
        envOverrides: { GIT_LITERAL_PATHSPECS: '1' },
      },
      'git checkout --',
      makeGitError,
    );
  }
  if (untracked.length > 0) {
    // 后端二次核验目标确为未跟踪路径，杜绝客户端伪造 untracked: true 删除已跟踪文件
    const verifyRes = await executeGit(
      {
        args: ['ls-files', '--others', '--exclude-standard', '-z', '--', ...untracked],
        cwd: workspaceRoot,
        envOverrides: { GIT_LITERAL_PATHSPECS: '1' },
      },
      'git ls-files --others',
      makeGitError,
    );
    const verifiedUntracked = new Set(
      verifyRes.stdout
        .toString('utf8')
        .split('\0')
        .map((p) => p.replace(/\\/g, '/').trim())
        .filter(Boolean),
    );
    const canonicalRoot = fs.realpathSync.native(workspaceRoot);
    for (const rel of untracked) {
      const normalizedRel = rel.replace(/\/+$/, '');
      const isVerified =
        verifiedUntracked.has(normalizedRel) ||
        [...verifiedUntracked].some((p) => p.startsWith(`${normalizedRel}/`));
      if (!isVerified) {
        throw new GitWorkbenchError('GIT_PATH_INVALID', '目标并非未跟踪文件，拒绝删除');
      }
      const full = path.resolve(canonicalRoot, normalizedRel);
      if (!isWithinCanonicalRoot(canonicalRoot, full)) {
        throw new GitWorkbenchError('GIT_PATH_INVALID', '目标路径超出工作区根目录');
      }
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(full);
      } else {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
  }
  logger?.recordAudit({
    level: 'info',
    sessionId: 'workbench',
    domain: 'host.worktree',
    event: 'git.discarded',
    fields: { trackedCount: tracked.length, untrackedCount: untracked.length },
  });
}

/** 列出当前工作区本地分支列表及当前分支名。 */
export async function listWorkspaceBranches(
  workspaceRoot: string,
): Promise<GitWorkbenchBranchList> {
  const res = await executeGit(
    {
      args: ['for-each-ref', '--format=%(HEAD)\t%(refname:short)', 'refs/heads'],
      cwd: workspaceRoot,
      allowedExitCodes: [0, 128],
    },
    'git for-each-ref',
    makeGitError,
  );
  if (res.exitCode !== 0) return { current: '', branches: [] };
  let current = '';
  const branches: string[] = [];
  for (const line of res.stdout.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [headFlag, name] = line.split('\t');
    if (!name) continue;
    branches.push(name.trim());
    if (headFlag === '*') current = name.trim();
  }
  return { current, branches };
}

/** 安全切换工作区分支（不强制丢弃脏改动），并登记审计日志。 */
export async function checkoutWorkspaceBranch(
  workspaceRoot: string,
  branch: string,
  logger?: EventLogger,
): Promise<void> {
  const name = branch.trim();
  if (!name || name.startsWith('-') || /[\s~^:?*[\]\\]/.test(name)) {
    throw new GitWorkbenchError('GIT_BRANCH_INVALID', '非法的分支名称');
  }
  await executeGit({ args: ['checkout', name], cwd: workspaceRoot }, 'git checkout', makeGitError);
  logger?.recordAudit({
    level: 'info',
    sessionId: 'workbench',
    domain: 'host.worktree',
    event: 'git.branch_switched',
    fields: { action: 'checkout', branch: name },
  });
}

/** 基于当前 HEAD 新建并切换至新分支。 */
export async function createWorkspaceBranch(
  workspaceRoot: string,
  branch: string,
  logger?: EventLogger,
): Promise<void> {
  const name = branch.trim();
  if (!name || name.startsWith('-') || /[\s~^:?*[\]\\]/.test(name)) {
    throw new GitWorkbenchError('GIT_BRANCH_INVALID', '非法的分支名称');
  }
  await executeGit(
    { args: ['checkout', '-b', name], cwd: workspaceRoot },
    'git checkout -b',
    makeGitError,
  );
  logger?.recordAudit({
    level: 'info',
    sessionId: 'workbench',
    domain: 'host.worktree',
    event: 'git.branch_switched',
    fields: { action: 'create', branch: name },
  });
}

/**
 * 执行本地 `git commit -F -`（通过 stdin 传入提交信息，杜绝 shell 注入与跨平台引号问题）。
 * 审计日志仅记录短哈希，严禁写入提交正文以防泄露敏感信息。
 */
export async function commitWorkspaceChanges(
  workspaceRoot: string,
  message: string,
  logger?: EventLogger,
): Promise<{ readonly hash: string; readonly summary: string }> {
  const trimmed = message.trim();
  if (!trimmed) {
    throw new GitWorkbenchError('GIT_COMMIT_EMPTY', '提交信息不能为空');
  }
  await executeGit(
    { args: ['commit', '-F', '-'], cwd: workspaceRoot, input: `${trimmed}\n` },
    'git commit',
    makeGitError,
  );
  const head = await executeGit(
    { args: ['rev-parse', '--short', 'HEAD'], cwd: workspaceRoot },
    'git rev-parse HEAD',
    makeGitError,
  );
  const hash = head.stdout.toString('utf8').trim();
  const summary = trimmed.split(/\r?\n/)[0] ?? '';
  logger?.recordAudit({
    level: 'info',
    sessionId: 'workbench',
    domain: 'host.worktree',
    event: 'git.committed',
    fields: { hash },
  });
  return { hash, summary };
}

/**
 * 装配 AI 生成提交信息草稿所需的有界上下文：
 * - 读取工作区 `AGENTS.md`（若存在，截断至 4 KiB）；
 * - 读取最近 5 条提交标题用于对齐项目风格；
 * - 读取暂存区（或全部工作区）有界 Diff（总计 ≤ 32 KiB）。
 */
export async function buildCommitDraftContext(
  workspaceRoot: string,
  scope: 'staged' | 'all' = 'staged',
  signal?: AbortSignal,
): Promise<GitCommitDraftContext> {
  const status = await readWorkspaceGitStatus(workspaceRoot, signal);
  const canonicalRoot = fs.realpathSync.native(workspaceRoot);
  let guidelines: string | undefined;
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const file = path.join(canonicalRoot, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) continue;
      const realFile = fs.realpathSync.native(file);
      if (!isWithinCanonicalRoot(canonicalRoot, realFile)) continue;
      guidelines = redactCommonSecrets(
        fs.readFileSync(realFile, 'utf8').slice(0, MAX_AGENTS_COMMIT_SPEC_BYTES),
      );
      break;
    } catch {
      /* 忽略不存在或不可读的规范文件 */
    }
  }

  const logRes = await executeGit(
    {
      args: ['log', '--oneline', '-5'],
      cwd: workspaceRoot,
      allowedExitCodes: [0, 128],
      signal,
    },
    'git log',
    makeGitError,
  );
  const recentCommits =
    logRes.exitCode === 0
      ? logRes.stdout
          .toString('utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [];

  const diffArgs =
    scope === 'staged'
      ? ['diff', '--cached', '--stat', '-p', '--no-color']
      : ['diff', 'HEAD', '--stat', '-p', '--no-color'];
  const diffRes = await executeGit(
    {
      args: diffArgs,
      cwd: workspaceRoot,
      maxStdoutBytes: MAX_DIFF_SUMMARY_BYTES,
      allowedExitCodes: [0, 128],
      signal,
    },
    'git diff',
    makeGitError,
  );

  return {
    branch: status.branch,
    ...(guidelines ? { guidelines } : {}),
    recentCommits: recentCommits.map((line) => redactCommonSecrets(line)),
    diffSummary: redactCommonSecrets(diffRes.stdout.toString('utf8').trim()),
    truncated: diffRes.stdoutTruncated,
  };
}

/** 工作台 Git 操作门面对象（单符号聚合导出，保持 `internal.ts` 显式命名导出精简）。 */
export const gitWorkbench = {
  readStatus: readWorkspaceGitStatus,
  stage: stageWorkspacePaths,
  unstage: unstageWorkspacePaths,
  discard: discardWorkspacePaths,
  listBranches: listWorkspaceBranches,
  checkout: checkoutWorkspaceBranch,
  createBranch: createWorkspaceBranch,
  commit: commitWorkspaceChanges,
  buildCommitDraftContext,
} as const;
