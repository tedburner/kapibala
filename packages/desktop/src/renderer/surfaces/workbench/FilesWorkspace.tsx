import type { ViewArtifact } from '@kiturone/kapibala-host/view-model';
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { classifyPreviewFile } from '../../preview-files.js';
import type { OpenWorkbenchDocumentInput, WorkbenchDocument } from '../../stores/index.js';
import { Button, EmptyState, Icon, IconButton, type IconName, TextField } from '../../ui/index.js';
import { type FileLineSelection, FileSourceView } from './FileSourceView.js';
import { FilesTree } from './FilesTree.js';
import { PreviewTab, type PreviewTabProps } from './PreviewTab.js';
import type { WorkspaceFileReadResult, WorkspaceFileSearchHandler } from './file-types.js';

/** 文件工作区数据入参：文件树检索、只读读取与 `@文件` 引用能力。 */
export interface FilesWorkspaceInputs {
  readonly files?: readonly string[];
  readonly filesTruncated?: boolean;
  readonly loadingFiles?: boolean;
  readonly error?: string;
  readonly onSearchFiles?: WorkspaceFileSearchHandler;
  readonly onReadFile?: (path: string) => Promise<WorkspaceFileReadResult>;
  readonly onInsertFileReference?: (
    path: string,
    formattedMention: string,
    lineRange?: FileLineSelection,
  ) => void;
  readonly onCopyContent?: (content: string) => Promise<void> | void;
}

/** 文件工作区完整入参：文档栈由工作台 store 持有，树与画布在此组合。 */
export interface FilesWorkspaceProps {
  readonly filesProps?: FilesWorkspaceInputs;
  readonly previewProps?: PreviewTabProps;
  readonly documents: readonly WorkbenchDocument[];
  readonly activeDocumentId: string;
  readonly onOpenDocument: (input: OpenWorkbenchDocumentInput) => void;
  readonly onActivateDocument: (id: string) => void;
  readonly onCloseDocument: (id: string) => void;
}

/** 按文档类型选择标签图标（文件、本机服务与内联预览）。 */
function documentIcon(document: WorkbenchDocument): IconName {
  if (document.kind === 'url') return 'globe';
  if (document.kind === 'inline') return 'eye';
  return 'file-code';
}

