import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type EventLogger,
  IMAGE_EXTENSION_BY_MEDIA_TYPE,
  type ImageBlobResolver,
  type ImageBlobStager,
  type ImageBlock,
  type ImageMediaType,
  KapibalaError,
  MAX_IMAGE_BYTES,
  sniffImageMetadata,
} from '@kiturone/kapibala';

import { withFileLock } from '../resource/file-lock.js';

/** 内容寻址图片库默认总配额（512 MiB）；超出后按 LRU 自动清理最久未访问的未锁定文件。 */
export const DEFAULT_BLOB_STORE_MAX_BYTES = 512 * 1024 * 1024;
/** 基于文件自身时间戳的近期保护宽限窗（2 秒），在存在旧缓存时优先淘汰旧项，避免多图并发挂载同刻度误删。 */
const RECENT_FILE_GRACE_MS = 2_000;

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

interface BlobStoreRuntimeState {
  readonly activeStagingCounts: Map<string, number>;
  readonly recentTouchSeq: Map<string, number>;
  touchCounter: number;
}

const blobStoreStates = new WeakMap<BlobStore, BlobStoreRuntimeState>();

function getBlobStoreState(store: BlobStore): BlobStoreRuntimeState {
  let state = blobStoreStates.get(store);
  if (!state) {
    state = {
      activeStagingCounts: new Map(),
      recentTouchSeq: new Map(),
      touchCounter: 0,
    };
    blobStoreStates.set(store, state);
  }
  return state;
}

function markBlobRecentlyProtected(store: BlobStore, fileName: string): void {
  const state = getBlobStoreState(store);
  state.touchCounter += 1;
  state.recentTouchSeq.set(fileName, state.touchCounter);
  if (state.recentTouchSeq.size > 512) {
    const oldestKey = state.recentTouchSeq.keys().next().value;
    if (oldestKey !== undefined) state.recentTouchSeq.delete(oldestKey);
  }
}

/** `BlobStore` 构造参数；支持自定义主目录/存储目录、配额上限（单测友好）与 `core.media` 日志注入。 */
export interface BlobStoreOptions {
  readonly homeDir?: string;
  readonly blobsDir?: string;
  readonly maxTotalBytes?: number;
  readonly eventLogger?: EventLogger;
  readonly sessionId?: string;
}

/** 暂存图片时附带的可选展示元信息；不参与去重键，绝不写入日志的绝对路径。 */
export interface StageImageOptions {
  readonly name?: string;
  readonly sourcePath?: string;
  readonly sessionId?: string;
}

/**
 * 宿主内容寻址图片 Blob 存储库（`~/.kapibala/blobs/<sha256>.<ext>`）。
 *
 * 设计取舍与边界：
 * - 入库前一律调用 Core `sniffImageMetadata` 做魔数验真与 `10 MiB` 体积拦截，拒绝扩展名伪造与非栅格文件；
 * - 按 `sha256(bytes)` 原子写入（同目录临时文件 + rename）实现天然跨会话去重，会话 JSONL 只落盘轻量 `blobSha256`；
 * - 超过 `maxTotalBytes`（默认 `512 MiB`）时按 `atime`/`mtime` 执行 LRU 清理，跳过刚写入/刚读取的受保护文件；
 * - 所有运行日志均走 `core.media` 域且仅记录 `blobSha256` / `mediaType` / `byteLength`，严禁记录 Base64 或裸绝对路径。
 */
export class BlobStore {
  readonly blobsDir: string;
  readonly maxTotalBytes: number;
  private readonly eventLogger?: EventLogger;
  private readonly defaultSessionId: string;

  constructor(options: BlobStoreOptions = {}) {
    const homeDir = options.homeDir ?? os.homedir();
    this.blobsDir = options.blobsDir ?? path.join(homeDir, '.kapibala', 'blobs');
    this.maxTotalBytes =
      options.maxTotalBytes &&
      Number.isSafeInteger(options.maxTotalBytes) &&
      options.maxTotalBytes > 0
        ? options.maxTotalBytes
        : DEFAULT_BLOB_STORE_MAX_BYTES;
    this.eventLogger = options.eventLogger;
    this.defaultSessionId = options.sessionId ?? 'host-media';
  }

