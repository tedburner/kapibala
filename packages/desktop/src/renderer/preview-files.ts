import type { ViewArtifact, ViewMessage, ViewTool } from '@kiturone/kapibala-host/view-model';
import { imageMimeByExtension } from '../shared/preview.js';

/** 仅表示预览渲染方式；文件访问仍由 Host 或主进程重新验证。 */
export type PreviewFileKind = 'html' | 'svg' | 'image' | 'markdown';

/** 会话内可检视的文件；调用标识用来刷新同路径的新版本，图片元数据沿用宿主验证结果。 */
export interface PreviewFile {
  readonly path: string;
  readonly callId: string;
  readonly artifact?: ViewArtifact;
}

/** 按文件后缀选择渲染方式，不把 URL、锚点或跨目录引用当成预览文件。 */
export function classifyPreviewFile(path: string): PreviewFileKind | undefined {
  if (!path || /[<>|?#]/.test(path) || [...path].some((character) => character.charCodeAt(0) < 32))
    return undefined;
  const portable = path.replaceAll('\\', '/');
  if (/^(?![a-z]:\/)[^/]+:/i.test(portable) || portable.split('/').includes('..')) return undefined;
  const extension = /\.([^.\/]+)$/.exec(portable)?.[1]?.toLowerCase();
  if (!extension) return undefined;
  if (extension === 'md' || extension === 'markdown') return 'markdown';
  if (extension === 'html' || extension === 'htm') return 'html';
  if (extension === 'svg') return 'svg';
  return imageMimeByExtension(extension) ? 'image' : undefined;
}

/** 统一会话里的路径显示与去重；保留根外宿主图片的绝对路径供原有通道验证。 */
export function workspacePreviewPath(path: string, root: string | undefined): string {
  const portable = path
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(\.\/)+/, '');
  const base = root?.replaceAll('\\', '/').replace(/\/$/, '');
  if (!base) return portable;
  const windows = /^[a-z]:\//i.test(base);
  const scoped = windows
    ? portable.toLowerCase().startsWith(`${base.toLowerCase()}/`)
    : portable.startsWith(`${base}/`);
  return scoped ? portable.slice(base.length + 1) : portable;
}

/** 从成功的已知写入工具读取目标；展示入参被裁剪时尝试宿主生成的文件路径。 */
export function previewPathForTool(tool: ViewTool, root?: string): string | undefined {
  if (
    tool.status !== 'succeeded' ||
    !['write_file', 'edit_file', 'multi_edit', 'write', 'edit'].includes(tool.name)
  )
    return undefined;
  let rawPath = tool.chip;
  try {
    const input = JSON.parse(tool.input) as Record<string, unknown> | null;
    const path = input?.path ?? input?.file_path ?? input?.filePath;
    if (typeof path === 'string') rawPath = path;
  } catch {
    // 展示投影可能截断入参，宿主提供的文件 chip 仍可作为候选。
  }
  if (!rawPath) return undefined;
  const path = workspacePreviewPath(rawPath, root);
  return classifyPreviewFile(path) && !/^(\/|[a-z]:\/)/i.test(path) ? path : undefined;
}

/** 用已完成的直接写入/编辑与宿主产物建立预览索引；间接命令输出由用户点击正文引用打开。 */
export function collectPreviewFiles(
  messages: readonly ViewMessage[],
  root?: string,
): readonly PreviewFile[] {
  const files = new Map<string, PreviewFile>();
  const add = (rawPath: string, tool: ViewTool, artifact?: ViewArtifact) => {
    const path = workspacePreviewPath(rawPath, root);
    if (!classifyPreviewFile(path)) return;
    files.delete(path);
    files.set(path, { path, callId: tool.callId, ...(artifact ? { artifact } : {}) });
  };
  for (const message of messages) {
    for (const { tool } of message.blocks) {
      if (tool?.status !== 'succeeded') continue;
      if (tool.artifacts?.length) {
        for (const artifact of tool.artifacts) add(artifact.path, tool, artifact);
      } else {
        const path = previewPathForTool(tool, root);
        if (path) add(path, tool);
      }
    }
  }
  return [...files.values()].reverse();
}
