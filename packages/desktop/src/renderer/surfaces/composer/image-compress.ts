/** 单条消息最多允许挂载的图片张数（与 Core `MAX_IMAGES_PER_MESSAGE` 保持一致）。 */
export const MAX_COMPOSER_IMAGES = 5;

/** 前端预缩放长边像素上限；超过时经原生 `OffscreenCanvas` 等比缩放以控制视觉 Token 与传输耗时。 */
export const MAX_COMPOSER_IMAGE_EDGE = 2000;

/** 前端触发自动缩放压缩的字节阈值（4.5 MiB）。 */
export const COMPRESS_THRESHOLD_BYTES = Math.floor(4.5 * 1024 * 1024);

const RASTER_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;

/** 判断工作区相对路径或文件名是否属于四大受支持栅格图后缀（仅用于前端预检，入库仍由宿主魔数验真）。 */
export function isRasterImagePath(filePath: string): boolean {
  return RASTER_EXT_RE.test(filePath.trim());
}

/** 将二进制字节安全编码为 Base64，按块拼接避免超大数组触发 `String.fromCharCode` 调用栈溢出。 */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** 读取 `Blob` 的全部字节；兼容标准 `blob.arrayBuffer()` 与 `FileReader` 环境（如部分测试 DOM）。 */
async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image blob'));
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error('Unexpected FileReader result'));
      }
    };
    reader.readAsArrayBuffer(blob);
  });
}

interface DownscaledImageResult {
  readonly bytes: Uint8Array;
  readonly mimeType: 'image/png' | 'image/jpeg';
}

async function downscaleViaCanvas(blob: Blob): Promise<DownscaledImageResult | undefined> {
  if (typeof createImageBitmap !== 'function') return undefined;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(blob);
    const { width, height } = bitmap;
    const needsResize =
      width > MAX_COMPOSER_IMAGE_EDGE ||
      height > MAX_COMPOSER_IMAGE_EDGE ||
      blob.size > COMPRESS_THRESHOLD_BYTES;
    if (!needsResize) return undefined;

    const scale = Math.min(1, MAX_COMPOSER_IMAGE_EDGE / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const outputType: 'image/png' | 'image/jpeg' =
      blob.type === 'image/png' && blob.size <= COMPRESS_THRESHOLD_BYTES
        ? 'image/png'
        : 'image/jpeg';

    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(targetWidth, targetHeight);
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      if (outputType === 'image/jpeg') {
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, targetWidth, targetHeight);
      }
      ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
      const outBlob = await canvas.convertToBlob({ type: outputType, quality: 0.86 });
      const actualMime: 'image/png' | 'image/jpeg' =
        outBlob.type === 'image/png' || outBlob.type === 'image/jpeg' ? outBlob.type : outputType;
      return { bytes: await readBlobBytes(outBlob), mimeType: actualMime };
    }

    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      if (outputType === 'image/jpeg') {
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, targetWidth, targetHeight);
      }
      ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
      const outBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, outputType, 0.86),
      );
      if (outBlob) {
        const actualMime: 'image/png' | 'image/jpeg' =
          outBlob.type === 'image/png' || outBlob.type === 'image/jpeg' ? outBlob.type : outputType;
        return { bytes: await readBlobBytes(outBlob), mimeType: actualMime };
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    bitmap?.close();
  }
}

/** 前端允许读取的最大原始图片体积（25 MiB），避免损坏超大文件直接撑爆渲染进程内存与分片上限。 */
const MAX_RAW_INPUT_BYTES = 25 * 1024 * 1024;
/** 经压缩后仍不可超过后端硬上限（10 MiB）。 */
const MAX_STAGED_IMAGE_BYTES = 10 * 1024 * 1024;

function inferImageMimeFromName(
  name?: string,
): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' {
  const lower = (name ?? '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

/**
 * 预处理用户粘贴/拖入/选取的图片：
 * - 若像素宽高超出 `2000px` 或体积超出 `4.5 MiB`，使用原生 `OffscreenCanvas`（或 `<canvas>`）等比缩放压缩；
 * - 否则保留原始无损字节编码为 Base64，同时按实际编码后的 MIME 类型返回轻量预览 `dataUrl`，
 *   避免重编码为 JPEG 后仍被标记成 `image/png`；对无法解码的超限大文件在分片上传前明确拦截。
 */
export async function prepareImageForStaging(
  file: Blob & { readonly name?: string },
): Promise<{ readonly base64: string; readonly name: string; readonly previewUrl?: string }> {
  if (file.size > MAX_RAW_INPUT_BYTES) {
    throw new Error('图片原始体积超过 25 MiB 上限，请先裁剪压缩后再添加。');
  }
  const resized = await downscaleViaCanvas(file);
  const bytes = resized ? resized.bytes : await readBlobBytes(file);
  if (bytes.byteLength > MAX_STAGED_IMAGE_BYTES) {
    throw new Error('图片压缩后仍超过 10 MiB 上限，请降低分辨率后重试。');
  }
  const base64 = bytesToBase64(bytes);
  const effectiveMimeType =
    resized?.mimeType ??
    (file.type && /^image\/(?:png|jpeg|gif|webp)$/i.test(file.type)
      ? file.type
      : inferImageMimeFromName(file.name));
  const name =
    file.name?.trim() ||
    `pasted-image.${effectiveMimeType === 'image/jpeg' ? 'jpg' : (effectiveMimeType.split('/')[1] ?? 'png')}`;
  return {
    base64,
    name,
    previewUrl: `data:${effectiveMimeType};base64,${base64}`,
  };
}
