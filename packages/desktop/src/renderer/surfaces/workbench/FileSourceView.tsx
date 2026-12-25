import { useEffect, useMemo, useRef, useState } from 'react';
import { clipForDisplay } from '../../display-budget.js';
import { useI18n } from '../../i18n.js';
import { useSettingsStore } from '../../stores/index.js';
import { Badge, Button, EmptyState, IconButton, MiddleTruncate } from '../../ui/index.js';
import { formatPreviewBytes } from './PreviewTab.js';
import type { WorkspaceFileReadResult } from './file-types.js';

/** 源码画布选中的 1-indexed 闭合代码行号区间。 */
export interface FileLineSelection {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** 源码画布内部选行状态（记录锚点行与闭合起止区间）。 */
export interface FileLineSelectionRange {
  readonly anchor: number;
  readonly start: number;
  readonly end: number;
}

/**
 * 计算点击或 `Shift+点击` 行号后的下一个行选区：
 * 普通点击选中单行并重置锚点；`Shift+点击` 以原锚点向目标行双向延伸连续行段。
 */
export function nextFileLineSelection(
  prev: FileLineSelectionRange | null,
  lineNumber: number,
  shiftKey: boolean,
): FileLineSelectionRange {
  if (shiftKey && prev) {
    return {
      anchor: prev.anchor,
      start: Math.min(prev.anchor, lineNumber),
      end: Math.max(prev.anchor, lineNumber),
    };
  }
  return { anchor: lineNumber, start: lineNumber, end: lineNumber };
}

/**
 * 格式化文件或代码行段 `@` 引用文本（尾随空格方便直接续写）：
 * - 未选行：`@path `
 * - 单行：`@path#L12 `
 * - 连续行段：`@path#L12-L40 `
 */
export function formatFileLineReference(
  path: string,
  selection?: { readonly startLine: number; readonly endLine: number } | null,
): string {
  if (!selection) return `@${path} `;
  const start = Math.min(selection.startLine, selection.endLine);
  const end = Math.max(selection.startLine, selection.endLine);
  return start === end ? `@${path}#L${start} ` : `@${path}#L${start}-L${end} `;
}

/** 源码画布入参：可在外部注入内容，缺省时按路径自行读取并处理二进制/截断状态。 */
export interface FileSourceViewProps {
  readonly path: string;
  readonly fileContent?: WorkspaceFileReadResult | null;
  readonly loadingContent?: boolean;
  readonly onReadFile?: (path: string) => Promise<WorkspaceFileReadResult>;
  /** 插入文件或代码行段引用；第 3 参数携带可选结构化行号区间，向后兼容旧双参回调。 */
  readonly onInsertFileReference?: (
    path: string,
    formattedMention: string,
    lineRange?: FileLineSelection,
  ) => void;
  /** 可选结构化行号区间引用回调（仅在存在选中行段时触发）。 */
  readonly onInsertLineRangeReference?: (selection: FileLineSelection) => void;
  readonly onCopyContent?: (content: string) => Promise<void> | void;
}

/**
 * 文件工作区源码画布：带行号只读检视、体积徽标、一键 `@文件` 引用与复制。
 * 非文本文件与超预算内容统一降级为受控提示，绝不渲染不可信二进制。
 */
export function FileSourceView({
  path,
  fileContent: externalFileContent,
  loadingContent = false,
  onReadFile,
  onInsertFileReference,
  onInsertLineRangeReference,
  onCopyContent,
}: FileSourceViewProps) {
  const { t } = useI18n();
  const codeWordWrap = useSettingsStore((s) => s.general.codeWordWrap);
  const [loadedFile, setLoadedFile] = useState<WorkspaceFileReadResult | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState('');
  const [copied, setCopied] = useState(false);
  const [lineSelection, setLineSelection] = useState<FileLineSelectionRange | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换检视文件时重置行号选区，防止跨文件串用旧行号。
  useEffect(() => {
    setLineSelection(null);
  }, [path, externalFileContent?.path]);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (externalFileContent !== undefined || !onReadFile) return undefined;
    let live = true;
    setReading(true);
    setReadError('');
    void onReadFile(path)
      .then((res) => {
        if (live) setLoadedFile(res);
      })
      .catch((err: unknown) => {
        if (live) {
          setLoadedFile(null);
          setReadError(err instanceof Error ? err.message : '读取工作区文件失败。');
        }
      })
      .finally(() => {
        if (live) setReading(false);
      });
    return () => {
      live = false;
    };
  }, [externalFileContent, onReadFile, path]);

  const activeFile = externalFileContent !== undefined ? externalFileContent : loadedFile;
  const isBusyReading = loadingContent || reading;

  const clippedCode = useMemo(
    () =>
      activeFile && !activeFile.binary
        ? clipForDisplay(activeFile.content)
        : { text: '', truncated: false },
    [activeFile],
  );

  const codeLines = useMemo(
    () => (clippedCode.text.length > 0 ? clippedCode.text.split(/\r?\n/) : []),
    [clippedCode.text],
  );

  const handleCopy = async () => {
    if (!activeFile || activeFile.binary) return;
    try {
      if (onCopyContent) {
        await onCopyContent(activeFile.content);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(activeFile.content);
      }
      setCopied(true);
      if (typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1_500);
      }
    } catch {
      setCopied(false);
    }
  };

  const handleLineNumberClick = (lineNumber: number, shiftKey: boolean) => {
    setLineSelection((prev) => nextFileLineSelection(prev, lineNumber, shiftKey));
  };

  const selectionRangeLabel = lineSelection
    ? lineSelection.start === lineSelection.end
      ? `L${lineSelection.start}`
      : `L${lineSelection.start}-L${lineSelection.end}`
    : null;

  const handleInsertReference = () => {
    const target = activeFile?.path ?? path;
    const range: FileLineSelection | undefined = lineSelection
      ? { path: target, startLine: lineSelection.start, endLine: lineSelection.end }
      : undefined;
    const mention = formatFileLineReference(target, range);
    onInsertFileReference?.(target, mention, range);
    if (range) onInsertLineRangeReference?.(range);
  };

  return (
    <div className="kpbl-file-source">
      <div className="kpbl-wb-toolbar">
        <div className="kpbl-wb-toolbar-group">
          <MiddleTruncate text={activeFile?.path ?? path} mono maxChars={42} />
          {activeFile ? <Badge>{formatPreviewBytes(activeFile.byteLength)}</Badge> : null}
          {selectionRangeLabel ? (
            <span className="kpbl-line-selection-pill">
              <Badge tone="pulse">{selectionRangeLabel}</Badge>
              <IconButton
                size="xs"
                icon="x"
                aria-label={t('files.clearLineSelectionAria')}
                title={t('files.clearLineSelectionAria')}
                onClick={() => setLineSelection(null)}
              />
            </span>
          ) : null}
        </div>
        <div className="kpbl-wb-toolbar-group">
          <Button
            variant="outline"
            size="xs"
            leadingIcon="note-pencil"
            onClick={handleInsertReference}
          >
            {selectionRangeLabel
              ? t('files.insertLineRefBtn', { range: selectionRangeLabel })
              : t('files.insertRefBtn')}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            leadingIcon={copied ? 'check' : 'copy'}
            disabled={!activeFile || Boolean(activeFile.binary)}
            onClick={() => void handleCopy()}
          >
            {copied ? t('thread.copied') : t('files.copyBtn')}
          </Button>
        </div>
      </div>

      {readError ? (
        <div role="alert" data-tone="danger" className="kpbl-wb-banner">
          <span>{readError}</span>
        </div>
      ) : isBusyReading ? (
        <div className="p-4">
          <EmptyState icon="spinner" title={t('files.readingContent')} />
        </div>
      ) : !activeFile ? (
        <div className="p-4">
          <EmptyState
            icon="file-text"
            title={t('files.selectPromptTitle')}
            description={t('files.selectPromptDesc')}
          />
        </div>
      ) : activeFile.binary ? (
        <div className="p-4">
          <EmptyState
            icon="file"
            title={t('files.binaryTitle')}
            description={t('files.binaryDesc', { size: formatPreviewBytes(activeFile.byteLength) })}
          />
        </div>
      ) : (
        <>
          {activeFile.truncated || clippedCode.truncated ? (
            <div data-tone="warning" className="kpbl-wb-banner">
              <span>{t('files.contentTruncated')}</span>
            </div>
          ) : null}
          <div data-code-wrap={codeWordWrap ? 'true' : undefined} className="kpbl-code-viewer">
            {codeLines.length === 0 ? (
              <div className="p-3 kpbl-wb-meta">{t('files.emptyFile')}</div>
            ) : (
              codeLines.map((line, index) => {
                const lineNumber = index + 1;
                const isSelected =
                  lineSelection !== null &&
                  lineNumber >= lineSelection.start &&
                  lineNumber <= lineSelection.end;
                return (
                  <div
                    key={`${activeFile.path}:L${lineNumber}`}
                    data-selected={isSelected ? 'true' : undefined}
                    className="kpbl-code-line"
                  >
                    <button
                      type="button"
                      className="kpbl-code-lineno kpbl-code-lineno-btn"
                      aria-pressed={isSelected}
                      aria-label={t('files.selectLineAria', { line: lineNumber })}
                      title={t('files.selectLineHint')}
                      onClick={(event) => handleLineNumberClick(lineNumber, event.shiftKey)}
                    >
                      {lineNumber}
                    </button>
                    <code className="kpbl-code-content">{line}</code>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
}
