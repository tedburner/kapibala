import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { Icon, IconButton } from '../../ui/index.js';

const BLOB_URL_CACHE_MAX = 32;
/** 渲染进程图片 data URL 内存缓存总字符软上限（~64 MiB），防止连续预览 32 张 10 MiB 原图占满堆内存。 */
const BLOB_URL_CACHE_MAX_CHARS = 64 * 1024 * 1024;
let blobUrlCacheTotalChars = 0;

/**
 * 进程内按 `blobSha256:mediaType` 缓存已读取的缩略图 data URL（LRU 上限 32 条且总字符 <= 64 MiB），
 * 避免虚拟列表重绘重复走 IPC，同时防止长会话大图无限常驻渲染进程内存。
 */
const BLOB_URL_CACHE = new Map<string, string>();

function getCachedBlobUrl(key: string): string | undefined {
  const hit = BLOB_URL_CACHE.get(key);
  if (hit === undefined) return undefined;
  BLOB_URL_CACHE.delete(key);
  BLOB_URL_CACHE.set(key, hit);
  return hit;
}

function setCachedBlobUrl(key: string, value: string): void {
  const prev = BLOB_URL_CACHE.get(key);
  if (prev !== undefined) {
    blobUrlCacheTotalChars -= prev.length;
    BLOB_URL_CACHE.delete(key);
  }
  if (value.length > BLOB_URL_CACHE_MAX_CHARS) return;
  BLOB_URL_CACHE.set(key, value);
  blobUrlCacheTotalChars += value.length;
  while (
    BLOB_URL_CACHE.size > BLOB_URL_CACHE_MAX ||
    blobUrlCacheTotalChars > BLOB_URL_CACHE_MAX_CHARS
  ) {
    const oldestKey = BLOB_URL_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = BLOB_URL_CACHE.get(oldestKey);
    if (oldestVal !== undefined) blobUrlCacheTotalChars -= oldestVal.length;
    BLOB_URL_CACHE.delete(oldestKey);
  }
}

/** 读取单个内容寻址图片 Blob 的浏览器安全 data URL（带 32 条 LRU 内存去重缓存）。 */
export function useBlobDataUrl(
  attachment: Pick<ViewImageAttachment, 'blobSha256' | 'mediaType'> | undefined,
  initialUrl?: string,
): string | undefined {
  const cacheKey = attachment ? `${attachment.blobSha256}:${attachment.mediaType}` : '';
  const [url, setUrl] = useState<string | undefined>(
    () => initialUrl ?? (cacheKey ? BLOB_URL_CACHE.get(cacheKey) : undefined),
  );

  useEffect(() => {
    if (initialUrl) {
      if (cacheKey) setCachedBlobUrl(cacheKey, initialUrl);
      setUrl(initialUrl);
      return;
    }
    if (!attachment) {
      setUrl(undefined);
      return;
    }
    const cached = getCachedBlobUrl(cacheKey);
    if (cached) {
      setUrl(cached);
      return;
    }
    // 缓存未命中时同步清空旧图 URL，避免切换图片或重用灯箱时旧图短暂闪现在新标题下方。
    setUrl(undefined);
    const reader =
      typeof window !== 'undefined' ? window.kapibala?.media?.readBlobDataUrl : undefined;
    if (!reader) return;
    let alive = true;
    void reader({
      blobSha256: attachment.blobSha256,
      mediaType: attachment.mediaType,
    })
      .then((loaded) => {
        if (!alive || !loaded) return;
        setCachedBlobUrl(cacheKey, loaded);
        setUrl(loaded);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [attachment, cacheKey, initialUrl]);

  return url;
}

/** 轻量原生 `<dialog>` 图片放大灯箱；不引入外部弹窗库，Esc 与关闭按钮均可无障碍收起。 */
export function ImageLightboxDialog({
  attachment,
  previewUrl,
  onClose,
}: {
  readonly attachment: ViewImageAttachment | null;
  readonly previewUrl?: string;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const src = useBlobDataUrl(attachment ?? undefined, previewUrl);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (attachment && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!attachment && el.open && typeof el.close === 'function') {
      el.close();
    }
  }, [attachment]);

  if (!attachment) return null;
  const label = attachment.name ?? attachment.mediaType;
  const dims =
    attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : '';

  return (
    <dialog
      ref={dialogRef}
      aria-label={t('thread.imagePreviewAria', { name: label })}
      className="kpbl-image-lightbox"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="kpbl-image-lightbox-body">
        <div className="kpbl-image-lightbox-head">
          <span className="truncate font-medium">
            {label}
            {dims ? ` (${dims})` : ''}
          </span>
          <IconButton
            size="xs"
            icon="x"
            aria-label={t('thread.closeLightboxAria')}
            onClick={onClose}
          />
        </div>
        {src ? (
          <img src={src} alt={label} className="kpbl-image-lightbox-img" />
        ) : (
          <div className="flex items-center justify-center p-6">
            <Icon name="image" size={24} />
          </div>
        )}
      </div>
    </dialog>
  );
}

function ThreadImageTile({
  attachment,
  compact,
  onOpen,
}: {
  readonly attachment: ViewImageAttachment;
  readonly compact?: boolean;
  readonly onOpen: (att: ViewImageAttachment, url?: string) => void;
}) {
  const { t } = useI18n();
  const src = useBlobDataUrl(attachment);
  const label = attachment.name ?? attachment.mediaType;
  const dims =
    attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : '';

  return (
    <button
      type="button"
      className="kpbl-thread-image-btn"
      aria-label={t('thread.imagePreviewAria', { name: label })}
      onClick={() => onOpen(attachment, src)}
    >
      {src ? (
        <img
          src={src}
          alt={label}
          data-compact={compact ? 'true' : 'false'}
          className="kpbl-thread-image-img"
        />
      ) : (
        <span className="inline-flex items-center gap-1.5 px-2 py-1">
          <Icon name="image" size={14} />
          <span>{label}</span>
        </span>
      )}
      <span className="kpbl-thread-image-caption">
        {label}
        {dims ? ` · ${dims}` : ''}
      </span>
    </button>
  );
}

/**
 * 会话气泡与右侧上下文浏览器共用的图片缩略图画廊；点击任意图片弹出原生灯箱预览。
 */
export function ImageAttachmentGallery({
  images,
  compact = false,
}: {
  readonly images?: readonly ViewImageAttachment[];
  readonly compact?: boolean;
}) {
  const [preview, setPreview] = useState<{
    readonly attachment: ViewImageAttachment;
    readonly url?: string;
  } | null>(null);

  if (!images || images.length === 0) return null;

  return (
    <>
      <div className="kpbl-thread-images">
        {images.map((img) => (
          <ThreadImageTile
            key={`${img.blobSha256}:${img.name ?? ''}`}
            attachment={img}
            compact={compact}
            onOpen={(attachment, url) => setPreview({ attachment, url })}
          />
        ))}
      </div>
      <ImageLightboxDialog
        attachment={preview?.attachment ?? null}
        previewUrl={preview?.url}
        onClose={() => setPreview(null)}
      />
    </>
  );
}
