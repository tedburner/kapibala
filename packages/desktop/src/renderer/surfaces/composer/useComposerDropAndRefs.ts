import {
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useI18n } from '../../i18n.js';
import {
  type ReferenceChip,
  type StagedImageAttachment,
  useSessionStore,
} from '../../stores/index.js';
import type { ActionMenuEntry } from '../../ui/index.js';
import { type ComposerMediaBridge, useComposerImageStaging } from './ComposerAttachments.js';
import { isRasterImagePath } from './image-compress.js';

/** 右侧 `FilesTree` 内部拖拽到输入框时使用的自定义 MIME 类型。 */
export const KPBL_INTERNAL_FILE_MIME = 'application/x-kpbl-file';

/** 经宿主校验或工作台内部解析后可转为文件胶囊的结构化文件描述。 */
export interface ResolvedDroppedFile {
  readonly path: string;
  readonly sourceProjectKey?: string;
  readonly projectName?: string;
  readonly isCrossProject?: boolean;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly preview?: string;
}

/** 宿主文件拖拽解析桥接接口（缺省时自动探测 `window.kapibala.reference.resolveFiles`）。 */
export interface ComposerFileDropBridge {
  readonly getPathForFile?: (file: File) => string | null;
  readonly resolveDroppedPaths?: (params: {
    readonly workspaceId: string;
    readonly paths: readonly string[];
  }) => Promise<{
    readonly accepted: readonly ResolvedDroppedFile[];
    readonly rejected?: readonly { readonly name: string; readonly reason: string }[];
  }>;
}

/**
 * 格式化文件胶囊可读标签（支持 `#L10` / `#L10-L25` 行段与跨项目名称前缀）。
 */
export function formatFileChipLabel(
  path: string,
  range?: { readonly startLine?: number; readonly endLine?: number },
  projectName?: string,
): string {
  const start = range?.startLine;
  const end = range?.endLine ?? start;
  const lineSuffix =
    start !== undefined && start > 0
      ? end !== undefined && end > start
        ? `#L${start}-L${end}`
        : `#L${start}`
      : '';
  const base = `${path}${lineSuffix}`;
  return projectName ? `${projectName}/${base}` : base;
}

/**
 * 将已校验的文件引用构造为结构化 `ReferenceChip`（`kind: 'file'`）。
 * 同项目同路径不同行段通过独立 `id` 与 `target` 区分，避免误去重丢失多处代码片段。
 */
export function buildFileReferenceChip(input: ResolvedDroppedFile): ReferenceChip {
  const start = input.startLine && input.startLine > 0 ? input.startLine : undefined;
  const end =
    start !== undefined && input.endLine && input.endLine >= start ? input.endLine : start;
  const rangePart =
    start !== undefined ? (end && end > start ? `#L${start}-L${end}` : `#L${start}`) : '';
  const projectScope = input.sourceProjectKey ?? 'current';
  const target = `${input.path}${rangePart}`;
  return {
    id: `file:${projectScope}:${target}`,
    kind: 'file',
    label: formatFileChipLabel(input.path, { startLine: start, endLine: end }, input.projectName),
    target,
    ...(input.preview ? { preview: input.preview } : {}),
    ...(input.sourceProjectKey ? { sourceProjectKey: input.sourceProjectKey } : {}),
    ...(input.projectName ? { projectName: input.projectName } : {}),
    ...(input.isCrossProject || input.projectName ? { isCrossProject: true } : {}),
    ...(start !== undefined ? { startLine: start } : {}),
    ...(end !== undefined ? { endLine: end } : {}),
  };
}

/**
 * 将拖入的文件列表按 MIME / 扩展名分流为光栅图片与非图片文件（文本/代码等）。
 */
export function classifyDroppedFiles(files: readonly File[]): {
  readonly images: File[];
  readonly nonImages: File[];
} {
  const images: File[] = [];
  const nonImages: File[] = [];
  for (const file of files) {
    if (file.type.startsWith('image/') || isRasterImagePath(file.name)) {
      images.push(file);
    } else {
      nonImages.push(file);
    }
  }
  return { images, nonImages };
}

