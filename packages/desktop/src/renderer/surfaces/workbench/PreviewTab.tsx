import type { ViewArtifact } from '@kiturone/kapibala-host/view-model';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { classifyPreviewUrl } from '../../../shared/preview-url.js';
import { HTML_PREVIEW_LIMIT, IMAGE_PREVIEW_LIMIT } from '../../../shared/preview.js';
import { artifactFileName, isArtifactTooLarge } from '../../artifact-model.js';
import { clipForDisplay } from '../../display-budget.js';
import { htmlPreviewSource, textPreviewLabel } from '../../html-preview-model.js';
import { useI18n } from '../../i18n.js';
import { MessageMarkdown } from '../../message-markdown.js';
import { type PreviewFile, classifyPreviewFile } from '../../preview-files.js';
import { Badge, Button, EmptyState, IconButton, TextField } from '../../ui/index.js';
import { PreviewImageControls, PreviewToolbar } from './PreviewToolbar.js';
import type { WorkspaceFileReadResult } from './file-types.js';
import { PreviewExternalUrlCard, usePreviewElementPicker } from './usePreviewElementPicker.js';

/** 格式化文件字节体积为紧凑可读标签。 */
export function formatPreviewBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * `PreviewTab` 入参契约（`tab[name="预览"]`）：
 * 单一文件入口按文件名选择渲染方式；本地服务需要显式打开。
 * 1. `kpbl-preview://` 断网独立源 HTML/SVG 沙箱（`sandbox="allow-scripts"`，无 `allow-same-origin`）；
 * 2. `window.kapibala.preview.file` 受控图片/SVG data URL 预览（含缩放与尺寸元数据）；
 * 3. `classifyPreviewUrl` 严格白名单裁决的本机回环开发服务预览（`embed_loopback` / `open_external` / `blocked`）。
 */
export interface PreviewTabProps {
  /** 按会话收集的可预览文件；当前文件也可能由正文直接打开而未在列表中。 */
  readonly files?: readonly PreviewFile[];
  readonly filePath?: string;
  readonly html?: string;
  readonly htmlLabel?: string;
  readonly initialSandboxUrl?: string;
  readonly artifact?: ViewArtifact;
  readonly workspaceRoot?: string;
  readonly initialImageDataUrl?: string;
  readonly initialUrl?: string;
  /** 嵌入文件工作区文档：隐藏文件下拉与本地服务菜单，切换目标交给外层文档标签。 */
  readonly embedded?: boolean;
  readonly onSelectFile?: (path: string) => void;
  readonly onReadFile?: (path: string) => Promise<WorkspaceFileReadResult>;
  readonly onReport?: (message: string) => void;
  readonly onCreatePreviewUrl?: (sandboxDocument: string) => Promise<string>;
  readonly onLoadPreviewFile?: (params: {
    readonly path: string;
    readonly root?: string;
  }) => Promise<string>;
  readonly onOpenExternal?: (url: string) => Promise<void> | void;
}

/**
 * 右侧工作台「预览」标签页：严格隔离模型不可信文档与本机开发端口，拦截私网段与危险协议。
 */
