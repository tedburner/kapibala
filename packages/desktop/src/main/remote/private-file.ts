import { randomUUID } from 'node:crypto';
import {
  constants,
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { protectWindowsIdentity } from './windows-acl.js';

const unavailable = () => new Error('REMOTE_STORAGE_UNAVAILABLE');

/** 仅处理远程目录内的固定文件名。初始化时先隔离目录，后续原子替换继承该目录的 DACL，避免每次更新活跃时间都启动 PowerShell。 */
export class PrivateRemoteFile {
  private readonly directory: string;
  private readonly inode: number;
  private readonly device: number;

  constructor(private readonly file: string) {
    this.directory = dirname(file);
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(this.directory);
      if (!stat.isDirectory()) throw unavailable();
      this.inode = stat.ino;
      this.device = stat.dev;
      if (process.platform === 'win32') protectWindowsIdentity(this.directory);
      else if ((stat.mode & 0o777) !== 0o700) chmodSync(this.directory, 0o700);
      this.checkDirectory();
    } catch {
      throw unavailable();
    }
  }

  /** 已隔离目录被替换或权限放宽时停止使用旧存储实例。 */
  private checkDirectory(): void {
    const stat = lstatSync(this.directory);
    if (
      !stat.isDirectory() ||
      stat.ino !== this.inode ||
      stat.dev !== this.device ||
      (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700)
    )
      throw unavailable();
  }

  /** 缺失表示首次初始化，链接、特殊文件和多重硬链接都视为不可用。 */
  private inspect() {
    this.checkDirectory();
    const stat = lstatSync(this.file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw unavailable();
    return stat;
  }

  /** 读取和权限复核使用同一文件描述符，拒绝检查和打开之间被替换的对象。 */
  read(): string | undefined {
    try {
      const stat = this.inspect();
      if (!stat) return undefined;
      if (process.platform === 'win32') protectWindowsIdentity(this.file);
      const fd = openSync(this.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fstatSync(fd);
        if (
          !opened.isFile() ||
          opened.nlink !== 1 ||
          opened.ino !== stat.ino ||
          opened.dev !== stat.dev
        )
          throw unavailable();
        if (process.platform !== 'win32' && ![0o400, 0o600].includes(opened.mode & 0o777)) {
          fchmodSync(fd, 0o600);
          if ((fstatSync(fd).mode & 0o777) !== 0o600) throw unavailable();
        }
        return readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      throw unavailable();
    }
  }

  /** 授权和主机列表在同目录独占创建临时文件，替换失败只清理本次成功创建的文件。 */
  replace(value: unknown): void {
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let owned = false;
    try {
      this.inspect();
      const fd = openSync(temporary, 'wx', 0o600);
      owned = true;
      try {
        writeFileSync(fd, JSON.stringify(value));
        const stat = fstatSync(fd);
        if (stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600))
          throw unavailable();
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.file);
    } catch {
      if (owned)
        try {
          unlinkSync(temporary);
        } catch {
          /* 不掩盖原始写入失败。 */
        }
      throw unavailable();
    }
  }
}