/** 解析右侧 `FilesTree` 拖拽写入的 JSON 文件载荷。 */
export function parseInternalFileDropPayload(raw: string): ResolvedDroppedFile | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ResolvedDroppedFile>;
    if (typeof parsed.path !== 'string' || !parsed.path.trim()) return null;
    return {
      path: parsed.path.trim(),
      ...(typeof parsed.sourceProjectKey === 'string'
        ? { sourceProjectKey: parsed.sourceProjectKey }
        : {}),
      ...(typeof parsed.projectName === 'string' ? { projectName: parsed.projectName } : {}),
      ...(typeof parsed.startLine === 'number' ? { startLine: parsed.startLine } : {}),
      ...(typeof parsed.endLine === 'number' ? { endLine: parsed.endLine } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 统一接管输入框拖拽/粘贴分流与胶囊右键/点击操作（027 §1.3）：
 * - 光栅图片委托既有 `useComposerImageStaging`（外部代理不支持时提示并拦截）；
 * - 工作区 / 已信任项目文本文件（含 OS 拖拽与右侧 `FilesTree` 内部拖拽）转为 `ReferenceChip`；
 * - 提供胶囊菜单构建（打开源文件/源会话、复制路径、移除）。
 */
export function useComposerDropAndRefs(options: {
  readonly staged: readonly StagedImageAttachment[];
  readonly disabled: boolean;
  readonly isExternalHarness: boolean;
  readonly sessionKey?: string;
  readonly workspaceId?: string | null;
  readonly worktreeId?: string | null;
  readonly mediaBridge?: ComposerMediaBridge;
  readonly fileDropBridge?: ComposerFileDropBridge;
  readonly onAddImage: (item: StagedImageAttachment) => void;
  readonly onAddReferenceChip: (chip: ReferenceChip) => void;
  readonly onRemoveReferenceChip: (chipId: string) => void;
  readonly onOpenReferenceFile?: (chip: ReferenceChip) => void;
  readonly onOpenReferenceSession?: (chip: ReferenceChip) => void;
}) {
  const {
    staged,
    disabled,
    isExternalHarness,
    sessionKey,
    workspaceId,
    worktreeId,
    mediaBridge,
    fileDropBridge,
    onAddImage,
    onAddReferenceChip,
    onRemoveReferenceChip,
    onOpenReferenceFile,
    onOpenReferenceSession,
  } = options;
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [dragging, setDragging] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);

  const img = useComposerImageStaging({
    staged,
    disabled: disabled || isExternalHarness,
    sessionKey,
    workspaceId,
    worktreeId,
    bridge: mediaBridge,
    onAdd: onAddImage,
  });

  const resolveOsDroppedFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0) return;
      if (!workspaceId) {
        setDropError(
          isEn
            ? 'Select a trusted workspace before dropping files.'
            : '请先选择已信任项目后再拖入代码文件。',
        );
        return;
      }

      const kapibalaWin = typeof window !== 'undefined' ? window.kapibala : undefined;
      if (!fileDropBridge?.resolveDroppedPaths && kapibalaWin?.reference?.resolveDroppedFiles) {
        try {
          const res = await kapibalaWin.reference.resolveDroppedFiles(workspaceId, files);
          for (const item of res.items) {
            onAddReferenceChip(
              buildFileReferenceChip({
                path: item.relativePath,
                sourceProjectKey: item.sourceProjectKey,
                ...(item.isCrossProject
                  ? { projectName: item.projectDisplayName, isCrossProject: true }
                  : {}),
              }),
            );
          }
          if (res.rejected.length > 0) {
            const first = res.rejected[0]!;
            setDropError(
              isEn
                ? `Rejected ${first.name}: ${first.message}`
                : `已拒绝 ${first.name}：${first.message}`,
            );
          } else {
            setDropError(null);
          }
        } catch (err) {
          setDropError(
            err instanceof Error
              ? err.message
              : isEn
                ? 'Failed to attach dropped files.'
                : '解析拖入文件失败。',
          );
        }
        return;
      }

      const getPath = fileDropBridge?.getPathForFile;
      const paths: string[] = [];
      for (const file of files) {
        const directPath =
          getPath?.(file) ?? ((file as File & { readonly path?: string }).path || null);
        if (directPath) paths.push(directPath);
      }

      if (paths.length === 0) {
        setDropError(
          isEn
            ? 'Unable to resolve dropped file path. Drag from the Files panel or use @file.'
            : '无法解析拖入文件的本地路径，请从右侧文件树拖入或使用 @文件 引用。',
        );
        return;
      }

      const resolver = fileDropBridge?.resolveDroppedPaths;
      if (!resolver) {
        setDropError(
          isEn
            ? 'Host file reference resolution is unavailable in this environment.'
            : '当前环境未启用跨项目文件拖拽解析通道。',
        );
        return;
      }

      try {
        const res = await resolver({ workspaceId, paths });
        for (const accepted of res.accepted) {
          onAddReferenceChip(buildFileReferenceChip(accepted));
        }
        if (res.rejected && res.rejected.length > 0) {
          const first = res.rejected[0]!;
          setDropError(
            isEn
              ? `Rejected ${first.name}: ${first.reason}`
              : `已拒绝 ${first.name}：${first.reason}`,
          );
        } else {
          setDropError(null);
        }
      } catch (err) {
        setDropError(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to attach dropped files.'
              : '解析拖入文件失败。',
        );
      }
    },
    [fileDropBridge, isEn, onAddReferenceChip, workspaceId],
  );

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    const types = Array.from(e.dataTransfer?.types ?? []);
    if (types.includes('Files') || types.includes(KPBL_INTERNAL_FILE_MIME)) {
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
    setDropError(null);

    const internalRaw = e.dataTransfer?.getData(KPBL_INTERNAL_FILE_MIME);
    if (internalRaw) {
      const parsed = parseInternalFileDropPayload(internalRaw);
      if (parsed) {
        onAddReferenceChip(buildFileReferenceChip(parsed));
        return;
      }
    }

    const rawFiles = Array.from(e.dataTransfer?.files ?? []);
    if (rawFiles.length === 0) return;
    const { images, nonImages } = classifyDroppedFiles(rawFiles);
    if (images.length > 0) {
      if (isExternalHarness) {
        setDropError(
          isEn
            ? 'Current external agent does not support image attachments.'
            : '当前外部代理不支持图片附件，请改用原生模型或引用代码文件。',
        );
      } else {
        void img.stageFiles(images);
      }
    }
    if (nonImages.length > 0) {
      void resolveOsDroppedFiles(nonImages);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = Array.from(e.clipboardData?.files ?? []);
    if (pastedFiles.length > 0 && !disabled) {
      const { nonImages } = classifyDroppedFiles(pastedFiles);
      if (nonImages.length > 0) {
        e.preventDefault();
        void resolveOsDroppedFiles(nonImages);
      }
    }
    img.handlePaste(e);
  };

  const buildChipMenuItems = (chip: ReferenceChip): readonly ActionMenuEntry[] => {
    const items: ActionMenuEntry[] = [];
    if (chip.kind === 'file' && onOpenReferenceFile) {
      items.push({
        id: 'open-file',
        label: isEn ? 'Open in Files panel' : '在右侧面板定位文件',
        icon: 'file-code',
        onSelect: () => onOpenReferenceFile(chip),
      });
    }
    if (chip.kind === 'session' && onOpenReferenceSession) {
      items.push({
        id: 'open-session',
        label: isEn ? 'Open source session' : '打开源会话',
        icon: 'arrow-square-out',
        onSelect: () => onOpenReferenceSession(chip),
      });
    }
    items.push({
      id: 'copy-target',
      label: isEn ? 'Copy reference path' : '复制引用路径',
      icon: 'copy',
      onSelect: () => {
        if (typeof navigator !== 'undefined' && navigator.clipboard) {
          void navigator.clipboard.writeText(chip.target);
        }
      },
    });
    items.push({
      id: 'remove-chip',
      label: isEn ? 'Remove reference' : '移除引用',
      icon: 'x',
      danger: true,
      onSelect: () => onRemoveReferenceChip(chip.id),
    });
    return items;
  };

  return {
    dragging: dragging || img.dragging,
    errorText: dropError ?? img.errorText,
    previewItem: img.previewItem,
    setPreviewItem: img.setPreviewItem,
    stageFiles: img.stageFiles,
    stageWorkspaceImage: img.stageWorkspaceImage,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    buildChipMenuItems,
  };
}

/**
 * 同步输入框高度自适应、全局聚焦广播（`kapibala:focus-composer`）与上下键历史召回光标定位。
 */
export function useComposerTextareaSync(params: {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly draft: string;
  readonly scopeKey: string;
  readonly onDraftChange?: (draft: string) => void;
}) {
  const { textareaRef, draft, scopeKey, onDraftChange } = params;

  useLayoutEffect(() => {
    void draft;
    void scopeKey;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft, scopeKey, textareaRef]);

  useEffect(() => {
    const onFocusRequest = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    };
    window.addEventListener('kapibala:focus-composer', onFocusRequest);
    return () => window.removeEventListener('kapibala:focus-composer', onFocusRequest);
  }, [textareaRef]);

  return (dir: -1 | 1) => {
    let nextVal: string | undefined;
    flushSync(() => {
      const res = useSessionStore.getState().recallPromptHistory(scopeKey, dir);
      if (!res.consumed || res.value === undefined) return;
      nextVal = res.value;
      onDraftChange?.(res.value);
    });
    if (nextVal !== undefined)
      textareaRef.current?.setSelectionRange(nextVal.length, nextVal.length);
  };
}
