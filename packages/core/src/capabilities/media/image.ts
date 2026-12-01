import path from 'node:path';
import { KapibalaError } from '../../errors/index.js';
import {
  IMAGE_MEDIA_TYPES,
  type ImageBlobResolver,
  type ImageBlock,
  type ImageMediaType,
} from '../../types/index.js';

/** 单张栅格图片二进制硬上限（10 MiB）；超过即拒绝入库或发送，避免撑爆进程与网关载荷。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** 纯 SDK 无宿主路径允许内联 Base64 承载的单图原始字节上限（5 MiB）。 */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** 单条用户消息或工具结果允许挂载的最大图片数量。 */
export const MAX_IMAGES_PER_MESSAGE = 5;

/** 受支持的图片 MIME 到标准存储扩展名的确定性映射。 */
export const IMAGE_EXTENSION_BY_MEDIA_TYPE: Readonly<Record<ImageMediaType, string>> =
  Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
  });

const IMAGE_FILE_EXTENSION_SET = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/**
 * 魔数嗅探结果：只信任文件头二进制签名解析出的真实 MIME 与像素尺寸，忽略外部文件名扩展名。
 */
export interface SniffedImageMetadata {
  readonly mediaType: ImageMediaType;
  readonly byteLength: number;
  readonly width?: number;
  readonly height?: number;
}

/**
 * 根据路径后缀快速判断文件是否为四大受支持栅格图之一；仅用于预检提示，绝不能替代魔数验真。
 */
export function isImageFilePath(filePath: string): boolean {
  const ext = path.extname(filePath.trim()).toLowerCase();
  return IMAGE_FILE_EXTENSION_SET.has(ext);
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function matchesAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function invalidImageError(code: string, message: string): KapibalaError {
  return new KapibalaError(message, { code, retryPolicy: 'never' });
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 24 || !matchesAscii(bytes, 12, 'IHDR')) {
    throw invalidImageError(
      'IMAGE_INVALID_HEADER',
      'PNG header is truncated or missing IHDR chunk',
    );
  }
  const width = readUInt32BE(bytes, 16);
  const height = readUInt32BE(bytes, 20);
  if (width === 0 || height === 0 || width > 65535 || height > 65535) {
    throw invalidImageError('IMAGE_INVALID_HEADER', 'PNG dimensions in IHDR are invalid');
  }
  return { width, height };
}

function parseGifDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 10) {
    throw invalidImageError('IMAGE_INVALID_HEADER', 'GIF header is truncated');
  }
  const width = readUInt16LE(bytes, 6);
  const height = readUInt16LE(bytes, 8);
  if (width === 0 || height === 0) {
    throw invalidImageError('IMAGE_INVALID_HEADER', 'GIF dimensions are invalid');
  }
  return { width, height };
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'JPEG marker stream is malformed');
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++]!;
    // 独立无长度标记（SOI/EOI/TEM/RST0..RST7）直接跳过；SOS/EOI 表示已离开帧头。
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'JPEG segment length is truncated');
    }
    const segLength = readUInt16BE(bytes, offset);
    if (segLength < 2 || offset + segLength > bytes.length) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'JPEG segment exceeds buffer length');
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLength < 7) {
        throw invalidImageError('IMAGE_INVALID_HEADER', 'JPEG SOF segment is truncated');
      }
      const height = readUInt16BE(bytes, offset + 3);
      const width = readUInt16BE(bytes, offset + 5);
      if (width === 0 || height === 0) {
        throw invalidImageError('IMAGE_INVALID_HEADER', 'JPEG dimensions in SOF are invalid');
      }
      return { width, height };
    }
    offset += segLength;
  }
  throw invalidImageError('IMAGE_INVALID_HEADER', 'JPEG stream does not contain a valid SOF frame');
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 16) {
    throw invalidImageError('IMAGE_INVALID_HEADER', 'WebP container header is truncated');
  }
  if (matchesAscii(bytes, 12, 'VP8 ')) {
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'WebP VP8 keyframe header is invalid');
    }
    const width = readUInt16LE(bytes, 26) & 0x3fff;
    const height = readUInt16LE(bytes, 28) & 0x3fff;
    if (width === 0 || height === 0) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'WebP VP8 dimensions are invalid');
    }
    return { width, height };
  }
  if (matchesAscii(bytes, 12, 'VP8L')) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'WebP VP8L header is invalid');
    }
    const bits = readUInt32LE(bytes, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (matchesAscii(bytes, 12, 'VP8X')) {
    if (bytes.length < 30) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'WebP VP8X header is truncated');
    }
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    if (width <= 0 || height <= 0 || width > 65535 || height > 65535) {
      throw invalidImageError('IMAGE_INVALID_HEADER', 'WebP VP8X dimensions are invalid');
    }
    return { width, height };
  }
  throw invalidImageError('IMAGE_INVALID_HEADER', 'Unsupported or corrupted WebP chunk header');
}

/**
 * 零依赖魔数嗅探与像素尺寸解析器。
 *
 * 前置约束与失败边界：
 * - 只检验二进制文件头签名（PNG / JPEG / GIF87a / GIF89a / WebP RIFF-WEBP），完全忽略文件名扩展名；
 * - 拒绝空文件、超出 `MAX_IMAGE_BYTES`（10 MiB）、伪装扩展名（如 HTML/PDF 改名 `.png`）及截断损坏的帧头；
 * - 任一校验不通过抛出 `KapibalaError`（`retryPolicy: 'never'`），禁止静默放行未知二进制。
 */
