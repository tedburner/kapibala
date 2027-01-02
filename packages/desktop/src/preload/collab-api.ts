import { webUtils } from 'electron';
import type { DesktopAPI, Method, Output, Params } from '../shared/contracts.js';
import type { V0116DesktopApiExtension } from '../shared/contracts/cross-project-collab.js';

type RpcCaller = <M extends Method>(method: M, params: Params<M>) => Promise<Output<M>>;

/**
 * 构造 `window.kapibala.reference` 预加载代理（含跨项目文件读取与 OS 拖拽路径安全解析）。
 */
export function createV0116ReferencePreloadApi(call: RpcCaller): DesktopAPI['reference'] {
  return {
    candidates: (params) => call('reference.candidates', params),
    search: (params) => call('reference.search', params),
    read: (params) => call('reference.read', params),
    readFile: (params) => call('reference.readFile', params),
    resolveFiles: (params) =>
      call('reference.resolveFiles', {
        workspaceId: params.workspaceId,
        ...(params.relativePaths ? { relativePaths: params.relativePaths } : {}),
      }),
    resolveDroppedFiles: (workspaceId, files) =>
      resolveDroppedFilesViaPreload(call, workspaceId, files),
  };
}

/**
 * 构造 `window.kapibala.collaboration` 预加载代理，保持 `preload/index.ts` 行数紧凑。
 */
export function createV0116CollaborationPreloadApi(
  call: RpcCaller,
): V0116DesktopApiExtension['collaboration'] {
  return {
    start: (params) => call('collaboration.start', params),
    get: (params) => call('collaboration.get', params),
    report: (params) => call('collaboration.report', params),
    resume: (params) => call('collaboration.resume', params),
    cancel: (params) => call('collaboration.cancel', params),
  };
}

/**
 * 将拖拽进输入框的 OS `File` 对象在 Preload 沙箱内通过 `webUtils.getPathForFile` 解析为宿主路径，
 * 立即交给 Host 校验物理归属并返回不透明 `sourceProjectKey + relativePath`，严禁向 renderer 泄露裸路径。
 */
export async function resolveDroppedFilesViaPreload(
  call: RpcCaller,
  workspaceId: string,
  files: readonly File[],
): Promise<Output<'reference.resolveFiles'>> {
  const hostPaths: string[] = [];
  const rejected: Array<{ name: string; code: string; message: string }> = [];
  for (const file of files.slice(0, 16)) {
    let resolved = '';
    try {
      resolved = webUtils?.getPathForFile ? webUtils.getPathForFile(file) : '';
    } catch {
      resolved = '';
    }
    if (!resolved) {
      rejected.push({
        name: file.name || 'unknown',
        code: 'REFERENCE_FILE_FORBIDDEN',
        message: '无法解析拖拽文件的本机路径',
      });
      continue;
    }
    hostPaths.push(resolved);
  }
  if (hostPaths.length === 0) {
    return { items: [], rejected };
  }
  const result = await call('reference.resolveFiles', { workspaceId, hostPaths });
  return {
    items: result.items,
    rejected: [...rejected, ...result.rejected],
  };
}
