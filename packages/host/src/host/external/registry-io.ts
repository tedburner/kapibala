import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

const LOCK_RETRY_DELAY_MS = 15;
const RENAME_RETRY_ATTEMPTS = 3;
const SharedWaitCell = new Int32Array(new SharedArrayBuffer(4));

/** 同步短退避等待，供外部会话登记簿锁重试与 Windows 原子替换使用。 */
export function sleepSync(ms: number): void {
  Atomics.wait(SharedWaitCell, 0, 0, ms);
}

/** 截断字符串且避免切裂 UTF-16 高低代理对，防止 `JSON.stringify` 产出孤立代理字符。 */
export function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  if (maxUnits <= 0) return '';
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** Windows 下带短退避重试的原子重命名，规避杀软/索引器瞬时占用 `EPERM`/`EACCES`。 */
export function renameWithWindowsRetry(tempPath: string, targetPath: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tempPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EACCES') &&
        attempt < RENAME_RETRY_ATTEMPTS
      ) {
        sleepSync(LOCK_RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
}

/** 以 `0600` 权限先写临时文件再原子替换目标文件，保证异常中断时不破坏原文件。 */
export function writeFileAtomic0600(filePath: string, content: string): void {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameWithWindowsRetry(tempPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* ignore on Windows */
  }
}
