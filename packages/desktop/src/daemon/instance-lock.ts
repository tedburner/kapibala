import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 实例发现文件记录：只包含非敏感端点与实例标识，严禁写入任何票据、密钥或挑战凭据。
 */
export interface DaemonDiscoveryRecord {
  readonly version: 1;
  readonly instanceId: string;
  readonly pid: number;
  readonly loopbackPort: number;
  readonly startedAt: number;
}

/** 互斥锁持有句柄；停机释放锁时校验 `instanceId`，避免误删新实例锁文件。 */
export interface DaemonLockHandle {
  readonly instanceId: string;
  readonly lockPath: string;
  readonly discoveryPath: string;
  writeDiscovery(loopbackPort: number): DaemonDiscoveryRecord;
  release(): void;
}

const LOCK_FILENAME = 'daemon.lock.json';
const DISCOVERY_FILENAME = 'daemon.discovery.json';

/**
 * 为指定数据目录获取单写入者互斥锁。
 *
 * 前置约束：每个数据目录同时只允许一个 Daemon 写入实例。
 * 失败边界：若锁文件已存在，只有经调用方提供的存活校验确认原实例已退出时才允许回收陈旧锁；
 *   禁止仅凭 PID 或端口覆盖存活实例或启动第二个写入者。
 */
export function acquireDaemonInstanceLock(
  dataDir: string,
  options?: {
    readonly instanceId?: string;
    readonly isPidAlive?: (pid: number) => boolean;
  },
): DaemonLockHandle {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, LOCK_FILENAME);
  const discoveryPath = path.join(dataDir, DISCOVERY_FILENAME);
  const instanceId = options?.instanceId ?? randomUUID();
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;

  const payload = JSON.stringify({
    version: 1,
    instanceId,
    pid: process.pid,
    startedAt: Date.now(),
  });

  const tryCreate = (): boolean => {
    // 先写同目录临时文件再原子硬链接（回退 wx 写入），消除 openSync 与 writeFileSync 之间崩溃留下 0 字节锁文件的窗口。
    const tmpPath = `${lockPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.linkSync(tmpPath, lockPath);
        return true;
      } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return false;
        // 某些文件系统不支持硬链接时回退到 O_CREAT|O_EXCL 独占写。
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, payload, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        return true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略临时文件清理失败
      }
    }
  };

  const STALE_ARTIFACT_MS = 10_000;
  const isStaleArtifact = (target: string): boolean => {
    try {
      return Date.now() - fs.statSync(target).mtimeMs >= STALE_ARTIFACT_MS;
    } catch {
      return false;
    }
  };

  if (!tryCreate()) {
    const existing = readLockRecord(lockPath);
    if (existing && isPidAlive(existing.pid)) throw new Error('DAEMON_ALREADY_RUNNING');
    if (!existing && !isStaleArtifact(lockPath)) throw new Error('DAEMON_ALREADY_RUNNING');
    // 多个回收者可能同时判死。只允许一个进入二次核验区，旧记录已变化时绝不删除；
    // 若先前回收者崩溃留下超时的 .recovery 目录，按 mtime 阈值自愈清理。
    const recovery = `${lockPath}.recovery`;
    try {
      fs.mkdirSync(recovery);
    } catch {
      if (!isStaleArtifact(recovery)) throw new Error('DAEMON_ALREADY_RUNNING');
      try {
        fs.rmdirSync(recovery);
        fs.mkdirSync(recovery);
      } catch {
        throw new Error('DAEMON_ALREADY_RUNNING');
      }
    }
    try {
      const latest = readLockRecord(lockPath);
      if (existing) {
        if (!latest || latest.instanceId !== existing.instanceId || latest.pid !== existing.pid)
          throw new Error('DAEMON_ALREADY_RUNNING');
      } else if (latest && isPidAlive(latest.pid)) {
        throw new Error('DAEMON_ALREADY_RUNNING');
      }
      fs.unlinkSync(lockPath);
      if (!tryCreate()) throw new Error('DAEMON_ALREADY_RUNNING');
    } finally {
      try {
        fs.rmdirSync(recovery);
      } catch {
        // 忽略回收目录清理失败
      }
    }
  }

  let released = false;
  return {
    instanceId,
    lockPath,
    discoveryPath,
    writeDiscovery(loopbackPort: number): DaemonDiscoveryRecord {
      if (released) throw new Error('DAEMON_LOCK_RELEASED');
      const record: DaemonDiscoveryRecord = {
        version: 1,
        instanceId,
        pid: process.pid,
        loopbackPort,
        startedAt: Date.now(),
      };
      const tmp = `${discoveryPath}.${instanceId}.tmp`;
      const payload = JSON.stringify(record);
      try {
        fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        try {
          fs.renameSync(tmp, discoveryPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EPERM' || code === 'EACCES') {
            // Windows 并发读取 discovery 文件时 rename 可能短暂 EPERM，退化为就地覆盖写并清理临时文件。
            fs.writeFileSync(discoveryPath, payload, { encoding: 'utf8', mode: 0o600 });
            fs.unlinkSync(tmp);
          } else {
            throw err;
          }
        }
      } catch (err) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // 忽略临时文件清理异常
        }
        throw err;
      }
      return record;
    },
    release(): void {
      if (released) return;
      released = true;
      const current = readLockRecord(lockPath);
      if (current?.instanceId === instanceId) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // 忽略已清理文件。
        }
      }
      const discovery = readDiscoveryRecord(dataDir);
      if (discovery?.instanceId === instanceId) {
        try {
          fs.unlinkSync(discoveryPath);
        } catch {
          // 忽略已清理文件。
        }
      }
    },
  };
}

/** 读取数据目录的实例发现文件；格式非法或缺失返回 `null`。 */
export function readDiscoveryRecord(dataDir: string): DaemonDiscoveryRecord | null {
  const discoveryPath = path.join(dataDir, DISCOVERY_FILENAME);
  if (!fs.existsSync(discoveryPath)) return null;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(discoveryPath, 'utf8'),
    ) as Partial<DaemonDiscoveryRecord>;
    if (
      parsed.version !== 1 ||
      typeof parsed.instanceId !== 'string' ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.loopbackPort !== 'number' ||
      typeof parsed.startedAt !== 'number'
    ) {
      return null;
    }
    return parsed as DaemonDiscoveryRecord;
  } catch {
    return null;
  }
}

function readLockRecord(
  lockPath: string,
): { readonly instanceId: string; readonly pid: number } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
      instanceId?: unknown;
      pid?: unknown;
    };
    if (typeof parsed.instanceId === 'string' && typeof parsed.pid === 'number') {
      return { instanceId: parsed.instanceId, pid: parsed.pid };
    }
    return null;
  } catch {
    return null;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
