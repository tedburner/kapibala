import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpOAuthCredentialEnvelope, McpOAuthTokenPayload } from './types.js';

/** 可选的桌面 Electron safeStorage 编解码器（CLI / 纯 Node 端不注入）。 */
export interface SafeStorageCodec {
  encrypt(plaintext: string): string;
  decrypt(ciphertextBase64: string): string;
}

/** 读取凭据结果：明确区分正常读取、缺失与「由桌面加密托管、离线 CLI 不可覆盖」。 */
export type ReadOAuthCredentialResult =
  | { readonly status: 'missing' }
  | { readonly status: 'encrypted_by_desktop'; readonly issuer: string; readonly resource: string }
  | {
      readonly status: 'ok';
      readonly issuer: string;
      readonly resource: string;
      readonly updatedAt: number;
      readonly tokens: McpOAuthTokenPayload;
    };

/** 计算凭据隔离文件名哈希：`sha256(serverKey + '\0' + normalizedResourceUrl)`。 */
export function computeOAuthCredentialKey(serverKey: string, resourceUrl: string): string {
  const normalized = new URL(resourceUrl).toString().replace(/\/+$/, '');
  return createHash('sha256').update(`${serverKey}\0${normalized}`).digest('hex');
}

function writeAtomic0600(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = fs.openSync(tempPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, filePath);
}

/**
 * 远程 MCP OAuth 2.1 凭据隔离存储（`~/.kapibala/mcp-oauth/<hash>.json`）。
 *
 * 边界与所有权红线：
 * - 绝不写入项目目录；POSIX 强制 `0600` 权限；
 * - 桌面端写入 `storageKind: 'electron-safe-storage'`；离线 CLI 遇到桌面密文时绝不静默覆盖，
 *   除非用户显式执行 `reauth` 重建；
 * - 跨进程刷新通过 `<hash>.json.lock`（`wx` 独占锁）串行化「锁内重读 → 复用或刷新 → 原子落盘」，
 *   兼容 Refresh Token Rotation。
 */
export class McpOAuthCredentialStore {
  readonly baseDir: string;
  private readonly codec?: SafeStorageCodec;

  constructor(
    options: {
      readonly baseDir?: string;
      readonly homeDirectory?: string;
      readonly safeStorageCodec?: SafeStorageCodec;
    } = {},
  ) {
    this.baseDir = options.baseDir
      ? path.resolve(options.baseDir)
      : path.join(options.homeDirectory ?? os.homedir(), '.kapibala', 'mcp-oauth');
    this.codec = options.safeStorageCodec;
  }

  getCredentialPath(serverKey: string, resourceUrl: string): string {
    return path.join(this.baseDir, `${computeOAuthCredentialKey(serverKey, resourceUrl)}.json`);
  }

