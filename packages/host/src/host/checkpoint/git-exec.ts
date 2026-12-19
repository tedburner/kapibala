/**
 * @fileoverview Shadow Git 洁净子进程执行器、高危根目录门禁与 UTF-8 边界裁剪工具。
 *
 * 安全与跨平台约束：
 * - 严禁直接透传宿主 `process.env`：必须剥离全部继承的 `GIT_*` 仓库定位变量、`NODE_OPTIONS`
 *   与 `ELECTRON_RUN_AS_NODE`，防止父进程处在外层 Git Hook、子模块或 Electron 宿主时串改侧挂库；
 * - 统一注入 `GIT_TERMINAL_PROMPT=0` 与空 `GIT_ASKPASS`，杜绝子进程阻塞等待交互式凭据弹窗；
 * - Windows 强制启用 `-c core.longpaths=true` 与 `windowsHide: true`，且全程 `shell: false`。
 */

import { type RunGitOptions, type RunGitResult, buildGitEnv, executeGit } from '../git-exec.js';
export {
  splitNulStrings,
  truncateUtf8Safe,
  type RunGitOptions,
  type RunGitResult,
} from '../git-exec.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSamePath, toNativePhysicalPath } from '@kiturone/kapibala';
import { CheckpointError } from './types.js';

/** 禁止启用全盘扫描型检查点的用户目录相对子路径集合（仅精确匹配该目录自身，不拦截其下深层受管工作区或临时子目录）。 */
const UNSAFE_HOME_SUBDIRS = [
  'Desktop',
  'Documents',
  'Downloads',
  'Library',
  'AppData',
  path.join('AppData', 'Roaming'),
  path.join('AppData', 'Local'),
  path.join('AppData', 'LocalLow'),
] as const;

const POSIX_SYSTEM_ROOTS = [
  '/Users',
  '/home',
  '/etc',
  '/var',
  '/private/etc',
  '/private/var',
] as const;

/**
 * 构造供 `git` 子进程使用的洁净环境变量表。
 *
 * 前置约束：`overrides` 在清洗完成后叠加（如显式传入临时 `GIT_INDEX_FILE`），不会被误剥离；
 * 同时注入内部提交身份兜底，避免未配置全局 `~/.gitconfig` 的 CI 或新机器在 `commit-tree` 时报身份缺失。
 */
export function buildCleanGitEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  return buildGitEnv(baseEnv, { ...identity, ...overrides });
}

const identity = {
  GIT_AUTHOR_NAME: 'Kapibala Checkpoint',
  GIT_AUTHOR_EMAIL: 'checkpoint@kapibala.local',
  GIT_COMMITTER_NAME: 'Kapibala Checkpoint',
  GIT_COMMITTER_EMAIL: 'checkpoint@kapibala.local',
};

/**
 * 计算 `executionRoot` 的 16 位十六进制分桶摘要（`sha256_16`）。
 *
 * 约束：Windows 下统一折叠为正斜杠与小写，保证大小写变体或 8.3 短路径展开后落入同一检查点桶。
 */
