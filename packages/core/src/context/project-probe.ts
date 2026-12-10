import { execFileSync } from 'node:child_process';
import { computeProjectKey, toNativePhysicalPath } from './workspace.js';

/** 会话桶的项目身份：会话按工作树根隔离存储在项目桶目录下。 */
export interface ProjectIdentity {
  /** 真实工作树根（非 Git 目录时为真实 cwd），作为会话归属与来源基准。 */
  projectRoot: string;
  /** 解析符号链接后的真实 cwd。 */
  cwd: string;
  /** 规范化根目录的 SHA-256，决定 ~/.kapibala/sessions 下的桶目录。 */
  projectKey: string;
  /** detached HEAD 或非 Git 目录时缺省。 */
  gitBranch?: string;
  /** true 表示 cwd 位于 Git 工作树内；同工作树子目录共用同一桶。 */
  gitWorktree?: boolean;
}

/**
 * 规范化项目根路径用于跨平台比较：Windows 统一转为 `/` 且忽略大小写，POSIX 保留大小写语义。
 *
 * 约束：必须与会话桶哈希、Header 归属校验保持一致，避免大小写或分隔符差异导致同仓误判。
 */
export function normalizedProjectRoot(root: string): string {
  return process.platform === 'win32' ? root.replaceAll('\\', '/').toLowerCase() : root;
}

/** 同 cwd 的 Git 探测短时 LRU 缓存：减少多工作区并发切换时重复拉起 Git 子进程。 */
const PROJECT_PROBE_TTL_MS = 10_000;
const PROJECT_PROBE_CACHE_LIMIT = 64;
const projectProbeCache = new Map<string, { at: number; identity: ProjectIdentity }>();

/**
 * 解析当前工作目录对应的历史会话桶项目身份，并带短时有界 LRU 缓存（TTL 10s，上限 64 项）。
 *
 * 设计取舍与失败边界：
 * - `mode === 'git'`（默认）将同 Git 工作树内的子目录归一到工作树根共桶；`mode === 'exact'` 保持显式根目录不向上提升；
 * - 非 Git 目录、detached HEAD 或 `git` 命令不可用时静默回退到真实 `cwd`，绝不抛错阻断会话创建；
 * - 每次返回浅拷贝对象，防止调用方就地修改污染共享缓存条目。
 */
export function resolveSessionProject(cwd: string, mode: 'git' | 'exact' = 'git'): ProjectIdentity {
  const realCwd = toNativePhysicalPath(cwd);
  const cacheKey = `${mode}\0${realCwd}`;
  const now = Date.now();
  const cached = projectProbeCache.get(cacheKey);
  // 只缓存短时间内的 cwd 探测结果：启动期与多工作区切换复用省掉重复 Git 子进程，跨时间仍按当前分支重新探测。
  if (cached && now - cached.at < PROJECT_PROBE_TTL_MS) {
    // 命中时刷新 LRU 顺序
    projectProbeCache.delete(cacheKey);
    projectProbeCache.set(cacheKey, cached);
    return { ...cached.identity };
  }
  if (cached) {
    projectProbeCache.delete(cacheKey);
  }
  let root = realCwd;
  let gitBranch: string | undefined;
  let gitWorktree = false;
  const remember = (identity: ProjectIdentity): ProjectIdentity => {
    if (projectProbeCache.size >= PROJECT_PROBE_CACHE_LIMIT) {
      const oldest = projectProbeCache.keys().next().value;
      if (oldest !== undefined) projectProbeCache.delete(oldest);
    }
    projectProbeCache.set(cacheKey, { at: Date.now(), identity });
    return { ...identity };
  };
  try {
    const gitRoot = toNativePhysicalPath(
      execFileSync('git', ['-C', realCwd, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
    if (mode === 'git') root = gitRoot;
    if (normalizedProjectRoot(gitRoot) !== normalizedProjectRoot(root))
      return remember({
        projectRoot: root,
        cwd: realCwd,
        projectKey: computeProjectKey(root),
      });
    gitWorktree = true;
    gitBranch =
      execFileSync('git', ['-C', realCwd, 'symbolic-ref', '--short', '-q', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || undefined;
  } catch {
    /* 非 Git 或 detached HEAD 保留已确定的工作树根。 */
  }
  return remember({
    projectRoot: root,
    cwd: realCwd,
    projectKey: computeProjectKey(root),
    gitBranch,
    gitWorktree,
  });
}