  private async log(
    level: 'info' | 'warn',
    event: string,
    fields: Record<string, unknown>,
    sessionId?: string,
  ): Promise<void> {
    if (!this.eventLogger) return;
    try {
      await this.eventLogger.record({
        level,
        domain: 'core.media',
        event,
        sessionId: sessionId ?? this.defaultSessionId,
        fields,
      });
    } catch {
      /* 运行日志写入异常不中断图片暂存与读取主流程 */
    }
  }

  private ensureDir(): void {
    fs.mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
  }

  /**
   * 按受控 `sha256`（64 位小写十六进制）与白名单 `mediaType` 推导磁盘绝对路径；
   * 拒绝任何路径遍历或非法哈希，杜绝任意文件读取。
   */
  resolveBlobPath(sha256: string, mediaType: ImageMediaType): string {
    if (!SHA256_PATTERN.test(sha256)) {
      throw new KapibalaError('Invalid image blob digest', {
        code: 'IMAGE_INVALID_DIGEST',
        retryPolicy: 'never',
      });
    }
    if (!Object.hasOwn(IMAGE_EXTENSION_BY_MEDIA_TYPE, mediaType)) {
      throw new KapibalaError('Unsupported image media type', {
        code: 'IMAGE_UNSUPPORTED_FORMAT',
        retryPolicy: 'never',
      });
    }
    const ext = IMAGE_EXTENSION_BY_MEDIA_TYPE[mediaType];
    return path.join(this.blobsDir, `${sha256}.${ext}`);
  }

  /**
   * 校验原始字节魔数并写入内容寻址库，返回不含 Base64 的轻量 `ImageBlock`。
   */
  async stageBytes(bytes: Uint8Array, options?: StageImageOptions): Promise<ImageBlock> {
    const meta = sniffImageMetadata(bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const targetPath = this.resolveBlobPath(sha256, meta.mediaType);
    this.ensureDir();

    let deduplicated = false;
    if (fs.existsSync(targetPath)) {
      deduplicated = true;
      try {
        const now = new Date();
        fs.utimesSync(targetPath, now, now);
      } catch {
        /* 更新访问时间失败不影响内容去重命中 */
      }
    } else {
      const tmpPath = path.join(this.blobsDir, `.tmp-${sha256.slice(0, 16)}-${randomUUID()}`);
      try {
        fs.writeFileSync(tmpPath, bytes, { mode: 0o600 });
        try {
          fs.renameSync(tmpPath, targetPath);
        } catch {
          // 并发写入同内容时以已有文件为准并清理临时文件。
          if (!fs.existsSync(targetPath)) {
            throw new KapibalaError('Failed to persist staged image blob', {
              code: 'IMAGE_STORAGE_FAILED',
              retryPolicy: 'never',
            });
          }
          deduplicated = true;
        }
      } finally {
        if (fs.existsSync(tmpPath)) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            /* 忽略残留临时文件清理异常 */
          }
        }
      }
    }

    const targetName = path.basename(targetPath);
    const runtimeState = getBlobStoreState(this);
    markBlobRecentlyProtected(this, targetName);
    runtimeState.activeStagingCounts.set(
      targetName,
      (runtimeState.activeStagingCounts.get(targetName) ?? 0) + 1,
    );
    try {
      if (!deduplicated) {
        await this.evictIfOverQuota(new Set([targetName]), options?.sessionId);
      }
    } finally {
      const remaining = (runtimeState.activeStagingCounts.get(targetName) ?? 1) - 1;
      if (remaining <= 0) runtimeState.activeStagingCounts.delete(targetName);
      else runtimeState.activeStagingCounts.set(targetName, remaining);
    }
    await this.log(
      'info',
      deduplicated ? 'media.blob_deduplicated' : 'media.blob_staged',
      {
        blobSha256: sha256,
        mediaType: meta.mediaType,
        byteLength: meta.byteLength,
      },
      options?.sessionId,
    );

