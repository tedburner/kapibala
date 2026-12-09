import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 文件互斥锁配置项：支持自定义冲突错误码、最长等待退避时间与陈旧死锁回收阈值。 */
export interface FileLockOptions {
  /** 锁超时未释放时附在错误对象上的稳定业务错误码（默认 `'FILE_LOCK_BUSY'`）。 */
  readonly busyCode?: string;
  /** 竞争时的最大退避等待毫秒数（默认 `2_000`ms）；设为 `0` 时竞争立即报错。 */
  readonly maxWaitMs?: number;
  /**
   * 仅当锁文件 `mtime` 超过该阈值（默认 `60_000`ms）**且**记录的 `pid` 经 `process.kill(pid, 0)`
   * 明确返回 `ESRCH`（进程已不存在）时，才安全回收遗留死锁；存活进程绝不抢占。
   */
  readonly staleLockMs?: number;
}

const DEFAULT_STALE_LOCK_MS = 60_000;

/**
 * 安全回收崩溃进程遗留的陈旧锁文件。
 *
 * 严格前提（全部满足才允许删除）：
 * 1. 锁文件 `mtime` 已超过 `staleLockMs`（默认 60s）；
 * 2. 锁文件内记录了合法的 `pid` 与 `owner`；
 * 3. `process.kill(pid, 0)` 明确抛出 `ESRCH`（进程已彻底退出；`EPERM` 或无异常说明进程存活，绝不抢占）；
 * 4. 删除前再次核验 `owner` 未被并发进程替换。
 */
function tryRecoverStaleLock(lockPath: string, staleLockMs: number): boolean {
  if (!Number.isFinite(staleLockMs) || staleLockMs <= 0) return false;
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs <= staleLockMs) return false;
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
      pid?: unknown;
      owner?: unknown;
    };
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.owner !== 'string' ||
      !parsed.owner
    ) {
      return false;
    }
    try {
      process.kill(parsed.pid, 0);
      // 进程仍存活，严禁抢占
      return false;
    } catch (killErr) {
      if ((killErr as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH') {
        return false;
      }
    }
    // 再次核验 owner 未变更后回收
    const recheck = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { owner?: unknown };
    if (recheck.owner !== parsed.owner) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/** 进程内按规范化路径串行化的异步排班链，避免同进程并发 `Promise.all` 在锁文件上空转竞争。 */
const inProcessQueues = new Map<string, Promise<unknown>>();

function normalizeLockKey(targetFile: string): string {
  const resolved = path.resolve(targetFile);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isRetryableOpenError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY';
}

function isRetryableRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms: number): void {
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* 环境禁用 SharedArrayBuffer 时降级为短时自旋 */
    }
  }
}

function releaseOwnerLock(lockPath: string, descriptor: number, owner: string): void {
  try {
    fs.closeSync(descriptor);
  } catch {
    /* 忽略重复关闭 */
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { owner?: unknown };
    if (parsed.owner === owner) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    /* 锁已被移除、替换或损坏时保留现场，绝不误删他人锁 */
  }
}

/**
 * 在同目录随机临时文件落盘后原子发布；仅创建模式以硬链接保证目标已存在时拒绝覆盖。
 * 替换模式会有限重试 Windows 瞬态访问冲突，失败时清理临时文件并保留原文件。
 */
