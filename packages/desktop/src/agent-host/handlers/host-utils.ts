import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import type { Output } from '../../shared/contracts.js';

/** 单帧 Diff `files` 数组 JSON 序列化总 UTF-8 字节预算（768 KiB），留足 RPC 信封开销以恒低于 `LIMITS.frame`（1 MiB）。 */
const MAX_DESKTOP_DIFF_JSON_BYTES = 768 * 1024;
/**
 * 按 JSON 序列化后 UTF-8 字节预算在安全 Unicode 字符边界截断字符串（不切裂多字节 UTF-8 或 UTF-16 代理对）。
 */
function slicePatchByJsonBytes(patch: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 0 || !patch) return '';
  let lo = 0;
  let hi = patch.length;
  while (lo < hi) {
    let mid = Math.ceil((lo + hi) / 2);
    // 避免切在 UTF-16 高代理码元上造成孤立代理。
    const prevCode = patch.charCodeAt(mid - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && mid > lo + 1) {
      mid -= 1;
    }
    const bytes = Buffer.byteLength(JSON.stringify(patch.slice(0, mid)), 'utf8') - 2;
    if (bytes <= maxJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // 最终再兜底剥离尾部的孤立高代理。
  if (lo > 0) {
    const tailCode = patch.charCodeAt(lo - 1);
    if (tailCode >= 0xd800 && tailCode <= 0xdbff) {
      lo -= 1;
    }
  }
  return patch.slice(0, lo);
}

export function clampDesktopDiffFiles(files: readonly ViewFileDiff[]): {
  readonly files: ViewFileDiff[];
  readonly truncated: boolean;
} {
  let remaining = MAX_DESKTOP_DIFF_JSON_BYTES;
  let anyTruncated = false;
  const clamped: ViewFileDiff[] = files.map((file) => {
    if (file.truncated) anyTruncated = true;
    const metaBytes = Buffer.byteLength(JSON.stringify({ ...file, patch: '' }), 'utf8') + 1;
    remaining = Math.max(0, remaining - metaBytes);
    if (!file.patch) return { ...file };
    const jsonPatchBytes = Buffer.byteLength(JSON.stringify(file.patch), 'utf8') - 2;
    if (jsonPatchBytes <= remaining) {
      remaining -= jsonPatchBytes;
      return { ...file };
    }
    anyTruncated = true;
    if (remaining <= 0) {
      return { ...file, patch: '', truncated: true };
    }
    const sliced = slicePatchByJsonBytes(file.patch, remaining);
    remaining = 0;
    return { ...file, patch: sliced, truncated: true };
  });
  return { files: clamped, truncated: anyTruncated };
}

/**
 * 剥离渲染层错误上报中的查询串、锚点与本地目录路径，仅保留末段安全页面名或路由标识符，
 * 杜绝崩溃堆栈或 `file://` URL 把用户本地目录名或临时查询令牌带入系统日志。
 */
export function sanitizeClientSurface(raw?: string): string | undefined {
  if (!raw) return undefined;
  const noQuery = raw.split(/[?#]/)[0]?.trim() ?? '';
  if (!noQuery) return undefined;
  const lastSegment = noQuery.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
  const cleaned = lastSegment.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  return cleaned || undefined;
}

export function sanitizeClientErrorName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64) || 'ClientError';
}

/**
 * 桌面端不承接的斜杠命令：这些命令把实际工作委托给 CLI 宿主回调（模型切换/退出）
 * 或需要运行收据管线适配（提示词任务），桌面首版未接入对应适配面。
 * 门禁在 dispatch 前拦截并给出明确反馈，`run.commandList` 同步过滤——
 * 绝不允许命令目录展示一个会假成功或静默空操作的条目。
 */
export const DESKTOP_UNHANDLED_COMMANDS: ReadonlyMap<string, string> = new Map([
  ['model', '会话内模型切换依赖 CLI 宿主回调，桌面端请在设置面板管理模型。'],
  ['exit', '桌面端没有退出命令；请直接关闭窗口或会话标签。'],
  ['prompt', '提示词任务依赖运行收据管线适配，桌面端暂未开放；可改用该服务的 MCP 工具。'],
  ['external', '桌面端请在新对话输入框选择外部代理，或在设置面板「外部代理」中管理配置。'],
]);

/** 将 `BlobStore` 暂存结果投影为内容寻址图片附件 DTO（零 Base64）。 */
export function toImageAttachmentDto(staged: {
  readonly blobSha256?: string;
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  readonly byteLength: number;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
  readonly sourcePath?: string;
}): Output<'media.stageBlob'> {
  return {
    blobSha256: staged.blobSha256!,
    mediaType: staged.mediaType,
    byteLength: staged.byteLength,
    ...(staged.width !== undefined ? { width: staged.width } : {}),
    ...(staged.height !== undefined ? { height: staged.height } : {}),
    ...(staged.name !== undefined ? { name: staged.name } : {}),
    ...(staged.sourcePath !== undefined ? { sourcePath: staged.sourcePath } : {}),
  };
}

const execFileAsync = promisify(execFile);

/**
 * 读取指定项目根目录下的本地 Git 分支清单与当前检出分支。
 * 失败边界：目录非 Git 仓库、系统缺少 git 或命令超时时返回空列表且不抛错，绝不阻断 `worktree.list`。
 */
export async function readLocalGitBranches(
  cwd: string,
): Promise<{ readonly currentBranch?: string; readonly branches: string[] }> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['branch', '--format=%(HEAD)\t%(refname:strip=2)', '--sort=-committerdate'],
      { cwd, timeout: 3_000, maxBuffer: 512 * 1024, windowsHide: true },
    );
    let currentBranch: string | undefined;
    const others: string[] = [];
    const seen = new Set<string>();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line) continue;
      const tabIdx = line.indexOf('\t');
      const headMark = tabIdx >= 0 ? line.slice(0, tabIdx).trim() : '';
      const name = (tabIdx >= 0 ? line.slice(tabIdx + 1) : line).trim();
      if (!name || name.length > 256 || seen.has(name)) continue;
      seen.add(name);
      if (headMark === '*') currentBranch = name;
      else others.push(name);
      if (seen.size >= 500) break;
    }
    const branches = currentBranch ? [currentBranch, ...others] : others;
    return { ...(currentBranch ? { currentBranch } : {}), branches };
  } catch {
    return { branches: [] };
  }
}