export function sniffImageMetadata(bytes: Uint8Array): SniffedImageMetadata {
  if (!bytes || bytes.byteLength === 0) {
    throw invalidImageError('IMAGE_EMPTY', 'Image buffer is empty');
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw invalidImageError(
      'IMAGE_TOO_LARGE',
      `Image exceeds maximum size of ${MAX_IMAGE_BYTES} bytes (${bytes.byteLength} bytes)`,
    );
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const { width, height } = parsePngDimensions(bytes);
    return { mediaType: 'image/png', byteLength: bytes.byteLength, width, height };
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const { width, height } = parseJpegDimensions(bytes);
    return { mediaType: 'image/jpeg', byteLength: bytes.byteLength, width, height };
  }
  // GIF87a / GIF89a
  if (matchesAscii(bytes, 0, 'GIF87a') || matchesAscii(bytes, 0, 'GIF89a')) {
    const { width, height } = parseGifDimensions(bytes);
    return { mediaType: 'image/gif', byteLength: bytes.byteLength, width, height };
  }
  // WebP: RIFF....WEBP
  if (matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP')) {
    const { width, height } = parseWebpDimensions(bytes);
    return { mediaType: 'image/webp', byteLength: bytes.byteLength, width, height };
  }
  throw invalidImageError(
    'IMAGE_UNSUPPORTED_FORMAT',
    'Unsupported image format: expected PNG, JPEG, GIF, or WebP magic header',
  );
}

/**
 * 估算单张图片的输入 Token 预算：已知像素宽高时按 `min(1600, ceil(w * h / 750))` 计算，
 * 缺省维度时按保守固定值 `1500` 计费，避免按 Base64 字符数高估上下文占用。
 */
export function estimateImageTokens(block: Pick<ImageBlock, 'width' | 'height'>): number {
  if (
    typeof block.width === 'number' &&
    typeof block.height === 'number' &&
    Number.isFinite(block.width) &&
    Number.isFinite(block.height) &&
    block.width > 0 &&
    block.height > 0
  ) {
    return Math.min(1600, Math.ceil((block.width * block.height) / 750));
  }
  return 1500;
}

/**
 * 将 `ImageBlock` 格式化为确定性的紧凑文本存根，用于滚动摘要与非视觉模型降级。
 */
export function formatImageTextPlaceholder(
  block: Pick<ImageBlock, 'mediaType' | 'width' | 'height' | 'name' | 'sourcePath'>,
  options?: { readonly unsupportedVision?: boolean; readonly reason?: string },
): string {
  const label = block.name || (block.sourcePath ? path.basename(block.sourcePath) : 'image');
  const dims =
    typeof block.width === 'number' && typeof block.height === 'number'
      ? `, ${block.width}x${block.height}`
      : '';
  if (options?.unsupportedVision) {
    return `[图片已省略: 当前模型不支持视觉输入 (${label}, ${block.mediaType}${dims})]`;
  }
  if (options?.reason) {
    return `[图片已省略: ${options.reason} (${label}, ${block.mediaType}${dims})]`;
  }
  return `[Attached image: ${label} (${block.mediaType}${dims})]`;
}

/**
 * 校验未知对象是否满足 `ImageBlock` 协议不变量：合法 MIME、字节预算与至少一项有效载荷引用（`blobSha256` 或内联 `data`）。
 */
export function isValidImageBlock(value: unknown): value is ImageBlock {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const block = value as ImageBlock;
  if (block.type !== 'image') return false;
  if (!IMAGE_MEDIA_TYPES.includes(block.mediaType)) return false;
  if (
    !Number.isSafeInteger(block.byteLength) ||
    block.byteLength <= 0 ||
    block.byteLength > MAX_IMAGE_BYTES
  ) {
    return false;
  }
  const hasSha = block.blobSha256 !== undefined;
  const hasData = block.data !== undefined;
  if (!hasSha && !hasData) return false;
  if (
    hasSha &&
    (typeof block.blobSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(block.blobSha256))
  ) {
    return false;
  }
  if (hasData) {
    if (typeof block.data !== 'string' || !block.data.trim()) return false;
    // Base64 编码膨胀率约 4/3，限制内联字符串上限对应 5 MiB 原始字节。
    if (block.data.length > Math.ceil((MAX_INLINE_IMAGE_BYTES * 4) / 3) + 16) return false;
  }
  if (
    block.width !== undefined &&
    (!Number.isSafeInteger(block.width) || block.width <= 0 || block.width > 65535)
  ) {
    return false;
  }
  if (
    block.height !== undefined &&
    (!Number.isSafeInteger(block.height) || block.height <= 0 || block.height > 65535)
  ) {
    return false;
  }
  if (block.name !== undefined && (typeof block.name !== 'string' || block.name.length > 256)) {
    return false;
  }
  if (
    block.sourcePath !== undefined &&
    (typeof block.sourcePath !== 'string' || block.sourcePath.length > 1024)
  ) {
    return false;
  }
  return true;
}

/**
 * 在 Provider 构造请求体瞬间按需解析 `ImageBlock` 的 Base64 载荷，绝不回写修改原始历史对象。
 * 缓存缺失或解析失败时返回 `undefined`，由上层优雅降级为文本占位而非中断整轮会话。
 */
export async function resolveImageBlockBase64(
  block: ImageBlock,
  resolver?: ImageBlobResolver,
): Promise<string | undefined> {
  if (typeof block.data === 'string' && block.data.trim().length > 0) {
    return block.data.trim();
  }
  if (!block.blobSha256 || !resolver) return undefined;
  try {
    const resolved = await resolver(block.blobSha256, block.mediaType);
    if (!resolved) return undefined;
    if (typeof resolved === 'string') return resolved.trim() || undefined;
    return Buffer.from(resolved).toString('base64');
  } catch {
    return undefined;
  }
}