export function writeTextFileAtomic(
  targetFile: string,
  content: string,
  options: { readonly createOnly?: boolean } = {},
): void {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${targetFile}.${randomUUID().slice(0, 8)}.tmp`;
  let cleanup = true;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (options.createOnly) {
      fs.linkSync(tempPath, targetFile);
      return;
    }
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tempPath, targetFile);
        cleanup = false;
        return;
      } catch (error) {
        lastErr = error;
        if (!isRetryableRenameError(error) || attempt === 4) {
          throw error;
        }
        sleepSync(10 * (attempt + 1));
      }
    }
    throw lastErr;
  } finally {
    if (cleanup) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        /* 临时文件未建立或清理受系统限制。 */
      }
    }
  }
}

/**
 * 同步短事务互斥锁：通过独占创建 `<targetFile>.lock`（`wx` + 随机 `owner`）串行化读→改→原子写。
 *
 * 边界与保证：
 * - 竞争时在 `maxWaitMs` 内做短退避重试，超时抛带 `code` 的明确错误，绝不按 PID/mtime 强抢他人遗留锁；
 * - 释放时核验 `owner` 归属，避免异常场景误删并发进程的新锁。
 */
export function withFileLockSync<T>(
  targetFile: string,
  action: () => T,
  options: FileLockOptions = {},
): T {
  const busyCode = options.busyCode ?? 'FILE_LOCK_BUSY';
  const maxWaitMs = options.maxWaitMs ?? 2_000;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockPath = `${path.resolve(targetFile)}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const owner = randomUUID();
  const deadline = Date.now() + maxWaitMs;
  let descriptor: number | undefined;
  let attempt = 0;

  while (descriptor === undefined) {
    try {
      descriptor = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (!isRetryableOpenError(error)) throw error;
      if (
        (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST' &&
        tryRecoverStaleLock(lockPath, staleLockMs)
      ) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(
          new Error(`${busyCode}: 文件锁 ${lockPath} 正被占用，请稍后重试或确认写入进程已退出。`),
          { code: busyCode },
        );
      }
      const delay = Math.min(50, 5 + attempt * 5 + Math.floor(Math.random() * 5));
      attempt += 1;
      sleepSync(delay);
    }
  }

  let wroteOwner = false;
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ owner, pid: process.pid }));
    wroteOwner = true;
    return action();
  } finally {
    if (wroteOwner) {
      releaseOwnerLock(lockPath, descriptor, owner);
    } else {
      try {
        fs.closeSync(descriptor);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 异步文件互斥锁：同进程先经每文件 FIFO 队列排队，跨进程再通过独占 `owner` `.lock` 文件退避串行，
 * 确保并发 `Promise.all` 批次写入稳定串行、不丢更新且不误报伪 busy。
 */
export async function withFileLock<T>(
  targetFile: string,
  action: () => T | Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const key = normalizeLockKey(targetFile);
  const busyCode = options.busyCode ?? 'FILE_LOCK_BUSY';
  const maxWaitMs = options.maxWaitMs ?? 2_000;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;

  const previous = inProcessQueues.get(key) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = previous.catch(() => {}).then(() => current);
  inProcessQueues.set(key, tail);

  await previous.catch(() => {});

  try {
    const lockPath = `${path.resolve(targetFile)}.lock`;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

    const owner = randomUUID();
    const deadline = Date.now() + maxWaitMs;
    let descriptor: number | undefined;
    let attempt = 0;

    while (descriptor === undefined) {
      try {
        descriptor = fs.openSync(lockPath, 'wx', 0o600);
      } catch (error) {
        if (!isRetryableOpenError(error)) throw error;
        if (
          (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST' &&
          tryRecoverStaleLock(lockPath, staleLockMs)
        ) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw Object.assign(
            new Error(`${busyCode}: 文件锁 ${lockPath} 正被占用，请稍后重试或确认写入进程已退出。`),
            { code: busyCode },
          );
        }
        const delay = Math.min(50, 5 + attempt * 5 + Math.floor(Math.random() * 5));
        attempt += 1;
        await sleepAsync(delay);
      }
    }

    let wroteOwner = false;
    try {
      fs.writeFileSync(descriptor, JSON.stringify({ owner, pid: process.pid }));
      wroteOwner = true;
      return await action();
    } finally {
      if (wroteOwner) {
        releaseOwnerLock(lockPath, descriptor, owner);
      } else {
        try {
          fs.closeSync(descriptor);
        } catch {
          /* ignore */
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    releaseQueue();
    if (inProcessQueues.get(key) === tail) {
      inProcessQueues.delete(key);
    }
  }
}
