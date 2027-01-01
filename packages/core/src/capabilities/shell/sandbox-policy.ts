import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toNativePhysicalPath } from '../../context/workspace.js';

/** 沙箱提权级别：`network-only` 仅放宽网络仍保留文件隔离；`unsandboxed` 完全脱离内核沙箱。 */
export type SandboxEscalationLevel = 'none' | 'network-only' | 'unsandboxed';

/** 疑似命中 OS 内核沙箱拒绝时的维度分类，供宿主决定默认推荐的提权档位。 */
export type SandboxDenialReason = 'network' | 'filesystem' | 'unknown';

/** 跨平台 OS 沙箱探针结果。 */
export interface OsSandboxProbeResult {
  readonly available: boolean;
  readonly kind: 'seatbelt' | 'bwrap' | 'windows-mxc' | 'none';
  readonly supportsNetworkIsolation: boolean;
  readonly reason?: string;
}

/** 单次 shell 命令的 OS 级内核沙箱策略（零外部依赖纯数据模型）。 */
export interface OsSandboxPolicy {
  /** 沙箱模式：workspace-write（允许写工作区与受管临时目录）| read-only（全只读）。 */
  readonly mode: 'workspace-write' | 'read-only';
  /** 允许写入的物理根路径列表（均经 fs.realpathSync.native 规范化）。 */
  readonly writableRoots: readonly string[];
  /** 在可写根内强制降级为只读且禁止新建的敏感保护子路径（与 016 硬禁区同源）。 */
  readonly protectedReadOnlyPaths: readonly string[];
  /** 全平台强制禁止读取的高敏凭据路径（精确枚举，不整目录封锁 ~/.kapibala 以免冲突受管 Worktree）。 */
  readonly deniedReadPaths: readonly string[];
  /** 网络策略：denied（断网）| loopback（仅隔离环回）| allowed（放行网络）。 */
  readonly network: 'denied' | 'loopback' | 'allowed';
  /** 会话受管临时目录（用于 TMPDIR / TEMP，防止污染全局 /tmp）。 */
  readonly sessionTempDir: string;
}

/** `wrapSpawn` 返回的沙箱包装执行参数。 */
export interface WrappedSandboxSpawn {
  readonly executable: string;
  readonly args: string[];
  readonly env: Record<string, string | undefined>;
  /** 可选一次性 stdin 载荷，写入后立即关闭 stdin。 */
  readonly stdinPayload?: string;
  /** 进程退出后执行的资源清理回调（后台进程挂载到退出回收回调）。 */
  readonly cleanup?: () => Promise<void>;
}

/** 跨平台 OS 沙箱后端统一接口。 */
export interface OsSandboxBackend {
  readonly kind: 'seatbelt' | 'bwrap' | 'windows-mxc' | 'none';
  /** 声明本后端是否具备真实内核断网隔离能力（无能力时 network 类命令必须强制 ask）。 */
  readonly supportsNetworkIsolation: boolean;
  /** 启动前最小探针，结果在进程内缓存（超时不毒化缓存）。 */
  probe(): Promise<OsSandboxProbeResult>;
  /** 将目标解释器与参数包装为沙箱启动参数（绝不修改原始命令语义）。 */
  wrapSpawn(input: {
    executable: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string | undefined>;
    policy: OsSandboxPolicy;
  }): Promise<WrappedSandboxSpawn>;
  /** 基于退出码/stderr 特征判断是否疑似命中 OS 沙箱拒绝及拒绝维度。 */
  classifyDenial(
    exitCode: number | null,
    stderrTail: string,
  ): { denied: boolean; reason: SandboxDenialReason };
}

function tryRealpathNative(target: string): string {
  try {
    return toNativePhysicalPath(path.resolve(target));
  } catch {
    return path.resolve(target);
  }
}

/**
 * 收集工作区内的默认强制保护子路径。
 *
 * 注意：部分内核后端（bwrap）只能对启动时已存在的路径挂只读，缺失路径会被跳过——
 * 为缺失目标创建挂载点会穿透可写 bind 污染宿主工作区，而缺失路径本身不含可泄露机密。
 */
