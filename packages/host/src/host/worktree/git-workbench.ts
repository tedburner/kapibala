import {
  GitWorkbenchError,
  checkRoot,
  indexVersion,
  isWithinCanonicalRoot,
  makeGitError,
  requireRoot,
  sanitizeGitRelativePath,
} from './git-workbench-guards.js';
export { sanitizeGitRelativePath } from './git-workbench-guards.js';
import fs from 'node:fs';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import { executeGit, truncateUtf8Safe } from '../git-exec.js';
import { redactCommonSecrets } from '../redaction.js';

const MAX_STATUS_ENTRIES = 2000;
const MAX_AGENTS_COMMIT_SPEC_BYTES = 4 * 1024;
const MAX_DIFF_SUMMARY_BYTES = 32 * 1024;

/** 工作区 Git 状态中的单条文件项。 */
export interface GitWorkbenchFileItem {
  readonly path: string;
  readonly originalPath?: string;
  readonly status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
  readonly staged: boolean;
  readonly unstaged: boolean;
}

/** 轻量化工作台 Git 状态快照。 */
export interface GitWorkbenchStatus {
  readonly indexVersion?: string;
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
  readonly nextOffset?: number;
}

/** AI 生成提交信息草稿所需的有界只读上下文。 */
export interface GitCommitDraftContext {
  readonly branch: string;
  readonly guidelines?: string;
  readonly recentCommits: readonly string[];
  readonly diffSummary: string;
  readonly truncated: boolean;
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
  if (!(await checkRoot(workspaceRoot, signal))) {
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

  const before = await indexVersion(workspaceRoot, signal);
  const res = await executeGit(
    {
      args: ['status', '--porcelain=v1', '--untracked-files=all', '-b', '-z'],
      cwd: workspaceRoot,
      maxStdoutBytes: 2 * 1024 * 1024,
      signal,
    },
    'git status',
    makeGitError,
  );
  const tokens = res.stdout.toString('utf8').split('\0');
  tokens.pop(); // 尾项为空或被字节上限截断，均不能当作路径。
  const version = await indexVersion(workspaceRoot, signal);
  let branch = '';
  let detached = false;
  let ahead = 0;
  let behind = 0;
  const files: GitWorkbenchFileItem[] = [];
  let truncated = res.stdoutTruncated || !version || before !== version;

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
    let originalPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const source = tokens[++i];
      if (!source) {
        truncated = true;
        break;
      }
      if (x === 'R') originalPath = source;
    }
    if (
      filePath.includes('\uFFFD') ||
      originalPath?.includes('\uFFFD') ||
      filePath.length > 1024 ||
      filePath.endsWith('/')
    ) {
      truncated = true;
      continue;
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
    files.push({ originalPath, path: filePath, status, staged, unstaged });
  }

  return {
    indexVersion: version,
    isGitRepo: true,
    branch,
    detached,
    ahead,
    behind,
    files,
    truncated,
  };
}

