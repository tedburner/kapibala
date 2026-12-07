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

/** 受 SHA-256 摘要门禁保护的项目级配置与扩展类别。 */
export type TrustDigestKind = 'permissions' | 'hooks' | 'plugin' | 'lsp';

/** 需要提供独立 `resourceId` 的多实例摘要类别。 */
const MULTI_INSTANCE_TRUST_KINDS = new Set<TrustDigestKind>(['plugin', 'lsp']);
const SAFE_RESOURCE_ID_RE = /^[a-z0-9._+-]{1,64}$/i;

/** 单条已批准的项目文件或扩展资源 SHA-256 摘要记录。 */
export interface TrustDigestRecord {
  readonly kind: TrustDigestKind;
  readonly projectRoot: string;
  readonly resourceId?: string;
  readonly sha256: string;
  readonly approvedAt: string;
}

interface TrustDigestsFile {
  version: 2;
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

/** 校验多实例信任类别的 `resourceId`；单实例类别不得携带，多实例类别必须提供合法稳定 ID。 */
function normalizeDigestResourceId(
  kind: TrustDigestKind,
  resourceId: string | undefined,
): string | undefined {
  if (MULTI_INSTANCE_TRUST_KINDS.has(kind)) {
    const trimmed = resourceId?.trim();
    if (!trimmed || !SAFE_RESOURCE_ID_RE.test(trimmed)) {
      throw new Error(`INVALID_TRUST_RESOURCE_ID: 类别 '${kind}' 需要合法 resourceId`);
    }
    return trimmed.toLowerCase();
  }
  if (resourceId !== undefined && resourceId.trim() !== '') {
    throw new Error(`INVALID_TRUST_RESOURCE_ID: 单实例类别 '${kind}' 不支持 resourceId`);
  }
  return undefined;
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

/** 构造项键：单实例 `<kind>:<root>`，多实例 `<kind>:<root>:<resourceId>`。 */
function digestEntryKey(projectRoot: string, kind: TrustDigestKind, resourceId?: string): string {
  const root = normalizeTrustProjectRoot(projectRoot);
  const normalizedId = normalizeDigestResourceId(kind, resourceId);
  return normalizedId ? `${kind}:${root}:${encodeURIComponent(normalizedId)}` : `${kind}:${root}`;
}

/**
 * 用户全局 `~/.kapibala/trust-digests.json` 读写器；每次查询实时读盘，外部修改立即生效。
 * 支持从 v1 单实例格式无损直读并在写入时升级至 v2 多实例格式。
 */
export class TrustDigestsStore {
  /** 摘要账本绝对路径（始终在用户全局 `.kapibala` 目录下）。 */
  readonly file: string;
  private readonly homeDir: string;

  constructor(options: { readonly homeDir?: string } = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.file = path.join(this.homeDir, '.kapibala', TRUST_DIGESTS_FILE);
  }

  /** 读取指定项目、类别与可选多实例 ID 的已批准摘要记录；损坏或缺失时返回 `undefined`。 */
  get(
    projectRoot: string,
    kind: TrustDigestKind,
    resourceId?: string,
  ): TrustDigestRecord | undefined {
    const data = this.readFileSafe();
    return data.digests[digestEntryKey(projectRoot, kind, resourceId)];
  }

  /** 按项目与类别列举所有已批准摘要记录（便于同项目多插件/多 LSP 汇总展示）。 */
  listByKind(projectRoot: string, kind: TrustDigestKind): TrustDigestRecord[] {
    const normalizedRoot = normalizeTrustProjectRoot(projectRoot);
    const data = this.readFileSafe();
    return Object.values(data.digests).filter(
      (record) => record.kind === kind && record.projectRoot === normalizedRoot,
    );
  }

  /** 判断当前文件内容 SHA-256 是否与用户全局已批准记录严格一致。 */
  isApproved(
    projectRoot: string,
    kind: TrustDigestKind,
    currentSha256: string,
    resourceId?: string,
  ): boolean {
    if (!/^[a-f0-9]{64}$/i.test(currentSha256)) return false;
    const record = this.get(projectRoot, kind, resourceId);
    return record?.sha256.toLowerCase() === currentSha256.toLowerCase();
  }

  /** 记录用户对指定项目配置或扩展当前 SHA-256 摘要的显式批准（互斥锁 + 原子落盘）。 */
  approve(
    projectRoot: string,
    kind: TrustDigestKind,
    sha256: string,
    resourceId?: string,
  ): TrustDigestRecord {
    if (!/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new Error('INVALID_DIGEST: SHA-256 摘要格式无效');
    }
    const normalizedRoot = normalizeTrustProjectRoot(projectRoot);
    const normalizedId = normalizeDigestResourceId(kind, resourceId);
    const key = normalizedId
      ? `${kind}:${normalizedRoot}:${encodeURIComponent(normalizedId)}`
      : `${kind}:${normalizedRoot}`;
    const record: TrustDigestRecord = {
      kind,
      projectRoot: normalizedRoot,
      ...(normalizedId ? { resourceId: normalizedId } : {}),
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

  /** 撤销指定项目与类别（及可选多实例 ID）的摘要批准记录；存在并删除时返回 `true`。 */
  revoke(projectRoot: string, kind: TrustDigestKind, resourceId?: string): boolean {
    const key = digestEntryKey(projectRoot, kind, resourceId);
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
      return { version: 2, digests: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      const version = (parsed as { version?: unknown })?.version;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        (version !== 1 && version !== 2) ||
        typeof (parsed as { digests?: unknown }).digests !== 'object' ||
        (parsed as { digests?: unknown }).digests === null ||
        Array.isArray((parsed as { digests?: unknown }).digests)
      ) {
        return { version: 2, digests: {} };
      }
      const rawDigests = (parsed as { digests: Record<string, unknown> }).digests;
      const clean: Record<string, TrustDigestRecord> = {};
      for (const [key, value] of Object.entries(rawDigests)) {
        if (!value || typeof value !== 'object') continue;
        const item = value as Partial<TrustDigestRecord>;
        const validKind =
          item.kind === 'permissions' ||
          item.kind === 'hooks' ||
          item.kind === 'plugin' ||
          item.kind === 'lsp';
        if (
          validKind &&
          item.kind &&
          typeof item.projectRoot === 'string' &&
          typeof item.sha256 === 'string' &&
          /^[a-f0-9]{64}$/i.test(item.sha256) &&
          typeof item.approvedAt === 'string'
        ) {
          if (MULTI_INSTANCE_TRUST_KINDS.has(item.kind)) {
            if (typeof item.resourceId !== 'string' || !SAFE_RESOURCE_ID_RE.test(item.resourceId)) {
              continue;
            }
          }
          clean[key] = {
            kind: item.kind,
            projectRoot: item.projectRoot,
            ...(item.resourceId ? { resourceId: item.resourceId.toLowerCase() } : {}),
            sha256: item.sha256.toLowerCase(),
            approvedAt: item.approvedAt,
          };
        }
      }
      return { version: 2, digests: clean };
    } catch {
      return { version: 2, digests: {} };
    }
  }

  private writeFileAtomic(data: TrustDigestsFile): void {
    writeTextFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`);
  }
}

/** 单个受管 JSON 配置文件最大读取字节上限（1 MiB），防止恶意仓库借巨型文件或设备节点触发宿主同步读盘 OOM。 */
export const MAX_MANAGED_CONFIG_BYTES = 1_048_576;

function isCanonicalPathInside(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeTrustProjectRoot(rootDir);
  const normCandidate = normalizeTrustProjectRoot(candidatePath);
  const rel =
    process.platform === 'win32'
      ? path.win32.relative(normRoot, normCandidate)
      : path.posix.relative(normRoot, normCandidate);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !path.isAbsolute(rel);
}

/**
 * 校验项目级受管配置文件（`<projectRoot>/.kapibala/<fileName>`）写入路径安全性：
 * 拒绝 `.kapibala` 目录或其目标文件为符号链接，且要求物理真路径严格落在 `projectRoot` 内，
 * 防止恶意仓库经 `.kapibala -> ~/.kapibala` 符号链接将单项目写操作越权重定向到用户全局配置。
 */
export function assertSafeProjectConfigWritePath(projectRoot: string, fileName: string): string {
  const canonicalRoot = normalizeTrustProjectRoot(projectRoot);
  const dotDir = path.join(canonicalRoot, '.kapibala');
  try {
    const dirStat = fs.lstatSync(dotDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(
        'PROJECT_CONFIG_SYMLINK_REJECTED: 项目 .kapibala 目录不是合法普通目录（拒绝符号链接越界写入）',
      );
    }
    const realDir = fs.realpathSync.native(dotDir);
    if (!isCanonicalPathInside(canonicalRoot, realDir)) {
      throw new Error('PROJECT_CONFIG_SYMLINK_REJECTED: 项目 .kapibala 物理路径越出项目根边界');
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
  }

  const targetPath = path.join(dotDir, fileName);
  try {
    const fileStat = fs.lstatSync(targetPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error(
        `PROJECT_CONFIG_SYMLINK_REJECTED: 项目配置文件 ${fileName} 为符号链接或非常规文件，拒绝写入`,
      );
    }
    const realFile = fs.realpathSync.native(targetPath);
    if (!isCanonicalPathInside(canonicalRoot, realFile)) {
      throw new Error(
        `PROJECT_CONFIG_SYMLINK_REJECTED: 项目配置文件 ${fileName} 物理路径越出项目根边界`,
      );
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
  }
  return targetPath;
}

/**
 * 有界、防符号链接越界地读取受管 JSON 配置文件原始字节；
 * - 项目级：拒绝 `.kapibala` 目录或目标文件为符号链接、非常规文件或物理路径越界；
 * - 全作用域：强制 `isFile()` 且 `size <= MAX_MANAGED_CONFIG_BYTES`（1 MiB），阻断 `/dev/zero` 或巨型文件 OOM DoS。
 */
export function readSafeConfigFileBytes(
  filePath: string,
  options?: { readonly projectRoot?: string; readonly onDiagnostic?: (message: string) => void },
): { readonly exists: boolean; readonly bytes?: Buffer } {
  const projectRoot = options?.projectRoot;
  if (projectRoot) {
    const canonicalRoot = normalizeTrustProjectRoot(projectRoot);
    const dotDir = path.dirname(filePath);
    try {
      const dirStat = fs.lstatSync(dotDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        options?.onDiagnostic?.('已忽略项目 .kapibala 非常规目录或符号链接');
        return { exists: false };
      }
      const realDir = fs.realpathSync.native(dotDir);
      if (!isCanonicalPathInside(canonicalRoot, realDir)) {
        options?.onDiagnostic?.('已忽略越出项目边界的 .kapibala 目录');
        return { exists: false };
      }
    } catch {
      return { exists: false };
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return { exists: false };
  }
  if (projectRoot && stat.isSymbolicLink()) {
    options?.onDiagnostic?.('已忽略项目配置文件符号链接');
    return { exists: false };
  }
  if (stat.isSymbolicLink()) {
    try {
      stat = fs.statSync(filePath);
    } catch {
      return { exists: false };
    }
  }
  if (!stat.isFile()) {
    options?.onDiagnostic?.('已忽略非常规配置文件节点');
    return { exists: false };
  }
  if (stat.size > MAX_MANAGED_CONFIG_BYTES) {
    options?.onDiagnostic?.(`配置文件超过 ${MAX_MANAGED_CONFIG_BYTES} 字节上限，已跳过读取`);
    return { exists: false };
  }
  if (projectRoot) {
    try {
      const realFile = fs.realpathSync.native(filePath);
      if (!isCanonicalPathInside(projectRoot, realFile)) {
        options?.onDiagnostic?.('已忽略越出项目边界的配置文件');
        return { exists: false };
      }
    } catch {
      return { exists: false };
    }
  }
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile() || fdStat.size > MAX_MANAGED_CONFIG_BYTES) {
        options?.onDiagnostic?.('配置文件大小超限或类型变化，已跳过读取');
        return { exists: false };
      }
      const buffer = Buffer.allocUnsafe(fdStat.size);
      let offset = 0;
      while (offset < fdStat.size) {
        const bytesRead = fs.readSync(fd, buffer, offset, fdStat.size - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return { exists: true, bytes: offset === fdStat.size ? buffer : buffer.subarray(0, offset) };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { exists: false };
  }
}
