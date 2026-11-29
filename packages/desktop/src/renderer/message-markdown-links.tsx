import { type ReactNode, createContext, useContext, useEffect } from 'react';
import type { UnifiedWorkbenchTarget } from './adapters/index.js';
import { useI18n } from './i18n.js';
import { classifyPreviewFile } from './preview-files.js';

type OpenPreview = (target: UnifiedWorkbenchTarget) => void;
const InsideMarkdownLink = createContext(false);

/** 将本地文件引用转换为预览目标，实际文件读取仍由主进程校验工作区边界。 */
function filePreviewTarget(
  value: string,
  explicitLink: boolean,
): Extract<UnifiedWorkbenchTarget, { kind: 'preview' }> | undefined {
  let path = value.trim();
  if (explicitLink) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return undefined;
    }
  } else if (/\s/.test(path)) {
    // 含空格的行内代码可能是命令；这类文件名可用显式 Markdown 链接。
    return undefined;
  }
  path = path.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  if (path.startsWith('//') || (explicitLink && /^(\/|[a-z]:)/i.test(path))) return undefined;
  const previewKind = classifyPreviewFile(path);
  return previewKind
    ? { kind: 'preview', previewKind, callId: `file:${path}`, label: path, filePath: path }
    : undefined;
}

/**
 * 统一处理页内锚点跳转与受控外链打开；严禁修改 `location.hash` 或触发主框架导航。
 */
function handleMarkdownHref(rawHref: string, report: (message: string) => void): void {
  const href = rawHref.trim();
  if (!href) return;
  if (href.startsWith('#')) {
    const rawId = href.slice(1);
    if (!rawId) return;
    let targetId = rawId;
    try {
      targetId = decodeURIComponent(rawId);
    } catch {
      /* 非法百分号序列保持原字面量查找。 */
    }
    const target =
      document.getElementById(targetId) ?? document.getElementById(`user-content-${targetId}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  if (/^(?:https?:|mailto:)/i.test(href)) {
    void window.kapibala.app
      .openExternal(href)
      .catch((error: unknown) => report(error instanceof Error ? error.message : '打开链接失败。'));
  }
}

let activeMarkdownConsumers = 0;
let latestReport: (message: string) => void = () => {};

function onDocumentClickCapture(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const anchor = target.closest('a');
  if (!anchor) return;
  const inProse = anchor.closest('.kapibala-prose') !== null;
  const inMermaidFullscreen = anchor.closest('[data-streamdown="mermaid-fullscreen"]') !== null;
  if (!inProse && !inMermaidFullscreen) return;
  const inMermaidSvg =
    inMermaidFullscreen || anchor.closest('[data-streamdown="mermaid"]') !== null;
  const href =
    anchor.getAttribute('href') ??
    anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ??
    anchor.getAttribute('xlink:href') ??
    '';
  // Mermaid 图内 SVG 链接（如 `click A "#details"`）与页内 `#` 锚点必须在捕获阶段拦截，
  // 防止浏览器执行原生导航或篡改主框架 URL。
  if (inMermaidSvg || href.trim().startsWith('#')) {
    event.preventDefault();
    event.stopPropagation();
    handleMarkdownHref(href, latestReport);
  }
}

/** 订阅全局捕获只为拦截 Mermaid 和页内锚点，其余链接由 React 组件就地处理。 */
export function useMarkdownLinkCapture(report: (message: string) => void): void {
  latestReport = report;
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (activeMarkdownConsumers === 0) {
      document.addEventListener('click', onDocumentClickCapture, true);
    }
    activeMarkdownConsumers++;
    return () => {
      activeMarkdownConsumers--;
      if (activeMarkdownConsumers === 0) {
        document.removeEventListener('click', onDocumentClickCapture, true);
      }
    };
  }, []);
}

/** 保留显式 Markdown 链接的导航语义，工作区文件点击交给右侧工作台。 */
export function MarkdownLink({
  href,
  children,
  report,
  openPreview,
}: {
  href?: string;
  children?: ReactNode;
  report: (message: string) => void;
  openPreview?: OpenPreview;
}) {
  const preview = href && openPreview ? filePreviewTarget(href, true) : undefined;
  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        if (preview && openPreview) openPreview(preview);
        else if (href) handleMarkdownHref(href, report);
      }}
      onAuxClick={preview ? (event) => event.preventDefault() : undefined}
    >
      <InsideMarkdownLink value>{children}</InsideMarkdownLink>
    </a>
  );
}

/** 只有独立且可预览的行内代码才成为按钮，避免在 Markdown 链接内嵌套交互控件。 */
export function MarkdownFileReference({
  path,
  children,
  openPreview,
}: {
  path: string;
  children: ReactNode;
  openPreview?: OpenPreview;
}) {
  const insideLink = useContext(InsideMarkdownLink);
  const { t } = useI18n();
  const preview = !insideLink && openPreview ? filePreviewTarget(path, false) : undefined;
  if (!preview || !openPreview) return children;
  return (
    <button
      type="button"
      className="cursor-pointer underline underline-offset-2"
      aria-label={t('thread.previewFileAria', { label: path })}
      onClick={() => openPreview(preview)}
    >
      {children}
    </button>
  );
}