function payloadString(document: WorkbenchDocument | undefined, key: string): string | undefined {
  const value = document?.payload?.[key];
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * 合并后的「文件 + 预览」文档工作区：
 * 顶部保留多个文档标签（按会话持久化），左侧画布按文件类型渲染源码或富预览，
 * 右侧常驻文件树负责检索与切换，彻底替代旧的独立预览标签。
 */
export function FilesWorkspace({
  filesProps,
  previewProps,
  documents,
  activeDocumentId,
  onOpenDocument,
  onActivateDocument,
  onCloseDocument,
}: FilesWorkspaceProps) {
  const { t } = useI18n();
  const baseId = useId();
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const documentTabRefs = useRef(new Map<string, HTMLButtonElement>());
  const treeToggleRef = useRef<HTMLButtonElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const autoCollapsedRef = useRef(false);
  const [treeOpen, setTreeOpen] = useState(true);
  const [urlBarOpen, setUrlBarOpen] = useState(false);
  const [urlInput, setUrlInput] = useState('');

  /**
   * 面板宽度不足 420px 且已有文档时自动收起文件树，把宽度让给源码/预览；
   * 空白态或面板变宽后恢复。达到阈值后才自动切换，用户手动开合不会在同一宽度下被反复覆盖。
   */
  useEffect(() => {
    const element = workspaceRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const sync = () => {
      const shouldCollapse = element.getBoundingClientRect().width < 420 && documents.length > 0;
      if (shouldCollapse && !autoCollapsedRef.current) {
        autoCollapsedRef.current = true;
        setTreeOpen(false);
      } else if (!shouldCollapse && autoCollapsedRef.current) {
        autoCollapsedRef.current = false;
        setTreeOpen(true);
      }
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [documents.length]);
  const activeDocument =
    documents.find((document) => document.id === activeDocumentId) ?? documents.at(-1);
  const activeDocumentIndex = activeDocument
    ? documents.findIndex((document) => document.id === activeDocument.id)
    : -1;
  const activeDocTabId =
    activeDocumentIndex >= 0 ? `${baseId}-doc-${activeDocumentIndex}` : undefined;
  const selectedDocumentId = activeDocument?.id;

  useEffect(() => {
    if (!selectedDocumentId) return;
    const options = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
    documentTabRefs.current.get(selectedDocumentId)?.parentElement?.scrollIntoView(options);
  }, [selectedDocumentId]);

  useEffect(() => {
    if (urlBarOpen) urlInputRef.current?.focus();
  }, [urlBarOpen]);

  const closeDocument = (index: number) => {
    const document = documents[index]!;
    const fallback =
      document.id === selectedDocumentId
        ? (documents[index + 1] ?? documents[index - 1])
        : activeDocument;
    (fallback ? documentTabRefs.current.get(fallback.id) : treeToggleRef.current)?.focus();
    onCloseDocument(document.id);
  };

  const handleDocumentKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: WorkbenchDocument | undefined;
    switch (event.key) {
      case 'ArrowRight':
        next = documents[(index + 1) % documents.length];
        break;
      case 'ArrowLeft':
        next = documents[(index - 1 + documents.length) % documents.length];
        break;
      case 'Home':
        next = documents[0];
        break;
      case 'End':
        next = documents.at(-1);
        break;
      case 'Delete':
        event.preventDefault();
        closeDocument(index);
        return;
    }
    if (!next) return;
    event.preventDefault();
    documentTabRefs.current.get(next.id)?.focus();
    onActivateDocument(next.id);
  };

  const handleUrlSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const url = urlInput.trim();
    if (!url) return;
    onOpenDocument({ kind: 'url', path: url, title: url, payload: { url } });
    setUrlInput('');
    setUrlBarOpen(false);
  };

  const renderCanvas = () => {
    if (!activeDocument) {
      return (
        <div className="p-4">
          <EmptyState
            icon="file-text"
            title={t('workbench.doc.emptyTitle')}
            description={t('workbench.doc.emptyDesc')}
          />
        </div>
      );
    }
    if (activeDocument.kind === 'file') {
      const path = activeDocument.path ?? '';
      if (classifyPreviewFile(path)) {
        return (
          <PreviewTab
            key={activeDocument.id}
            {...previewProps}
            embedded
            filePath={path}
            artifact={activeDocument.payload?.artifact as ViewArtifact | undefined}
          />
        );
      }
      return (
        <FileSourceView
          key={activeDocument.id}
          path={path}
          onReadFile={filesProps?.onReadFile}
          onInsertFileReference={filesProps?.onInsertFileReference}
          onCopyContent={filesProps?.onCopyContent}
        />
      );
    }
    if (activeDocument.kind === 'url') {
      return (
        <PreviewTab
          key={activeDocument.id}
          {...previewProps}
          embedded
          initialUrl={activeDocument.path ?? payloadString(activeDocument, 'url') ?? ''}
        />
      );
    }
    return (
      <PreviewTab
        key={activeDocument.id}
        {...previewProps}
        embedded
        html={payloadString(activeDocument, 'html')}
        htmlLabel={activeDocument.title}
        artifact={activeDocument.payload?.artifact as ViewArtifact | undefined}
      />
    );
  };

  return (
    <div
      ref={workspaceRef}
      aria-label={t('workbench.doc.filesWorkspaceAria')}
      className="kpbl-files-workspace"
      data-tree-open={treeOpen ? 'true' : 'false'}
    >
      <div className="kpbl-files-main">
        <div className="kpbl-files-docbar">
          {documents.length > 0 ? (
            <div
              role="tablist"
              aria-label={t('workbench.doc.listAria')}
              className="kpbl-files-doctabs"
            >
              {documents.map((document, index) => {
                const selected = document.id === activeDocument?.id;
                return (
                  <div
                    key={document.id}
                    data-selected={selected ? 'true' : undefined}
                    className="kpbl-files-doctab-slot"
                  >
                    <button
                      ref={(node) => {
                        if (node) documentTabRefs.current.set(document.id, node);
                        else documentTabRefs.current.delete(document.id);
                      }}
                      id={`${baseId}-doc-${index}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={selected ? `${baseId}-canvas` : undefined}
                      tabIndex={selected ? 0 : -1}
                      className="kpbl-files-doctab"
                      title={document.path ?? document.title}
                      onClick={() => onActivateDocument(document.id)}
                      onKeyDown={(event) => handleDocumentKeyDown(event, index)}
                    >
                      <Icon name={documentIcon(document)} size={13} />
                      <span className="kpbl-files-doctab-title">{document.title}</span>
                    </button>
                    <IconButton
                      size="xs"
                      icon="x"
                      className="kpbl-files-doctab-close"
                      aria-label={t('workbench.doc.closeAria', { name: document.title })}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => closeDocument(index)}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <span className="kpbl-files-docbar-spacer" />
          )}
          <div className="kpbl-files-docbar-actions">
            <IconButton
              size="xs"
              icon="globe"
              aria-label={t('workbench.doc.localServerAria')}
              aria-expanded={urlBarOpen}
              title=""
              data-tooltip={t('workbench.doc.localServerAria')}
              data-tip-side="bottom"
              data-tip-align="end"
              className="kpbl-tip"
              onClick={() => setUrlBarOpen((open) => !open)}
            />
            <IconButton
              ref={treeToggleRef}
              size="xs"
              icon="sidebar"
              aria-label={t('workbench.doc.treeToggleAria')}
              aria-pressed={treeOpen}
              title=""
              data-tooltip={t('workbench.doc.treeToggleAria')}
              data-tip-side="bottom"
              data-tip-align="end"
              className="kpbl-tip"
              onClick={() => setTreeOpen((open) => !open)}
            />
          </div>
        </div>

        {urlBarOpen ? (
          <form className="kpbl-preview-urlbar" onSubmit={handleUrlSubmit}>
            <TextField
              ref={urlInputRef}
              mono
              containerClassName="flex-1"
              aria-label={t('preview.urlAria')}
              placeholder={t('preview.urlPlaceholder')}
              value={urlInput}
              onValueChange={setUrlInput}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setUrlBarOpen(false);
                }
              }}
            />
            <Button type="submit" variant="outline" size="sm" leadingIcon="arrow-right">
              {t('preview.goBtn')}
            </Button>
          </form>
        ) : null}

        <div
          id={activeDocument ? `${baseId}-canvas` : undefined}
          role={activeDocument ? 'tabpanel' : undefined}
          aria-labelledby={activeDocTabId}
          className="kpbl-files-canvas"
        >
          {renderCanvas()}
        </div>
      </div>

      {treeOpen ? (
        <FilesTree
          files={filesProps?.files}
          filesTruncated={filesProps?.filesTruncated}
          loadingFiles={filesProps?.loadingFiles}
          error={filesProps?.error}
          selectedPath={activeDocument?.kind === 'file' ? activeDocument.path : undefined}
          onSearchFiles={filesProps?.onSearchFiles}
          onSelectFile={(path) => onOpenDocument({ kind: 'file', path })}
        />
      ) : null}
    </div>
  );
}
