import { useEffect, useMemo, useRef, useState } from 'react';
import { clipForDisplay } from '../../display-budget.js';
import { useI18n } from '../../i18n.js';
import { useSettingsStore } from '../../stores/index.js';
import { Badge, Button, EmptyState, MiddleTruncate } from '../../ui/index.js';
import { formatPreviewBytes } from './PreviewTab.js';
import type { WorkspaceFileReadResult } from './file-types.js';

/** 源码画布入参：可在外部注入内容，缺省时按路径自行读取并处理二进制/截断状态。 */
export interface FileSourceViewProps {
  readonly path: string;
  readonly fileContent?: WorkspaceFileReadResult | null;
  readonly loadingContent?: boolean;
  readonly onReadFile?: (path: string) => Promise<WorkspaceFileReadResult>;
  readonly onInsertFileReference?: (path: string, formattedMention: string) => void;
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
  onCopyContent,
}: FileSourceViewProps) {
  const { t } = useI18n();
  const codeWordWrap = useSettingsStore((s) => s.general.codeWordWrap);
  const [loadedFile, setLoadedFile] = useState<WorkspaceFileReadResult | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState('');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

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

  return (
    <div className="kpbl-file-source">
      <div className="kpbl-wb-toolbar">
        <div className="kpbl-wb-toolbar-group">
          <MiddleTruncate text={activeFile?.path ?? path} mono maxChars={42} />
          {activeFile ? <Badge>{formatPreviewBytes(activeFile.byteLength)}</Badge> : null}
        </div>
        <div className="kpbl-wb-toolbar-group">
          <Button
            variant="outline"
            size="xs"
            leadingIcon="note-pencil"
            onClick={() => {
              const target = activeFile?.path ?? path;
              onInsertFileReference?.(target, `@${target} `);
            }}
          >
            {t('files.insertRefBtn')}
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
              codeLines.map((line, index) => (
                <div key={`${activeFile.path}:L${index + 1}`} className="kpbl-code-line">
                  <span className="kpbl-code-lineno">{index + 1}</span>
                  <code className="kpbl-code-content">{line}</code>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </div>
  );
}