export function PreviewTab(props: PreviewTabProps) {
  const {
    html: inlineHtml,
    htmlLabel,
    initialSandboxUrl,
    artifact: trustedImage,
    files,
    filePath,
    workspaceRoot,
    initialImageDataUrl,
    initialUrl = '',
    embedded = false,
    onCreatePreviewUrl,
    onLoadPreviewFile,
    onOpenExternal,
    onSelectFile,
    onReadFile,
  } = props;
  const { t } = useI18n();
  const kind = filePath ? classifyPreviewFile(filePath) : undefined;
  const selectedPath = filePath ?? trustedImage?.path;
  const paths = [
    ...new Set([...(selectedPath ? [selectedPath] : []), ...(files ?? []).map((f) => f.path)]),
  ];
  const artifact = useMemo<ViewArtifact | undefined>(
    () =>
      trustedImage ??
      (filePath && (kind === 'image' || kind === 'svg')
        ? { kind: 'image', path: filePath, ext: filePath.split('.').at(-1)!.toLowerCase() }
        : undefined),
    [filePath, kind, trustedImage],
  );
  const [showUrl, setShowUrl] = useState(Boolean(initialUrl));
  const mode = showUrl ? 'url' : artifact ? 'image' : kind === 'markdown' ? 'markdown' : 'sandbox';
  const [textFile, setTextFile] = useState<WorkspaceFileReadResult>();
  const [fileError, setFileError] = useState('');
  const readsText = Boolean(filePath && (kind === 'html' || kind === 'markdown') && onReadFile);
  const source = readsText ? textFile?.content : inlineHtml;
  const parentPath = textFile?.path.slice(0, textFile.path.lastIndexOf('/') + 1);
  const html = mode === 'sandbox' ? source : undefined;
  const urlInputRef = useRef<HTMLInputElement>(null);
  const [showSource, setShowSource] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [sandboxUrl, setSandboxUrl] = useState<string | undefined>(initialSandboxUrl);
  const [sandboxError, setSandboxError] = useState('');
  const [imageUrl, setImageUrl] = useState<string | undefined>(initialImageDataUrl);
  const [imageError, setImageError] = useState('');
  const [dimensions, setDimensions] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [fitContainer, setFitContainer] = useState(true);
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [committedUrl, setCommittedUrl] = useState(initialUrl);
  const {
    pickingElement,
    pickLabel,
    pickElement: handlePickElement,
  } = usePreviewElementPicker(props.onReport);

  useEffect(() => {
    if (!readsText || !filePath || !onReadFile || showUrl) return;
    let live = true;
    setFileError('');
    void onReadFile(filePath)
      .then((file) => {
        if (!live) return;
        if (file.binary || file.truncated) setFileError(t('preview.fileUnavailable'));
        else setTextFile(file);
      })
      .catch((error: unknown) => {
        if (live)
          setFileError(error instanceof Error ? error.message : t('preview.fileUnavailable'));
      });
    return () => {
      live = false;
    };
  }, [filePath, onReadFile, readsText, showUrl, t]);

  useEffect(() => {
    if (showUrl && !initialUrl) urlInputRef.current?.focus();
  }, [initialUrl, showUrl]);

  useEffect(() => {
    if (html === undefined) return undefined;
    if (html.length > HTML_PREVIEW_LIMIT) {
      setSandboxUrl(undefined);
      setSandboxError(
        `文档超过预览上限（${formatPreviewBytes(HTML_PREVIEW_LIMIT)}），已拒绝加载。`,
      );
      return undefined;
    }
    if (!onCreatePreviewUrl) return undefined;
    let live = true;
    setSandboxError('');
    if (reloadNonce > 0 || !initialSandboxUrl) setSandboxUrl(undefined);
    void onCreatePreviewUrl(htmlPreviewSource(html))
      .then((nextUrl) => {
        if (live) setSandboxUrl(nextUrl);
      })
      .catch((reason: unknown) => {
        if (live)
          setSandboxError(reason instanceof Error ? reason.message : '预览沙箱初始化失败。');
      });
    return () => {
      live = false;
    };
  }, [html, initialSandboxUrl, onCreatePreviewUrl, reloadNonce]);

  const artifactTooLarge = isArtifactTooLarge(artifact?.size);
  useEffect(() => {
    if (mode !== 'image' || !artifact || artifactTooLarge || !onLoadPreviewFile) return undefined;
    let live = true;
    setImageError('');
    setDimensions(null);
    if (!initialImageDataUrl) setImageUrl(undefined);
    void onLoadPreviewFile({ path: artifact.path, root: workspaceRoot })
      .then((dataUrl) => {
        if (live) setImageUrl(dataUrl);
      })
      .catch(() => {
        if (live) setImageError('无法读取该图片产物：文件可能已移动或超出受控预览格式范围。');
      });
    return () => {
      live = false;
    };
  }, [artifact, artifactTooLarge, initialImageDataUrl, mode, onLoadPreviewFile, workspaceRoot]);

  const urlDecision = useMemo(
    () =>
      committedUrl.trim()
        ? classifyPreviewUrl(committedUrl, {
            hostOrigin: typeof window !== 'undefined' ? window.location?.origin : undefined,
          })
        : null,
    [committedUrl],
  );

  const handleOpenExternal = (targetUrl: string) => void onOpenExternal?.(targetUrl);

  const handleUrlSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCommittedUrl(urlInput);
  };

  return (
    <div className="kpbl-workbench-panel">
      <PreviewToolbar
        paths={paths}
        selectedPath={selectedPath}
        currentLabel={htmlLabel}
        showUrl={showUrl}
        embedded={embedded}
        onToggleUrl={() => setShowUrl(!showUrl)}
        onSelectFile={(path) => {
          setShowUrl(false);
          onSelectFile?.(path);
        }}
      >
        {(mode === 'sandbox' || mode === 'markdown') && source !== undefined ? (
          <div className="kpbl-wb-toolbar-group">
            <Button
              variant="ghost"
              size="xs"
              leadingIcon="code"
              aria-pressed={showSource}
              onClick={() => setShowSource((prev) => !prev)}
            >
              {showSource ? t('preview.viewPreview') : t('preview.viewSource')}
            </Button>
            {mode === 'sandbox' ? (
              <>
                <Button
                  size="xs"
                  variant={pickingElement ? 'solid' : 'ghost'}
                  leadingIcon="eye"
                  disabled={!sandboxUrl && !pickingElement}
                  onClick={() => void handlePickElement(sandboxUrl)}
                >
                  {pickLabel}
                </Button>
                <IconButton
                  size="xs"
                  icon="arrow-clockwise"
                  aria-label={t('preview.reloadSandboxAria')}
                  onClick={() => setReloadNonce((n) => n + 1)}
                />
              </>
            ) : null}
          </div>
        ) : null}

        {mode === 'url' && embedded && urlDecision?.kind === 'embed_loopback' ? (
          <div className="kpbl-wb-toolbar-group">
            <IconButton
              size="xs"
              icon="arrow-clockwise"
              aria-label={t('preview.reloadUrlAria')}
              onClick={() => setReloadNonce((n) => n + 1)}
            />
            <Button
              variant="ghost"
              size="xs"
              leadingIcon="arrow-square-out"
              onClick={() => handleOpenExternal(urlDecision.normalizedUrl)}
            >
              {t('preview.openExternalBtn')}
            </Button>
          </div>
        ) : null}

        {mode === 'image' && artifact ? (
          <PreviewImageControls
            fitContainer={fitContainer}
            zoomPercent={zoomPercent}
            onToggleFit={() => {
              setFitContainer((prev) => !prev);
              setZoomPercent(100);
            }}
            onZoomOut={() => {
              setFitContainer(false);
              setZoomPercent((z) => Math.max(50, z - 25));
            }}
            onZoomIn={() => {
              setFitContainer(false);
              setZoomPercent((z) => Math.min(200, z + 25));
            }}
          />
        ) : null}
      </PreviewToolbar>

      {!embedded && showUrl ? (
        <form className="kpbl-preview-urlbar" onSubmit={handleUrlSubmit}>
          <TextField
            ref={urlInputRef}
            mono
            containerClassName="flex-1"
            aria-label={t('preview.urlAria')}
            placeholder={t('preview.urlPlaceholder')}
            value={urlInput}
            onValueChange={setUrlInput}
          />
          <Button type="submit" variant="outline" size="sm" leadingIcon="arrow-right">
            {t('preview.goBtn')}
          </Button>
          {mode === 'url' && urlDecision?.kind === 'embed_loopback' ? (
            <>
              <Button
                size="sm"
                variant={pickingElement ? 'solid' : 'ghost'}
                leadingIcon="eye"
                onClick={() => void handlePickElement(urlDecision.normalizedUrl)}
              >
                {pickLabel}
              </Button>
              <IconButton
                size="sm"
                icon="arrow-clockwise"
                aria-label={t('preview.reloadUrlAria')}
                onClick={() => setReloadNonce((n) => n + 1)}
              />
              <Button
                variant="ghost"
                size="sm"
                leadingIcon="arrow-square-out"
                onClick={() => handleOpenExternal(urlDecision.normalizedUrl)}
              >
                {t('preview.openExternalBtn')}
              </Button>
            </>
          ) : null}
        </form>
      ) : null}

      <div className="kpbl-preview-stage">
        {mode !== 'url' && fileError ? (
          <div role="alert" data-tone="danger" className="kpbl-wb-banner">
            {fileError}
          </div>
        ) : mode !== 'url' && readsText && source === undefined ? (
          <EmptyState icon="spinner" title={t('preview.loadingFile')} />
        ) : mode === 'markdown' ? (
          showSource ? (
            <pre className="kpbl-inspector-pre">{source}</pre>
          ) : (
            <MessageMarkdown
              text={source ?? ''}
              root={workspaceRoot && parentPath ? `${workspaceRoot}/${parentPath}` : workspaceRoot}
              report={props.onReport ?? (() => {})}
            />
          )
        ) : mode === 'sandbox' ? (
          html === undefined ? (
            <EmptyState
              icon="file-text"
              title={t('preview.emptyTitle')}
              description={t('preview.emptyDesc')}
            />
          ) : sandboxError ? (
            <div role="alert" data-tone="danger" className="kpbl-wb-banner">
              <span>{sandboxError}</span>
            </div>
          ) : showSource ? (
            <pre className="kpbl-inspector-pre">{clipForDisplay(html).text}</pre>
          ) : sandboxUrl ? (
            <iframe
              key={`${sandboxUrl}:${reloadNonce}`}
              className="kpbl-preview-iframe"
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              src={sandboxUrl}
              title={filePath ? textPreviewLabel(filePath) : (htmlLabel ?? 'HTML 文件预览')}
            />
          ) : (
            <EmptyState icon="spinner" title={t('preview.preparingSandbox')} />
          )
        ) : mode === 'image' ? (
          artifact ? (
            <>
              <div className="kpbl-wb-toolbar-group justify-between">
                <div className="kpbl-wb-toolbar-group">
                  <Badge>{artifact.ext.toUpperCase()}</Badge>
                </div>
                <span className="kpbl-wb-meta">
                  {dimensions ? `${dimensions.width} × ${dimensions.height} · ` : ''}
                  {artifact.size !== undefined ? formatPreviewBytes(artifact.size) : ''}
                </span>
              </div>
              {artifactTooLarge ? (
                <div role="alert" data-tone="warning" className="kpbl-wb-banner">
                  <span>
                    图片超过 {formatPreviewBytes(IMAGE_PREVIEW_LIMIT)} 上限，请使用系统看图器打开。
                  </span>
                </div>
              ) : imageError ? (
                <div role="alert" data-tone="danger" className="kpbl-wb-banner">
                  <span>{imageError}</span>
                </div>
              ) : imageUrl ? (
                <div className="kpbl-preview-image-stage">
                  <img
                    src={imageUrl}
                    alt={artifactFileName(artifact.path)}
                    decoding="async"
                    style={
                      fitContainer ? undefined : { width: `${zoomPercent}%`, maxWidth: 'none' }
                    }
                    className="kpbl-preview-img"
                    onLoad={(event) =>
                      setDimensions({
                        width: event.currentTarget.naturalWidth,
                        height: event.currentTarget.naturalHeight,
                      })
                    }
                    onError={() => setImageError('图片解码失败，文件可能已损坏或格式不受支持。')}
                  />
                </div>
              ) : (
                <EmptyState icon="spinner" title={t('preview.loadingImage')} />
              )}
            </>
          ) : null
        ) : !urlDecision ? (
          <EmptyState
            icon="globe"
            title={t('preview.emptyUrlTitle')}
            description={t('preview.emptyUrlDesc')}
          />
        ) : urlDecision.kind === 'embed_loopback' ? (
          <iframe
            key={`${urlDecision.normalizedUrl}:${reloadNonce}`}
            title={t('preview.loopbackIframeTitle')}
            src={urlDecision.normalizedUrl}
            sandbox="allow-scripts allow-forms allow-same-origin"
            referrerPolicy="no-referrer"
            className="kpbl-preview-iframe"
          />
        ) : urlDecision.kind === 'open_external' ? (
          <PreviewExternalUrlCard
            reason={urlDecision.reason}
            normalizedUrl={urlDecision.normalizedUrl}
            onOpenExternal={handleOpenExternal}
          />
        ) : (
          <div role="alert" data-tone="danger" className="kpbl-wb-banner">
            <span>{urlDecision.reason}</span>
          </div>
        )}
      </div>
    </div>
  );
}
