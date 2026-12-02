import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useI18n } from '../../i18n.js';
import type { StagedImageAttachment } from '../../stores/index.js';
import { Button, Icon, IconButton } from '../../ui/index.js';
import { ImageLightboxDialog, useBlobDataUrl } from '../thread/ImageAttachmentGallery.js';
import type { PickerModelOption } from './ModelHarnessPicker.js';
import { MAX_COMPOSER_IMAGES, prepareImageForStaging } from './image-compress.js';

/** 输入坞图片附件暂存回调集合（可由外部单测注入，缺省直连 `window.kapibala.media`）。 */
export interface ComposerMediaBridge {
  readonly stageBlob?: (params: {
    readonly base64: string;
    readonly name?: string;
    readonly sourcePath?: string;
  }) => Promise<ViewImageAttachment>;
  readonly stageWorkspaceFile?: (params: {
    readonly workspaceId: string;
    readonly relativePath: string;
    readonly worktreeId?: string;
  }) => Promise<ViewImageAttachment>;
}

/**
 * 封装 `OmniComposer` 所需的粘贴、拖拽、文件选取与 `@` 工作区图片入库逻辑，
 * 避免 `OmniComposer.tsx` 体积越过单文件 450 行硬上限。
 */
export function useComposerImageStaging(options: {
  readonly staged: readonly StagedImageAttachment[];
  readonly disabled: boolean;
  readonly sessionKey?: string;
  readonly workspaceId?: string | null;
  readonly worktreeId?: string | null;
  readonly bridge?: ComposerMediaBridge;
  readonly onAdd: (item: StagedImageAttachment) => void;
}) {
  const { staged, disabled, sessionKey, workspaceId, worktreeId, bridge, onAdd } = options;
  const { t } = useI18n();
  const [dragging, setDragging] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [previewItem, setPreviewItem] = useState<StagedImageAttachment | null>(null);
  const countRef = useRef(staged.length);
  const inFlightCountRef = useRef(0);
  countRef.current = staged.length;

  useEffect(() => {
    void workspaceId;
    void sessionKey;
    setErrorText(null);
    setPreviewItem(null);
  }, [workspaceId, sessionKey]);

  const resolveStageBlob = () =>
    bridge?.stageBlob ??
    (typeof window !== 'undefined' ? window.kapibala?.media?.stageBlob : undefined);
  const resolveStageWsFile = () =>
    bridge?.stageWorkspaceFile ??
    (typeof window !== 'undefined' ? window.kapibala?.media?.stageWorkspaceFile : undefined);

  const stageFiles = async (files: readonly (Blob & { readonly name?: string })[]) => {
    if (disabled || files.length === 0) return;
    const stageBlob = resolveStageBlob();
    if (!stageBlob) return;
    setErrorText(null);
    let addedInBatch = 0;
    for (const file of files) {
      if (countRef.current + addedInBatch + inFlightCountRef.current >= MAX_COMPOSER_IMAGES) {
        setErrorText(t('composer.imageLimitWarning', { max: MAX_COMPOSER_IMAGES }));
        break;
      }
      inFlightCountRef.current += 1;
      try {
        const prepared = await prepareImageForStaging(file);
        const attachment = await stageBlob({ base64: prepared.base64, name: prepared.name });
        onAdd({ attachment, previewUrl: prepared.previewUrl });
        addedInBatch += 1;
      } catch (err) {
        setErrorText(
          t('composer.imageStageFailed', {
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
      }
    }
  };

  const stageWorkspaceImage = async (relativePath: string) => {
    if (disabled || !workspaceId) return;
    const stageWsFile = resolveStageWsFile();
    if (!stageWsFile) return;
    setErrorText(null);
    if (countRef.current + inFlightCountRef.current >= MAX_COMPOSER_IMAGES) {
      setErrorText(t('composer.imageLimitWarning', { max: MAX_COMPOSER_IMAGES }));
      return;
    }
    inFlightCountRef.current += 1;
    try {
      const attachment = await stageWsFile({
        workspaceId,
        relativePath,
        ...(worktreeId ? { worktreeId } : {}),
      });
      onAdd({ attachment });
    } catch (err) {
      setErrorText(
        t('composer.imageStageFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length === 0) {
      const rawFiles = Array.from(e.clipboardData?.files ?? []).filter((f) =>
        f.type.startsWith('image/'),
      );
      imageFiles.push(...rawFiles);
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void stageFiles(imageFiles);
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
      e.preventDefault();
      if (!dragging) setDragging(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (disabled) return;
    const files = Array.from(e.dataTransfer?.files ?? []).filter(
      (f) => f.type.startsWith('image/') || /\.(?:png|jpe?g|gif|webp)$/i.test(f.name),
    );
    if (files.length > 0) void stageFiles(files);
  };

  return {
    dragging,
    errorText,
    previewItem,
    setPreviewItem,
    stageFiles,
    stageWorkspaceImage,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}

function ImageChip({
  item,
  onRemove,
  onPreview,
}: {
  readonly item: StagedImageAttachment;
  readonly onRemove: () => void;
  readonly onPreview: () => void;
}) {
  const { t } = useI18n();
  const { attachment } = item;
  const thumbUrl = useBlobDataUrl(attachment, item.previewUrl);
  const label = attachment.name ?? attachment.mediaType;
  const dims =
    attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : '';

  return (
    <span className="kpbl-image-chip" data-testid="composer-image-chip">
      <button
        type="button"
        className="kpbl-image-thumb-btn"
        aria-label={t('composer.previewImageAria', { name: label })}
        onClick={onPreview}
      >
        {thumbUrl ? (
          <img src={thumbUrl} alt={label} className="kpbl-image-thumb" />
        ) : (
          <Icon name="image" size={14} />
        )}
      </button>
      <span className="kpbl-image-chip-meta">
        <span className="kpbl-image-chip-name">{label}</span>
        {dims ? <span className="kpbl-image-chip-dims">{dims}</span> : null}
      </span>
      <IconButton
        size="xs"
        icon="x"
        aria-label={t('composer.removeImageAria', { name: label })}
        onClick={onRemove}
      />
    </span>
  );
}

/** 底栏回形针选图按钮 + 隐藏文件输入控件。 */
export function AttachImageButton({
  disabled,
  onFilesSelected,
}: {
  readonly disabled: boolean;
  readonly onFilesSelected: (files: readonly File[]) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files ?? []);
    if (list.length > 0) onFilesSelected(list);
    e.target.value = '';
  };
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        onChange={handleChange}
      />
      <IconButton
        size="sm"
        variant="ghost"
        icon="paperclip"
        aria-label={t('composer.attachImageAria')}
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      />
    </>
  );
}

/**
 * 输入坞图片附件托盘、拖拽提示条与非视觉模型琥珀色警告横幅。
 * 当已挂载图片且当前本地模型 `supportsVision !== true` 时呈现非阻断提醒，支持一键切换已启用视觉模型。
 */
export function ComposerAttachmentsTray({
  staged,
  dragging,
  errorText,
  previewItem,
  selectedModel,
  selectedHarness,
  models,
  onRemove,
  onPreview,
  onClosePreview,
  onSelectModel,
}: {
  readonly staged: readonly StagedImageAttachment[];
  readonly dragging: boolean;
  readonly errorText: string | null;
  readonly previewItem: StagedImageAttachment | null;
  readonly selectedModel?: Pick<PickerModelOption, 'id' | 'name' | 'supportsVision'>;
  readonly selectedHarness?: { readonly id: string };
  readonly models: readonly PickerModelOption[];
  readonly onRemove: (blobSha256: string) => void;
  readonly onPreview: (item: StagedImageAttachment) => void;
  readonly onClosePreview: () => void;
  readonly onSelectModel?: (profileId: string) => void;
}) {
  const { t } = useI18n();
  const activeModel = selectedModel
    ? (models.find((m) => m.id === selectedModel.id) ?? selectedModel)
    : undefined;
  const showNonVisionBanner =
    staged.length > 0 &&
    !selectedHarness &&
    Boolean(activeModel) &&
    activeModel?.supportsVision !== true;
  const recommendedVisionModel = showNonVisionBanner
    ? models.find((m) => m.supportsVision === true)
    : undefined;

  return (
    <>
      {dragging ? (
        <div className="kpbl-drop-overlay">
          <Icon name="image" size={14} />
          <span>{t('composer.dropImageOverlay')}</span>
        </div>
      ) : null}

      {showNonVisionBanner && activeModel ? (
        <output className="kpbl-vision-banner" data-testid="composer-non-vision-banner">
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
            <Icon name="warning" size={14} />
            <span>{t('composer.nonVisionBanner', { model: activeModel.name })}</span>
          </span>
          {recommendedVisionModel && onSelectModel ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => onSelectModel(recommendedVisionModel.id)}
            >
              {t('composer.switchVisionModelBtn', { model: recommendedVisionModel.name })}
            </Button>
          ) : null}
        </output>
      ) : null}

      {staged.length > 0 ? (
        <div className="kpbl-image-tray" aria-label={t('composer.attachedImagesAria')}>
          {staged.map((item) => (
            <ImageChip
              key={item.attachment.blobSha256}
              item={item}
              onRemove={() => onRemove(item.attachment.blobSha256)}
              onPreview={() => onPreview(item)}
            />
          ))}
        </div>
      ) : null}

      {errorText ? (
        <div role="alert" className="kpbl-image-error">
          {errorText}
        </div>
      ) : null}

      <ImageLightboxDialog
        attachment={previewItem?.attachment ?? null}
        previewUrl={previewItem?.previewUrl}
        onClose={onClosePreview}
      />
    </>
  );
}