/**
 * 切换或新建当前项目根目录的本地 Git 分支（不强切，存在未提交冲突时原样拒绝）。
 * 前置约束：拒绝 `-` 开头、`..` 及空白/控制字符，避免参数注入或非法引用名。
 */
export async function checkoutLocalGitBranch(
  cwd: string,
  rawBranch: string,
  create: boolean,
): Promise<{ readonly currentBranch?: string; readonly branches: string[] }> {
  const branch = rawBranch.trim();
  if (
    !branch ||
    branch.startsWith('-') ||
    branch.includes('..') ||
    /[\s~^:?*[\]\\@{}]/.test(branch) ||
    [...branch].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  ) {
    throw new Error('INVALID_BRANCH_NAME');
  }
  const args = create
    ? ['checkout', '-b', branch]
    : ['switch', '--no-overwrite-ignore', '--', branch];
  try {
    await execFileAsync('git', args, {
      cwd,
      timeout: 10_000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    const stderr =
      typeof (error as { stderr?: unknown })?.stderr === 'string'
        ? (error as { stderr: string }).stderr.trim()
        : '';
    const detail = stderr.split(/\r?\n/)[0]?.slice(0, 200);
    throw new Error(detail ? `GIT_CHECKOUT_FAILED: ${detail}` : 'GIT_CHECKOUT_FAILED');
  }
  return readLocalGitBranches(cwd);
}
