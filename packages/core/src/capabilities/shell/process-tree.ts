import { type ChildProcess, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ShellEnvironment } from './detect.js';

/**
 * 仅继承子进程执行所需的最小宿主环境变量白名单；
 * 彻底剥离 `NODE_OPTIONS`、`ELECTRON_RUN_AS_NODE` 及任意业务密钥变量，
 * 避免 Electron/宿主预加载垫片破坏子进程或泄漏用户凭据。
 */
export function limitedShellEnvironment(kind: ShellEnvironment['kind']): NodeJS.ProcessEnv {
  const allowed = [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'ComSpec',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'LANG',
    'LC_ALL',
    'TERM',
  ];
  const environment = Object.fromEntries(
    allowed.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
  );
  // WSL launcher 的诊断默认是 UTF-16LE，强制 UTF-8 后才可与 Linux 命令输出合并。
  if (kind === 'wsl') environment.WSL_UTF8 = '1';
  return environment;
}

/** 根据已发现的解释器种类构造非交互命令启动参数（禁用 profile/rc 漂移）。 */
export function buildShellInterpreterArgs(
  environment: ShellEnvironment,
  command: string,
): string[] {
  if (environment.kind === 'wsl') {
    const base = path.basename(environment.executable).toLowerCase();
    if (base === 'wsl' || base === 'wsl.exe') {
      return ['--exec', 'bash', '--noprofile', '--norc', '-c', command];
    }
    // 显式指定旧版 System32\bash.exe 时，该启动器会把参数拼进外层 Linux shell 二次求值；
    // 用单引号包裹内层 bash -c 载荷，防止 $var / $(...) / '$0' 在进入目标 bash 前被提前展开吞空。
    const escaped = command.replaceAll("'", "'\\''");
    return ['-c', `exec bash --noprofile --norc -c '${escaped}'`];
  }
  if (environment.kind === 'bash') {
    return ['--noprofile', '--norc', '-c', command];
  }
  const utf8 =
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ';
  return ['-NoProfile', '-NonInteractive', '-Command', utf8 + command];
}

/** 在 UTF-8 字符边界截断字节切片，避免截断多字节字符引入替换符并突破上限。 */
export function utf8Prefix(bytes: Buffer, limit: number): Buffer {
  let end = Math.min(bytes.length, limit);
  let start = end - 1;
  while (start >= 0 && (bytes[start]! & 0xc0) === 0x80) start--;
  if (start >= 0) {
    const lead = bytes[start]!;
    const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (start + length > end) end = start;
  }
  return bytes.subarray(0, end);
}

function getTaskkillPath(): string {
  if (process.platform !== 'win32') return 'taskkill';
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
  const candidate = path.join(systemRoot, 'System32', 'taskkill.exe');
  try {
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    /* Fall back to PATH */
  }
  return 'taskkill.exe';
}

/** Windows Git Bash / MSYS 进程组握手句柄；用于在 `taskkill` 之外一并回收重挂父进程的 MSYS 后代。 */
export interface NativeBashGroup {
  readonly environment: ShellEnvironment;
  readonly token: string;
  pid?: number;
  readonly ready: Promise<void>;
  accept: (text: string) => string;
}

/** 从解释器启动时的私有 stderr 握手取得 MSYS 进程组；不把握手内容回填模型。 */
export function createNativeBashGroup(environment: ShellEnvironment): NativeBashGroup | undefined {
  if (process.platform !== 'win32' || environment.kind !== 'bash') return undefined;
  let resolveReady: () => void = () => {};
  let pending = '';
  let accepted = false;
  const group: NativeBashGroup = {
    environment,
    token: randomUUID(),
    ready: new Promise<void>((resolve) => {
      resolveReady = resolve;
    }),
    accept(text) {
      if (accepted) return text;
      pending += text;
      const newline = pending.indexOf('\n');
      if (newline < 0) return '';
      accepted = true;
      const prefix = `${group.token}:`;
      const line = pending.slice(0, newline).trimEnd();
      const pid = line.startsWith(prefix) ? Number(line.slice(prefix.length)) : Number.NaN;
      if (Number.isSafeInteger(pid) && pid > 0) group.pid = pid;
      resolveReady();
      return group.pid ? pending.slice(newline + 1) : pending;
    },
  };
  return group;
}

/** 只向本次解释器报告的 MSYS 进程组发信号；失败不得作为退出证明。 */
function signalNativeBashGroup(group: NativeBashGroup, signal: 'TERM' | 'KILL'): boolean {
  if (!group.pid) return false;
  const result = spawnSync(
    group.environment.executable,
    ['--noprofile', '--norc', '-c', `kill -${signal} -- -${group.pid}`],
    { windowsHide: true, timeout: 3000, env: limitedShellEnvironment('bash') },
  );
  return result.status === 0;
}

/** Windows taskkill 无法覆盖已重挂父进程的 MSYS 后代，须同时核对 MSYS 进程组。 */
export function nativeBashGroupStopped(group: NativeBashGroup): boolean {
  if (!group.pid) return false;
  const result = spawnSync(group.environment.executable, ['--noprofile', '--norc', '-c', 'ps -l'], {
    windowsHide: true,
    timeout: 3000,
    encoding: 'utf8',
    env: limitedShellEnvironment('bash'),
  });
  if (result.status !== 0 || !result.stdout.includes('PGID')) return false;
  return !result.stdout.split('\n').some((line) => {
    const columns = line.trim().split(/\s+/);
    return /^\d+$/.test(columns[0] ?? '') && Number(columns[2]) === group.pid;
  });
}