export function computeExecutionRootHash(canonicalExecutionRoot: string): string {
  const normalized =
    process.platform === 'win32'
      ? canonicalExecutionRoot.replaceAll('\\', '/').toLowerCase()
      : canonicalExecutionRoot;
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * 将任意 `sessionId` 转换为合法、无目录穿越且无 Git 引用冲突的单一路径段。
 *
 * 取舍：对已是安全短 ASCII 标识符（字母数字、横杠、下划线）的会话 ID 保留可读前缀并附短摘要防碰撞，
 * 非法字符一律哈希化，杜绝 `..`、`.lock` 后缀或斜杠引发的 Git 引用 D/F 冲突。
 */
export function toSafeRefSegment(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
  const cleaned = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').replace(/\.lock$/i, '_lock');
  const prefix = cleaned.slice(0, 36) || 'session';
  return `${prefix}-${digest}`;
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

function normalizeWindowsDrivePath(value: string): string {
  const normalized = path.win32.normalize(value);
  return normalized.length > 3
    ? normalized.replace(/[\\/]+$/, '').toLowerCase()
    : normalized.toLowerCase();
}

function matchesUnsafeTarget(canonicalExecutionRoot: string, rawCandidate: string): boolean {
  if (!rawCandidate) return false;
  const rootIsWin = WINDOWS_DRIVE_PATH_RE.test(canonicalExecutionRoot);
  const candIsWin = WINDOWS_DRIVE_PATH_RE.test(rawCandidate);
  if (rootIsWin !== candIsWin) return false;
  if (rootIsWin && process.platform !== 'win32') {
    return (
      normalizeWindowsDrivePath(canonicalExecutionRoot) === normalizeWindowsDrivePath(rawCandidate)
    );
  }
  if (!path.isAbsolute(canonicalExecutionRoot) || !path.isAbsolute(rawCandidate)) {
    return false;
  }
  try {
    if (isSamePath(canonicalExecutionRoot, rawCandidate)) return true;
    const resolved = toNativePhysicalPath(path.resolve(rawCandidate));
    return isSamePath(canonicalExecutionRoot, resolved);
  } catch {
    return false;
  }
}

/**
 * 判定给定物理执行根是否属于禁止启用检查点的高危系统或个人根目录。
 *
 * 拦截范围（均采用精确目录身份比对，不误伤 `$HOME/AppData/Local/Temp/<dir>` 或 `~/.kapibala/workspaces/default` 等深层工作区）：
 * 1. 文件系统盘符根与 UNC 根（`/`、`C:\`）；
 * 2. 操作系统级共享根（`C:\Windows`、`C:\Users`、`/Users`、`/home`、`/etc`、`/var`）；
 * 3. 用户主目录 `$HOME` 本身、`%APPDATA%`、`%LOCALAPPDATA%`；
 * 4. `$HOME/{Desktop,Documents,Downloads,Library,AppData}` 及 `$HOME/AppData/{Roaming,Local,LocalLow}` 目录本身。
 */
export function isUnsafeCheckpointRoot(
  canonicalExecutionRoot: string,
  homeDir = os.homedir(),
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const parsed = path.parse(canonicalExecutionRoot);
  if (
    parsed.root === canonicalExecutionRoot ||
    path.dirname(canonicalExecutionRoot) === canonicalExecutionRoot
  ) {
    return true;
  }

  if (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(canonicalExecutionRoot)) {
    const driveRoot = parsed.root || 'C:\\';
    for (const sysCandidate of [
      path.win32.join(driveRoot, 'Windows'),
      path.win32.join(driveRoot, 'Users'),
      'C:\\Windows',
      'C:\\Users',
    ]) {
      if (matchesUnsafeTarget(canonicalExecutionRoot, sysCandidate)) {
        return true;
      }
    }
  }

  for (const posixRoot of POSIX_SYSTEM_ROOTS) {
    if (matchesUnsafeTarget(canonicalExecutionRoot, posixRoot)) {
      return true;
    }
  }

  for (const envKey of ['APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'SYSTEMROOT', 'WINDIR']) {
    const envVal = baseEnv[envKey]?.trim();
    if (envVal && matchesUnsafeTarget(canonicalExecutionRoot, envVal)) {
      return true;
    }
  }

  let canonicalHome: string;
  try {
    canonicalHome = toNativePhysicalPath(path.resolve(homeDir));
  } catch {
    return false;
  }

  if (isSamePath(canonicalExecutionRoot, canonicalHome)) {
    return true;
  }

  for (const sub of UNSAFE_HOME_SUBDIRS) {
    const candidate = path.join(canonicalHome, sub);
    if (matchesUnsafeTarget(canonicalExecutionRoot, candidate)) {
      return true;
    }
  }
  return false;
}

/**
 * 以 `shell: false` 启动洁净 `git` 子进程并采集二进制输出。
 *
 * 失败边界：
 * - 找不到 `git` 可执行文件（`ENOENT`）时抛 `CHECKPOINT_GIT_UNAVAILABLE`；
 * - 超时或收到 `AbortSignal` 时立即终止子进程并抛出带 `TIMEOUT` / `ABORTED` 语义的异常；
 * - 退出码不在 `allowedExitCodes`（默认 `[0]`）内时抛 `CHECKPOINT_GIT_FAILED`。
 */
export async function runGit(options: RunGitOptions): Promise<RunGitResult> {
  let effectiveCwd = options.cwd;
  if (effectiveCwd === undefined) {
    try {
      const procCwd = process.cwd();
      effectiveCwd = fs.existsSync(procCwd) ? procCwd : os.tmpdir();
    } catch {
      effectiveCwd = os.tmpdir();
    }
  }

  return executeGit(
    { ...options, cwd: effectiveCwd, envOverrides: { ...identity, ...options.envOverrides } },
    options.args[0] ?? '',
    (message, reason) => {
      if (reason === 'unavailable')
        return new CheckpointError('CHECKPOINT_GIT_UNAVAILABLE', message);
      if (reason === 'timeout')
        return Object.assign(new CheckpointError('CHECKPOINT_GIT_FAILED', message, 'backoff'), {
          isTimeout: true,
        });
      return new CheckpointError('CHECKPOINT_GIT_FAILED', message);
    },
  );
}
