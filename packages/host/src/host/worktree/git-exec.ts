/**
 * @fileoverview 受管 Git Worktree 洁净子进程执行器与分支名规范化辅助函数。
 *
 * 安全不变量：
 * - 执行 `git` 子进程前统一剥离宿主继承的 `GIT_*`、`NODE_OPTIONS` 与 `ELECTRON_RUN_AS_NODE` 环境变量；
 * - 强制 `GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=""`、`windowsHide: true` 与 `shell: false`；
 * - Windows 自动前置 `-c core.longpaths=true`，防止深层 `node_modules` 或构建路径超出传统 260 字符上限。
 */

import { type RunGitOptions, type RunGitResult, executeGit } from '../git-exec.js';
import { WorktreeError } from './types.js';
export {
  buildGitEnv as buildWorktreeGitEnv,
  splitNulStrings,
  truncateUtf8Safe,
  type RunGitResult as RunWorktreeGitResult,
} from '../git-exec.js';

/** 工作树任务保留既有超时约定，取消由外层任务控制。 */
export type RunWorktreeGitOptions = Omit<RunGitOptions, 'signal'>;

/** 工作树使用用户身份并禁止文件监视器，错误仍归属工作树以便上层正确决定是否重试。 */
export async function runWorktreeGit(options: RunWorktreeGitOptions): Promise<RunGitResult> {
  const args = ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...options.args];
  return executeGit(
    { ...options, args },
    options.args.join(' '),
    (message, reason) =>
      new WorktreeError(
        reason === 'unavailable' ? 'WORKTREE_GIT_UNAVAILABLE' : 'WORKTREE_GIT_FAILED',
        message,
        reason === 'timeout' ? 'backoff' : undefined,
      ),
  );
}

/**
 * 将自由文本（任务描述或仓库目录名）压缩为 ≤ 36 字符的小写 ASCII 短段，并改写尾随 `.lock` 防碰撞 Git 引用锁文件。
 */
export function sanitizeWorktreeSlug(input: string | undefined, fallback = 'task'): string {
  if (!input) return fallback;
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.lock$/i, '-lock')
    .slice(0, 36)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}