export function buildDefaultProtectedReadOnlyPaths(workspaceRoot: string): string[] {
  const root = tryRealpathNative(workspaceRoot);
  const paths = new Set<string>([
    path.join(root, '.git', 'hooks'),
    path.join(root, '.git', 'config'),
    path.join(root, '.kapibala'),
    path.join(root, '.agents'),
    path.join(root, '.env'),
  ]);
  try {
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith('.env.')) {
        paths.add(path.join(root, entry));
      }
    }
  } catch {
    /* 工作区目录不可枚举时仍保留核心硬禁路径集合。 */
  }
  return [...paths];
}

/**
 * 构造全平台精确枚举的高敏禁读路径列表。
 *
 * 设计取舍：
 * - 绝不整目录封锁 `~/.kapibala`，因为受管 Git Worktree 位于 `~/.kapibala/worktrees/<4hex>/<repo>`；
 * - 精确封锁凭据、配置、会话与定时任务目录，并对非当前工作区的其他 `~/.kapibala/worktrees/*` 做隔离。
 */
export function buildDefaultDeniedReadPaths(
  workspaceRoot: string,
  homeDir = os.homedir(),
): string[] {
  const home = tryRealpathNative(homeDir);
  const ws = tryRealpathNative(workspaceRoot);
  const denied = new Set<string>([
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.kube'),
    path.join(home, '.npmrc'),
    path.join(home, '.netrc'),
    path.join(home, '.kapibala', 'mcp-oauth'),
    path.join(home, '.kapibala', 'settings.json'),
    path.join(home, '.kapibala', 'cron'),
    path.join(home, '.kapibala', 'sessions'),
    path.join(home, '.kapibala', 'bots'),
  ]);
  // 额外遮蔽 ~/.kapibala 下 auth* 凭据文件与非当前会话的其他 worktree 桶。
  const kapibalaDir = path.join(home, '.kapibala');
  try {
    for (const name of fs.readdirSync(kapibalaDir)) {
      if (name.startsWith('auth')) {
        denied.add(path.join(kapibalaDir, name));
      }
    }
  } catch {
    /* ~/.kapibala 不存在时跳过动态枚举。 */
  }
  const worktreesDir = path.join(kapibalaDir, 'worktrees');
  try {
    for (const bucket of fs.readdirSync(worktreesDir)) {
      const bucketPath = tryRealpathNative(path.join(worktreesDir, bucket));
      const isCurrentWorktreeBucket =
        ws === bucketPath || ws.startsWith(`${bucketPath}${path.sep}`);
      if (!isCurrentWorktreeBucket) {
        denied.add(bucketPath);
      }
    }
  } catch {
    /* 无受管 worktrees 目录时跳过。 */
  }
  return [...denied];
}

/** 根据工作区根与提权级别构造默认 OS 沙箱策略。 */
export function buildDefaultSandboxPolicy(
  workspaceRoot: string,
  options: {
    readonly mode?: 'workspace-write' | 'read-only';
    readonly network?: 'denied' | 'loopback' | 'allowed';
    readonly sessionTempDir?: string;
    readonly homeDir?: string;
  } = {},
): OsSandboxPolicy {
  const root = tryRealpathNative(workspaceRoot);
  const sessionTempDir = tryRealpathNative(
    options.sessionTempDir ?? path.join(os.tmpdir(), 'kapibala-sandbox'),
  );
  return {
    mode: options.mode ?? 'workspace-write',
    writableRoots: options.mode === 'read-only' ? [sessionTempDir] : [root, sessionTempDir],
    protectedReadOnlyPaths: buildDefaultProtectedReadOnlyPaths(root),
    deniedReadPaths: buildDefaultDeniedReadPaths(root, options.homeDir),
    network: options.network ?? 'denied',
    sessionTempDir,
  };
}
