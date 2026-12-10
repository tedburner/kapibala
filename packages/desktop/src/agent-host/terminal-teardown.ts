/**
 * 伪终端进程树回收辅助模块（供 `TerminalService.teardownEntry` 复用）。
 *
 * 失败边界与设计取舍：
 * - Windows 异步执行 `taskkill /T /F /PID <pid>` 并设 3s 超时封顶，避免同步调用阻塞 `agent-host` 事件循环；
 * - POSIX 优先向进程组 `-pid` 投递 `SIGTERM` 并在宽限后升级 `SIGKILL`，清理壳进程退出后遗留的后台孤儿进程，
 *   对已退出进程（`ESRCH`）静默容错。
 */

import { execFile } from 'node:child_process';

/**
 * 等待进程退出承诺在指定超时内落定；超时返回 `false` 并清理定时器句柄，防止挂起事件循环。
 */
export async function waitForExitWithTimeout(
  exitPromise: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    exitPromise.then(() => true),
    new Promise<boolean>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  return exited;
}

/**
 * Windows 下异步调用 `taskkill /T /F /PID <pid>` 清理伪终端整棵进程树（3s 超时封顶，绝不阻塞 `agent-host` 事件循环）。
 */
export function killWindowsProcessTree(pid: number, env: Record<string, string>): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 3_000);
    try {
      const child = execFile(
        'taskkill',
        ['/T', '/F', '/PID', String(pid)],
        { windowsHide: true, env },
        () => finish(),
      );
      child.on('error', finish);
    } catch {
      finish();
    }
  });
}

function sendPosixSignal(pid: number, signal: NodeJS.Signals, exited: boolean): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    if (!exited) {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        // 进程已退出（ESRCH）时忽略。
      }
    }
    return false;
  }
}

/**
 * POSIX 进程组兜底清理：无论 leader shell 是否已退出，先向进程组 `-pid` 发 `SIGTERM` 并在宽限后升级 `SIGKILL`，
 * 避免交互式终端中启动的后台子进程在壳进程退出后成为孤儿进程常驻。
 */
export async function killPosixProcessGroup(options: {
  readonly pid: number;
  readonly exited: boolean;
  readonly exitPromise?: Promise<void>;
}): Promise<void> {
  let exited = options.exited;
  const groupSignaled = sendPosixSignal(options.pid, 'SIGTERM', exited);
  if (!groupSignaled) return;
  if (options.exitPromise && !exited) {
    exited = await waitForExitWithTimeout(options.exitPromise, 200);
  } else {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  sendPosixSignal(options.pid, 'SIGKILL', exited);
  if (options.exitPromise && !exited) {
    await waitForExitWithTimeout(options.exitPromise, 200);
  }
}

/**
 * 按当前操作系统分派伪终端进程树兜底回收（Windows 走 `taskkill /T /F`，POSIX 走进程组 `SIGTERM -> SIGKILL`）。
 */
export async function killTerminalProcessTree(options: {
  readonly pid: number;
  readonly exited: boolean;
  readonly exitPromise?: Promise<void>;
  readonly env: Record<string, string>;
}): Promise<void> {
  if (process.platform === 'win32') {
    await killWindowsProcessTree(options.pid, options.env);
    return;
  }
  await killPosixProcessGroup(options);
}
