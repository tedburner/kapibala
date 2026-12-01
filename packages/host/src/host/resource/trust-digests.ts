import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLockSync, writeTextFileAtomic } from './file-lock.js';

/**
 * 项目级敏感配置（`.kapibala/permissions.json` 与 `.kapibala/hooks.json`）共享的信任摘要存储。
 *
 * 安全不变量：
 * 1. 摘要账本严格存放于用户全局 `~/.kapibala/trust-digests.json`，**绝不写入项目目录内**，
 *    防止恶意仓库随源码预提交伪造的批准记录；
 * 2. 项目路径键统一经 `fs.realpathSync.native` 规范化（Windows 下折叠大小写），消除 8.3 短名与长路径失配；
 * 3. 读取遇到损坏 JSON 或非法字段时一律按未批准处理（fail-closed）；写入采用临时文件 + 原子重命名。
 */

/** 用户全局信任摘要账本文件名。 */
export const TRUST_DIGESTS_FILE = 'trust-digests.json';

/** 受 SHA-256 摘要门禁保护的项目级配置类别（`permissions.json` 与 M6 `hooks.json` 共用）。 */
export type TrustDigestKind = 'permissions' | 'hooks';

/** 单条已批准的项目文件 SHA-256 摘要记录。 */
export interface TrustDigestRecord {
  readonly kind: TrustDigestKind;
  readonly projectRoot: string;
  readonly sha256: string;
  readonly approvedAt: string;
}

interface TrustDigestsFile {
  version: 1;
  digests: Record<string, TrustDigestRecord>;
}

/**
 * 以 `fs.realpathSync.native` 统一规范化项目根路径身份；Windows 折叠盘符与路径大小写，
 * 避免 8.3 短名与长路径在信任键上发生静默失配。
 */
export function normalizeTrustProjectRoot(projectRoot: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(projectRoot);
  } catch {
    resolved = path.resolve(projectRoot);
  }
  const normalized = path.normalize(resolved).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 计算字符串或字节缓冲区的标准小写十六进制 SHA-256 摘要。 */
export function computeContentSha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** 计算磁盘文件的原始字节 SHA-256 摘要；文件不存在时返回 `undefined`。 */
export function computeFileSha256(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  return computeContentSha256(fs.readFileSync(filePath));
}

/** 构造项键：`<kind>:<normalizedProjectRoot>`。 */
function digestEntryKey(projectRoot: string, kind: TrustDigestKind): string {
  return `${kind}:${normalizeTrustProjectRoot(projectRoot)}`;
}

/**
 * 用户全局 `~/.kapibala/trust-digests.json` 读写器；每次查询实时读盘，外部修改立即生效。
 */
export class TrustDigestsStore {
  /** 摘要账本绝对路径（始终在用户全局 `.kapibala` 目录下）。 */
  readonly file: string;
  private readonly homeDir: string;

  constructor(options: { readonly homeDir?: string } = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.file = path.join(this.homeDir, '.kapibala', TRUST_DIGESTS_FILE);
  }

  /** 读取指定项目与配置类别的已批准摘要记录；损坏或缺失时返回 `undefined`。 */
  get(projectRoot: string, kind: TrustDigestKind): TrustDigestRecord | undefined {
    const data = this.readFileSafe();
    return data.digests[digestEntryKey(projectRoot, kind)];
  }

  /** 判断当前文件内容 SHA-256 是否与用户全局已批准记录严格一致。 */
  isApproved(projectRoot: string, kind: TrustDigestKind, currentSha256: string): boolean {
    if (!/^[a-f0-9]{64}$/i.test(currentSha256)) return false;
    const record = this.get(projectRoot, kind);
    return record?.sha256.toLowerCase() === currentSha256.toLowerCase();
  }

  /** 记录用户对指定项目配置文件当前 SHA-256 摘要的显式批准（互斥锁 + 原子落盘）。 */
  approve(projectRoot: string, kind: TrustDigestKind, sha256: string): TrustDigestRecord {
    if (!/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new Error('INVALID_DIGEST: SHA-256 摘要格式无效');
    }
    const normalizedRoot = normalizeTrustProjectRoot(projectRoot);
    const key = `${kind}:${normalizedRoot}`;
    const record: TrustDigestRecord = {
      kind,
      projectRoot: normalizedRoot,
      sha256: sha256.toLowerCase(),
      approvedAt: new Date().toISOString(),
    };
    return withFileLockSync(
      this.file,
      () => {
        const data = this.readFileSafe();
        data.digests[key] = record;
        this.writeFileAtomic(data);
        return record;
      },
      { busyCode: 'TRUST_DIGESTS_BUSY' },
    );
  }

  /** 撤销指定项目与类别的摘要批准记录（互斥锁 + 原子落盘）；存在并删除时返回 `true`。 */
  revoke(projectRoot: string, kind: TrustDigestKind): boolean {
    const key = digestEntryKey(projectRoot, kind);
    return withFileLockSync(
      this.file,
      () => {
        const data = this.readFileSafe();
        if (!Object.hasOwn(data.digests, key)) return false;
        delete data.digests[key];
        this.writeFileAtomic(data);
        return true;
      },
      { busyCode: 'TRUST_DIGESTS_BUSY' },
    );
  }

  private readFileSafe(): TrustDigestsFile {
    if (!fs.existsSync(this.file)) {
      return { version: 1, digests: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        (parsed as { version?: unknown }).version !== 1 ||
        typeof (parsed as { digests?: unknown }).digests !== 'object' ||
        (parsed as { digests?: unknown }).digests === null ||
        Array.isArray((parsed as { digests?: unknown }).digests)
      ) {
        return { version: 1, digests: {} };
      }
      const rawDigests = (parsed as { digests: Record<string, unknown> }).digests;
      const clean: Record<string, TrustDigestRecord> = {};
      for (const [key, value] of Object.entries(rawDigests)) {
        if (!value || typeof value !== 'object') continue;
        const item = value as Partial<TrustDigestRecord>;
        if (
          (item.kind === 'permissions' || item.kind === 'hooks') &&
          typeof item.projectRoot === 'string' &&
          typeof item.sha256 === 'string' &&
          /^[a-f0-9]{64}$/i.test(item.sha256) &&
          typeof item.approvedAt === 'string'
        ) {
          clean[key] = {
            kind: item.kind,
            projectRoot: item.projectRoot,
            sha256: item.sha256.toLowerCase(),
            approvedAt: item.approvedAt,
          };
        }
      }
      return { version: 1, digests: clean };
    } catch {
      return { version: 1, digests: {} };
    }
  }

  private writeFileAtomic(data: TrustDigestsFile): void {
    writeTextFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`);
  }
}