    const safeName = options?.name?.trim()
      ? path.basename(options.name.trim()).slice(0, 256)
      : undefined;
    return {
      type: 'image',
      mediaType: meta.mediaType,
      blobSha256: sha256,
      byteLength: meta.byteLength,
      ...(meta.width !== undefined ? { width: meta.width } : {}),
      ...(meta.height !== undefined ? { height: meta.height } : {}),
      ...(safeName ? { name: safeName } : {}),
      ...(options?.sourcePath ? { sourcePath: options.sourcePath.slice(0, 1024) } : {}),
    };
  }

  /**
   * 解码 Base64（允许附带 `data:image/...;base64,` 前缀）后校验真实魔数并入库。
   */
  async stageBase64(base64Input: string, options?: StageImageOptions): Promise<ImageBlock> {
    const trimmed = base64Input.trim();
    const commaIdx = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1;
    const rawBase64 = commaIdx >= 0 ? trimmed.slice(commaIdx + 1).trim() : trimmed;
    if (!rawBase64) {
      throw new KapibalaError('Empty image payload', {
        code: 'IMAGE_EMPTY',
        retryPolicy: 'never',
      });
    }
    // 预检 Base64 字符串长度，避免解码远超 10 MiB 的恶意输入占用内存。
    const maxBase64Chars = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 64;
    if (rawBase64.length > maxBase64Chars) {
      throw new KapibalaError(`Image exceeds maximum size of ${MAX_IMAGE_BYTES} bytes`, {
        code: 'IMAGE_TOO_LARGE',
        retryPolicy: 'never',
      });
    }
    const bytes = Buffer.from(rawBase64, 'base64');
    return this.stageBytes(bytes, options);
  }

  /**
   * 从已通过调用方沙箱校验的本地文件路径读取字节、验证魔数并入库。
   */
  async stageFile(filePath: string, options?: StageImageOptions): Promise<ImageBlock> {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new KapibalaError('Target path is not a regular file', {
        code: 'IMAGE_INVALID_FILE',
        retryPolicy: 'never',
      });
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new KapibalaError(
        `Image exceeds maximum size of ${MAX_IMAGE_BYTES} bytes (${stat.size} bytes)`,
        { code: 'IMAGE_TOO_LARGE', retryPolicy: 'never' },
      );
    }
    const bytes = fs.readFileSync(filePath);
    return this.stageBytes(bytes, {
      name: options?.name ?? path.basename(filePath),
      sourcePath: options?.sourcePath,
      sessionId: options?.sessionId,
    });
  }

  /**
   * 按 `sha256` 与 `mediaType` 读取图片原始字节并刷新 LRU 访问时间；文件不存在返回 `undefined`。
   */
  async readBytes(sha256: string, mediaType: ImageMediaType): Promise<Buffer | undefined> {
    const targetPath = this.resolveBlobPath(sha256, mediaType);
    if (!fs.existsSync(targetPath)) return undefined;
    try {
      const stat = fs.statSync(targetPath);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) return undefined;
      const bytes = fs.readFileSync(targetPath);
      markBlobRecentlyProtected(this, path.basename(targetPath));
      try {
        const now = new Date();
        fs.utimesSync(targetPath, now, now);
      } catch {
        /* 忽略刷新时间戳失败 */
      }
      return bytes;
    } catch {
      return undefined;
    }
  }

  /** 读取图片并编码为纯 Base64 字符串（供 Provider 发送前瞬时注入）。 */
  async readBase64(sha256: string, mediaType: ImageMediaType): Promise<string | undefined> {
    const bytes = await this.readBytes(sha256, mediaType);
    return bytes ? bytes.toString('base64') : undefined;
  }

  /** 读取图片并编码为浏览器安全 `data:<mime>;base64,...` URL（供桌面端缩略图与预览）。 */
  async readDataUrl(sha256: string, mediaType: ImageMediaType): Promise<string | undefined> {
    const base64 = await this.readBase64(sha256, mediaType);
    return base64 ? `data:${mediaType};base64,${base64}` : undefined;
  }

  /** 构造传给 Core `AgentSession` / Provider 的按需解析器。 */
  createBlobResolver(): ImageBlobResolver {
    return (sha256, mediaType) => this.readBase64(sha256, mediaType);
  }

  /** 构造传给 Core `ToolExecutor` (`read_file`) 的受管图片暂存器。 */
  createBlobStager(sessionId?: string): ImageBlobStager {
    return (bytes, meta) =>
      this.stageBytes(bytes, {
        name: meta?.name,
        sourcePath: meta?.sourcePath,
        sessionId,
      });
  }

  /**
   * 超出配额时按最旧 `mtimeMs`/`atimeMs` 顺序淘汰非受保护文件，并记录脱敏淘汰统计。
   */
  private async evictIfOverQuota(
    protectedNames: ReadonlySet<string>,
    sessionId?: string,
  ): Promise<void> {
    if (!fs.existsSync(this.blobsDir)) return;
    // 经互斥锁串行淘汰，并结合近期保护宽限窗与在途引用计数防并发/多图挂载误删。
    const runtimeState = getBlobStoreState(this);
    const runEviction = async (): Promise<{ evictedCount: number; evictedBytes: number }> => {
      const now = Date.now();
      const entries: Array<{
        name: string;
        fullPath: string;
        size: number;
        lastUsedMs: number;
        touchSeq: number;
      }> = [];
      let totalBytes = 0;
      for (const dirent of fs.readdirSync(this.blobsDir, { withFileTypes: true })) {
        if (!dirent.isFile() || dirent.name.startsWith('.tmp-') || dirent.name.endsWith('.lock')) {
          continue;
        }
        const fullPath = path.join(this.blobsDir, dirent.name);
        try {
          const stat = fs.statSync(fullPath);
          totalBytes += stat.size;
          entries.push({
            name: dirent.name,
            fullPath,
            size: stat.size,
            lastUsedMs: Math.max(stat.atimeMs, stat.mtimeMs),
            touchSeq: runtimeState.recentTouchSeq.get(dirent.name) ?? 0,
          });
        } catch {
          /* 跳过并发删除条目 */
        }
      }
      if (totalBytes <= this.maxTotalBytes) return { evictedCount: 0, evictedBytes: 0 };
      entries.sort((a, b) => a.lastUsedMs - b.lastUsedMs || a.touchSeq - b.touchSeq);
      let evictedCount = 0;
      let evictedBytes = 0;
      const isHardProtected = (name: string): boolean =>
        protectedNames.has(name) || (runtimeState.activeStagingCounts.get(name) ?? 0) > 0;
      // 优先淘汰超出近期宽限窗的旧缓存；若仍超配额，再按顺序淘汰非在途保护项。
      const passes = [
        (entry: (typeof entries)[number]) => now - entry.lastUsedMs >= RECENT_FILE_GRACE_MS,
        () => true,
      ];
      const evicted = new Set<string>();
      for (const allowPass of passes) {
        if (totalBytes <= this.maxTotalBytes) break;
        for (const entry of entries) {
          if (totalBytes <= this.maxTotalBytes) break;
          if (evicted.has(entry.name) || isHardProtected(entry.name)) continue;
          if (!allowPass(entry)) continue;
          try {
            fs.unlinkSync(entry.fullPath);
            evicted.add(entry.name);
            totalBytes -= entry.size;
            evictedCount++;
            evictedBytes += entry.size;
          } catch {
            /* 跳过已被占用或移除的缓存项 */
          }
        }
      }
      return { evictedCount, evictedBytes };
    };

    let result = { evictedCount: 0, evictedBytes: 0 };
    try {
      result = await withFileLock(path.join(this.blobsDir, '.quota'), runEviction, {
        busyCode: 'BLOB_QUOTA_BUSY',
        maxWaitMs: 1_500,
      });
    } catch {
      /* 并发淘汰锁繁忙时交由持锁方完成本次清理，不阻塞当前暂存主流程 */
      return;
    }
    if (result.evictedCount > 0) {
      await this.log(
        'info',
        'media.blob_evicted',
        { count: result.evictedCount, byteLength: result.evictedBytes },
        sessionId,
      );
    }
  }
}