/** 暂存指定相对路径清单并写入脱敏审计日志。 */
export async function stageWorkspacePaths(
  workspaceRoot: string,
  rawPaths: readonly string[],
  logger?: EventLogger,
): Promise<void> {
  if (rawPaths.length === 0) return;
  await requireRoot(workspaceRoot);
  const safePaths = rawPaths.map((p) => sanitizeGitRelativePath(workspaceRoot, p));
  // 字面路径仍会递归匹配目录。文件被替换时拒绝整批，避免误收同名目录下的新文件。
  for (const rel of safePaths) {
    if (fs.lstatSync(path.join(workspaceRoot, rel), { throwIfNoEntry: false })?.isDirectory())
      throw new GitWorkbenchError('GIT_PATH_INVALID', '目标已是目录，请刷新并逐个选择文件');
  }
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
  const status = await readWorkspaceGitStatus(workspaceRoot);
  if (!status.isGitRepo) throw makeGitError('当前目录不是 Git 仓库');
  const selected = new Set(safePaths);
  for (const file of status.files) {
    if (selected.has(file.path) && file.originalPath)
      selected.add(sanitizeGitRelativePath(workspaceRoot, file.originalPath));
  }
  await executeGit(
    {
      args: ['reset', '--', ...selected],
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
  await requireRoot(workspaceRoot);
  const tracked: string[] = [];
  const untracked: string[] = [];
  for (const item of items) {
    const safe = sanitizeGitRelativePath(workspaceRoot, item.path);
    const stat = fs.lstatSync(path.join(workspaceRoot, safe), { throwIfNoEntry: false });
    if (stat?.isDirectory()) throw makeGitError('不能丢弃目录，请逐个选择文件');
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
    if (verifyRes.stdoutTruncated) throw makeGitError('无法完整核验未跟踪文件');
    const verified = new Set(verifyRes.stdout.toString('utf8').split('\0'));
    for (const rel of untracked) {
      if (!verified.has(rel))
        throw new GitWorkbenchError('GIT_PATH_INVALID', '目标并非未跟踪文件，拒绝删除');
      // 仅 unlink 已确认的叶节点，目标变为目录时由系统拒绝，永不递归。
      fs.unlinkSync(path.resolve(workspaceRoot, sanitizeGitRelativePath(workspaceRoot, rel)));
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

/** 按引用名稳定分页。当前分支独立于页面，移除固定前缀以避免同名标签改变分支名。 */
export async function listWorkspaceBranches(
  workspaceRoot: string,
  offset = 0,
): Promise<GitWorkbenchBranchList> {
  if (!(await checkRoot(workspaceRoot))) return { current: '', branches: [] };
  const res = await executeGit(
    {
      args: [
        'for-each-ref',
        '--sort=refname',
        '--format=%(HEAD)\t%(refname:strip=2)',
        'refs/heads',
      ],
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
  const end = offset + 500;
  return {
    current,
    branches: branches.slice(offset, end),
    ...(end < branches.length ? { nextOffset: end } : {}),
  };
}

/** 安全切换工作区分支（不强制丢弃脏改动），并登记审计日志。 */
export async function checkoutWorkspaceBranch(
  workspaceRoot: string,
  branch: string,
  logger?: EventLogger,
): Promise<void> {
  await requireRoot(workspaceRoot);
  const name = branch.trim();
  if (!name || name.startsWith('-') || /[\s~^:?*[\]\\]/.test(name)) {
    throw new GitWorkbenchError('GIT_BRANCH_INVALID', '非法的分支名称');
  }
  await executeGit(
    { args: ['switch', '--no-overwrite-ignore', '--', name], cwd: workspaceRoot },
    'git checkout',
    makeGitError,
  );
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
  await requireRoot(workspaceRoot);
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
  expected?: { indexVersion: string; branch: string },
): Promise<{ readonly hash: string; readonly summary: string }> {
  const current = await readWorkspaceGitStatus(workspaceRoot);
  if (
    !current.isGitRepo ||
    current.truncated ||
    (expected &&
      (current.indexVersion !== expected.indexVersion || current.branch !== expected.branch))
  )
    throw makeGitError('暂存区或分支已变化，或列表不完整，请刷新后重新确认');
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
  const summary = trimmed.split(/\r?\n/)[0]?.slice(0, 512) ?? '';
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
  if (!status.isGitRepo) throw makeGitError('当前目录不是 Git 仓库');
  const canonicalRoot = fs.realpathSync.native(workspaceRoot);
  let guidelines: string | undefined;
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const file = path.join(canonicalRoot, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) continue;
      const realFile = fs.realpathSync.native(file);
      if (!isWithinCanonicalRoot(canonicalRoot, realFile)) continue;
      const fd = fs.openSync(realFile, 'r');
      try {
        const buf = Buffer.alloc(MAX_AGENTS_COMMIT_SPEC_BYTES + 1);
        const bytes = fs.readSync(fd, buf);
        guidelines = redactCommonSecrets(
          truncateUtf8Safe(buf.subarray(0, bytes), MAX_AGENTS_COMMIT_SPEC_BYTES).text,
        );
      } finally {
        fs.closeSync(fd);
      }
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
      args: [
        ...diffArgs,
        '--',
        '.',
        ':(exclude,glob)**/*.lock',
        ':(exclude,glob)**/*-lock.json',
        ':(exclude,glob)**/pnpm-lock.yaml',
      ],
      cwd: workspaceRoot,
      maxStdoutBytes: MAX_DIFF_SUMMARY_BYTES,
      allowedExitCodes: [0, 128],
      signal,
    },
    'git diff',
    makeGitError,
  );

  let truncated = diffRes.stdoutTruncated;
  const summary = diffRes.stdout
    .toString('utf8')
    .split(/(?=^diff --git )/m)
    .map((part) => {
      const chunk = truncateUtf8Safe(Buffer.from(part), 8192);
      truncated ||= chunk.truncated;
      return chunk.text;
    })
    .join('');
  return {
    branch: status.branch,
    ...(guidelines ? { guidelines } : {}),
    recentCommits: recentCommits.map((line) => redactCommonSecrets(line)),
    diffSummary: redactCommonSecrets(summary.trim()),
    truncated,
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