  /** 读取凭据；离线 CLI 读到桌面加密信封时返回 `encrypted_by_desktop`。 */
  read(serverKey: string, resourceUrl: string): ReadOAuthCredentialResult {
    const filePath = this.getCredentialPath(serverKey, resourceUrl);
    if (!fs.existsSync(filePath)) return { status: 'missing' };
    let raw: McpOAuthCredentialEnvelope;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as McpOAuthCredentialEnvelope;
    } catch {
      return { status: 'missing' };
    }
    if (raw.schemaVersion !== 1 || !raw.issuer || !raw.resource) {
      return { status: 'missing' };
    }
    if (raw.storageKind === 'electron-safe-storage') {
      if (!this.codec || typeof raw.payload !== 'string') {
        return { status: 'encrypted_by_desktop', issuer: raw.issuer, resource: raw.resource };
      }
      const tokens = JSON.parse(this.codec.decrypt(raw.payload)) as McpOAuthTokenPayload;
      return {
        status: 'ok',
        issuer: raw.issuer,
        resource: raw.resource,
        updatedAt: raw.updatedAt,
        tokens,
      };
    }
    if (typeof raw.payload === 'string') return { status: 'missing' };
    return {
      status: 'ok',
      issuer: raw.issuer,
      resource: raw.resource,
      updatedAt: raw.updatedAt,
      tokens: raw.payload,
    };
  }

  /**
   * 原子保存凭据；若磁盘上存在桌面加密信封且当前为无 codec 的 CLI，默认拒绝覆盖（需显式 `allowOverwriteDesktop: true`）。
   */
  save(
    serverKey: string,
    resourceUrl: string,
    entry: { readonly issuer: string; readonly tokens: McpOAuthTokenPayload },
    options: { readonly allowOverwriteDesktop?: boolean } = {},
  ): void {
    const filePath = this.getCredentialPath(serverKey, resourceUrl);
    if (!this.codec && !options.allowOverwriteDesktop && fs.existsSync(filePath)) {
      const existing = this.read(serverKey, resourceUrl);
      if (existing.status === 'encrypted_by_desktop') {
        throw new Error(
          'OAUTH_CREDENTIAL_OWNED_BY_DESKTOP: 当前凭据由桌面端加密托管，请在桌面端刷新或使用 --reauth 重建 CLI 凭据。',
        );
      }
    }
    const normalizedResource = new URL(resourceUrl).toString().replace(/\/+$/, '');
    const envelope: McpOAuthCredentialEnvelope = this.codec
      ? {
          schemaVersion: 1,
          storageKind: 'electron-safe-storage',
          issuer: entry.issuer,
          resource: normalizedResource,
          updatedAt: Date.now(),
          payload: this.codec.encrypt(JSON.stringify(entry.tokens)),
        }
      : {
          schemaVersion: 1,
          storageKind: 'plain',
          issuer: entry.issuer,
          resource: normalizedResource,
          updatedAt: Date.now(),
          payload: entry.tokens,
        };
    writeAtomic0600(filePath, `${JSON.stringify(envelope, null, 2)}\n`);
  }

  /** 删除指定服务器的本地 OAuth 凭据。 */
  delete(serverKey: string, resourceUrl: string): boolean {
    const filePath = this.getCredentialPath(serverKey, resourceUrl);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }

  /**
   * 跨进程文件锁刷新事务：在锁内重读最新凭据，若已被另一进程刷新且距过期 > 30s 直接复用，
   * 否则执行 `refreshFn` 并原子落盘，兼容 Refresh Token Rotation。
   */
  async withRefreshTransaction(
    serverKey: string,
    resourceUrl: string,
    expectedIssuer: string,
    refreshFn: (current: McpOAuthTokenPayload) => Promise<McpOAuthTokenPayload>,
    options: {
      readonly refreshMarginMs?: number;
      readonly lockWaitMs?: number;
      readonly staleLockMs?: number;
    } = {},
  ): Promise<{
    readonly status: 'refreshed' | 'reused' | 'issuer_changed' | 'needs_auth';
    readonly tokens?: McpOAuthTokenPayload;
  }> {
    const filePath = this.getCredentialPath(serverKey, resourceUrl);
    const lockPath = `${filePath}.lock`;
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + (options.lockWaitMs ?? 5_000);
    const staleMs = options.staleLockMs ?? 30_000;
    const owner = randomUUID();
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(
            fd,
            `${JSON.stringify({ pid: process.pid, owner, createdAt: Date.now() })}\n`,
          );
        } catch {
          /* 锁文件已独占创建，诊断载荷写入失败时在释放阶段不会误删他人锁。 */
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          try {
            const stat = fs.statSync(lockPath);
            if (Date.now() - stat.mtimeMs > staleMs) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {
            /* 锁文件已被释放，立即重试抢锁。 */
            continue;
          }
        }
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    try {
      const current = this.read(serverKey, resourceUrl);
      if (current.status !== 'ok') {
        return { status: 'needs_auth' };
      }
      if (current.issuer !== expectedIssuer) {
        return { status: 'issuer_changed' };
      }
      const margin = options.refreshMarginMs ?? 30_000;
      if (current.tokens.expiresAt && current.tokens.expiresAt - Date.now() > margin) {
        return { status: 'reused', tokens: current.tokens };
      }
      const nextTokens = await refreshFn(current.tokens);
      this.save(serverKey, resourceUrl, { issuer: expectedIssuer, tokens: nextTokens });
      return { status: 'refreshed', tokens: nextTokens };
    } finally {
      fs.closeSync(fd);
      try {
        // 仅当锁文件的 owner 与当前持有者一致时才 unlink，防止在锁被超时回收后误删新持有者的锁。
        const lockContent = fs.readFileSync(lockPath, 'utf8');
        const parsed = JSON.parse(lockContent) as { owner?: unknown };
        if (parsed.owner === owner) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        /* 锁文件已被替换或清理，忽略释放竞态。 */
      }
    }
  }
}