/** 仅向已知仍可能存活的 Windows MSYS 进程组发送 TERM→KILL 信号并确认其清空，避免对已退出主进程的复用 PID 误调用 taskkill。 */
export async function terminateNativeBashGroup(group: NativeBashGroup): Promise<boolean> {
  if (!group.pid) return true;
  if (nativeBashGroupStopped(group)) return true;
  signalNativeBashGroup(group, 'TERM');
  const termDeadline = Date.now() + 500;
  while (Date.now() < termDeadline) {
    if (nativeBashGroupStopped(group)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  signalNativeBashGroup(group, 'KILL');
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline) {
    if (nativeBashGroupStopped(group)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * 温和终止子进程及其整棵进程树（POSIX 向负进程组发 SIGTERM；Windows 调 `taskkill /T /F` 并在 MSYS 下补发组信号）。
 * 返回 `true` 仅代表信号投递或目标已消失，调用方仍须等待 `close` 并经 `confirmProcessTreeStopped` 核验。
 */
export function stopProcessTree(child: ChildProcess, nativeGroup?: NativeBashGroup): boolean {
  if (!child.pid) return false;
  if (process.platform === 'win32') {
    // 必须先执行 taskkill /T /F 再发 MSYS 组信号：若先杀 MSYS bash 父进程，其下的原生 Win32 子进程（如 node.exe）
    // 会立即断链成孤儿导致后续 taskkill 无法按父 PID 枚举并遗留活进程锁住工作目录。
    const result = spawnSync(getTaskkillPath(), ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 3000,
    });
    const groupStopped = !nativeGroup || signalNativeBashGroup(nativeGroup, 'TERM');
    return groupStopped && (result.status === 0 || Boolean(nativeGroup));
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
    return true;
  } catch (error: unknown) {
    // 组可能先于本次信号消失（良性竞态）：此时已无进程可终止，交由 confirm 的 ESRCH 探活收口。
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    try {
      child.kill('SIGTERM');
    } catch {
      /* Already gone. */
    }
    return false;
  }
}

/** 强制终止子进程及其整棵进程树（POSIX SIGKILL / Windows `taskkill /T /F`）。 */
export function forceProcessTree(child: ChildProcess, nativeGroup?: NativeBashGroup): boolean {
  if (!child.pid) return false;
  if (process.platform === 'win32') {
    const result = spawnSync(getTaskkillPath(), ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 3000,
    });
    const groupStopped = !nativeGroup || signalNativeBashGroup(nativeGroup, 'KILL');
    return groupStopped && (result.status === 0 || Boolean(nativeGroup));
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    try {
      child.kill('SIGKILL');
    } catch {
      /* Already gone. */
    }
    return false;
  }
}

/** 判断进程组内是否仍有非僵尸成员；ps 执行失败时保守视为有活进程，ps 成功但无成员即已停止。 */
function groupHasLiveProcess(pgid: number): boolean {
  const result = spawnSync('ps', ['-axo', 'pgid=', 'stat='], { timeout: 2000, encoding: 'utf8' });
  if (result.status !== 0 || result.error) return true;
  for (const row of result.stdout.split('\n')) {
    const columns = row.trim().split(/\s+/);
    if (columns.length < 2 || Number(columns[0]) !== pgid) continue;
    if (!columns[1]!.startsWith('Z')) return true;
  }
  return false;
}

/** 在最多 1s 的核验窗口内确认目标进程树已无活跃成员。 */
export async function confirmProcessTreeStopped(
  child: ChildProcess,
  terminationSucceeded: boolean,
  nativeGroup?: NativeBashGroup,
): Promise<boolean> {
  if (!terminationSucceeded || !child.pid) return false;
  if (nativeGroup) {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      if (nativeBashGroupStopped(nativeGroup)) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }
  if (process.platform === 'win32') return true;
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    let exists: boolean;
    try {
      process.kill(-child.pid, 0);
      exists = true;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return true;
      if (code !== 'EPERM') return false;
      exists = true;
    }
    if (groupHasLiveProcess(child.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      continue;
    }
    return true;
  }
  return false;
}

/** 有界等待子进程 close 承诺；超时返回 `false`，不抛异常。 */
export function waitForClose(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), milliseconds);
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

/**
 * 一站式终止并确认回收整棵进程树（先 `stopProcessTree` 等待 2s，未退再 `forceProcessTree` 等待 3s），
 * 供 `ChildProcessRegistry`、`HooksConfigService` 超时强杀与 `run_command` 共用。
 */
export async function terminateProcessTree(
  child: ChildProcess,
  closePromise: Promise<unknown>,
  nativeGroup?: NativeBashGroup,
): Promise<boolean> {
  if (nativeGroup) await waitForClose(nativeGroup.ready, 1000);
  const stopped = stopProcessTree(child, nativeGroup);
  if (await waitForClose(closePromise, 2000)) {
    if (await confirmProcessTreeStopped(child, stopped, nativeGroup)) return true;
  }
  const forced = forceProcessTree(child, nativeGroup);
  if (!(await waitForClose(closePromise, 3000))) return false;
  return confirmProcessTreeStopped(child, forced, nativeGroup);
}
