import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { type BrowserWindow, app, dialog, shell } from 'electron';
import {
  buildCancelPickerScript,
  buildLoopbackOneShotPickerScript,
  sanitizePickedPreviewElement,
} from '../shared/preview-picker.js';
import { classifyPreviewUrl } from '../shared/preview-url.js';

/** Windows `cmd.exe` 批处理参数元字符集合：命中时严禁走 `cmd.exe /c` 以防命令注入。 */
const WIN_CMD_META_RE = /[&|<>^%!()"\r\n]/;

/** 判断路径是否包含会被 `cmd.exe` 解释为命令分隔或环境变量展开的元字符。 */
export function hasWindowsCmdMetacharacters(targetPath: string): boolean {
  return WIN_CMD_META_RE.test(targetPath);
}

/** 净化导出文件名：剥离目录段与跨平台非法字符，防止预置保存对话框指向越界目录。 */
export function sanitizeExportFileName(rawName: string, ext: 'md' | 'html'): string {
  const base = path
    .basename(rawName.replace(/\\/g, '/'))
    .replace(/[\\/:*?"<>|\r\n\t\0]+/g, '-')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  const stem = base || 'kapibala-export';
  return stem.toLowerCase().endsWith(`.${ext}`) ? stem : `${stem}.${ext}`;
}

/** 支持探测与拉起的外部编辑器标识；`'auto'` 按优先级自动匹配首个本机可用编辑器。 */
export type ExternalEditorId = 'auto' | 'vscode' | 'cursor' | 'windsurf' | 'zed';

interface EditorCandidate {
  readonly id: Exclude<ExternalEditorId, 'auto'>;
  readonly commands: readonly string[];
}

const EDITOR_CANDIDATES: readonly EditorCandidate[] = [
  { id: 'cursor', commands: process.platform === 'win32' ? ['cursor.cmd', 'cursor'] : ['cursor'] },
  { id: 'vscode', commands: process.platform === 'win32' ? ['code.cmd', 'code'] : ['code'] },
  {
    id: 'windsurf',
    commands: process.platform === 'win32' ? ['windsurf.cmd', 'windsurf'] : ['windsurf'],
  },
  { id: 'zed', commands: ['zed'] },
];

/** 在 PATH 中查找首个存在的可执行文件，避免盲目 `shell: true` 引入命令注入风险。 */
function findExecutableInPath(names: readonly string[]): string | undefined {
  const rawPath = process.env.PATH ?? '';
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        /* 继续扫描下一个目录 */
      }
    }
  }
  return undefined;
}

/**
 * 校验目标目录是否落在已登记工作区或受管 Worktree 根内（经 `realpathSync.native` 防符号链接越界）。
 */
export function resolveAllowedWorkspaceDir(
  rawTarget: string,
  allowedRoots: readonly string[],
): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) throw new Error('FORBIDDEN');
  let canonicalTarget: string;
  try {
    canonicalTarget = fs.realpathSync.native(trimmed);
  } catch {
    throw new Error('PATH_NOT_FOUND');
  }
  if (!fs.statSync(canonicalTarget).isDirectory()) {
    throw new Error('PATH_NOT_FOUND');
  }
  for (const root of allowedRoots) {
    try {
      const canonicalRoot = fs.realpathSync.native(root);
      const rel = path.relative(canonicalRoot, canonicalTarget);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        return canonicalTarget;
      }
    } catch {
      /* 忽略失效根 */
    }
  }
  throw new Error('FORBIDDEN');
}

/**
 * 在受控外部编辑器中打开指定目录；若未探测到 CLI 编辑器则返回 `{ launched: false }`，由调用方回退系统打开。
 */
export async function launchExternalEditor(
  targetDir: string,
  preferred: ExternalEditorId = 'auto',
): Promise<{ readonly launched: boolean; readonly editor?: string }> {
  const ordered =
    preferred === 'auto'
      ? EDITOR_CANDIDATES
      : [
          ...EDITOR_CANDIDATES.filter((c) => c.id === preferred),
          ...EDITOR_CANDIDATES.filter((c) => c.id !== preferred),
        ];

  for (const candidate of ordered) {
    const exe = findExecutableInPath(candidate.commands);
    if (!exe) continue;
    try {
      const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
      if (
        isWinCmd &&
        (hasWindowsCmdMetacharacters(targetDir) || hasWindowsCmdMetacharacters(exe))
      ) {
        continue;
      }
      const child = isWinCmd
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', exe, targetDir], {
            detached: true,
            stdio: 'ignore',
            shell: false,
            windowsHide: true,
          })
        : spawn(exe, [targetDir], {
            detached: true,
            stdio: 'ignore',
            shell: false,
            windowsHide: true,
          });
      // 无执行权限、解释器失效等错误由子进程异步报告，收到 spawn 后才算启动成功。
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
      return { launched: true, editor: candidate.id };
    } catch {
      /* 尝试下一候选 */
    }
  }
  return { launched: false };
}

/** 统一处理 Main 层 v0.1.14 原生壳动作（打开编辑器、文件管理器定位、导出保存对话框）。 */
export async function handleMainV0114AppAction(
  method: 'app.openInEditor' | 'app.revealInFolder' | 'app.saveExportFile',
  params: Record<string, unknown>,
  ctx: {
    readonly allowedRoots: readonly string[];
    readonly isolated: boolean;
    readonly parentWindow?: BrowserWindow | null;
  },
): Promise<unknown> {
  if (method === 'app.openInEditor') {
    const rootPath = String(params.rootPath ?? '');
    const editor = (params.editor as ExternalEditorId | undefined) ?? 'auto';
    const canonical = resolveAllowedWorkspaceDir(rootPath, ctx.allowedRoots);
    if (ctx.isolated) return { launched: true, editor };
    const launched = await launchExternalEditor(canonical, editor);
    if (!launched.launched) await shell.openPath(canonical);
    return launched;
  }
  if (method === 'app.revealInFolder') {
    const canonical = resolveAllowedWorkspaceDir(String(params.rootPath ?? ''), ctx.allowedRoots);
    if (!ctx.isolated) {
      const errText = await shell.openPath(canonical);
      if (errText) shell.showItemInFolder(canonical);
    }
    return {};
  }
  const defaultName = String(params.defaultName ?? 'export');
  const content = String(params.content ?? '');
  const format = params.format === 'html' ? 'html' : 'markdown';
  if (ctx.isolated) return { saved: true };
  const ext = format === 'html' ? 'html' : 'md';
  const safeFileName = sanitizeExportFileName(defaultName, ext);
  const filters =
    format === 'html'
      ? [{ name: 'HTML', extensions: ['html'] }]
      : [{ name: 'Markdown', extensions: ['md'] }];
  const dialogOptions = {
    defaultPath: path.join(app.getPath('downloads'), safeFileName),
    filters,
  };
  const chosen = ctx.parentWindow
    ? await dialog.showSaveDialog(ctx.parentWindow, dialogOptions)
    : await dialog.showSaveDialog(dialogOptions);
  if (chosen.canceled || !chosen.filePath) return { saved: false };
  fs.writeFileSync(chosen.filePath, content, { encoding: 'utf8', mode: 0o600 });
  return { saved: true, filePath: chosen.filePath };
}

/**
 * 执行预览面板元素拾取（Design Mode）：
 * 仅允许针对已校验的 `kpbl-preview://` 沙箱帧或 `embed_loopback` 本机回环子帧注入一次性拾取脚本，
 * 对返回载荷在 Main 边界做严格清洗；传入空目标 URL 时向所有已校验预览子帧广播取消清理。
 */
export async function handlePreviewPickElement(
  win: BrowserWindow,
  rawTargetUrl: unknown,
  hostOrigin?: string,
  report?: (status: string) => void,
) {
  if (typeof rawTargetUrl !== 'string' || !rawTargetUrl.trim()) {
    report?.('cancelled');
    for (const f of win.webContents.mainFrame.framesInSubtree) {
      if (f === win.webContents.mainFrame) continue;
      const isValidPreviewFrame =
        f.url.startsWith('kpbl-preview://') ||
        classifyPreviewUrl(f.url, { hostOrigin }).kind === 'embed_loopback';
      if (isValidPreviewFrame) {
        void f.executeJavaScript(buildCancelPickerScript(), true).catch(() => {});
      }
    }
    return null;
  }
  const targetUrl = rawTargetUrl.trim();
  const isSandbox = targetUrl.startsWith('kpbl-preview://');
  const isLoopback =
    !isSandbox && classifyPreviewUrl(targetUrl, { hostOrigin }).kind === 'embed_loopback';
  if (!isSandbox && !isLoopback) {
    report?.('rejected');
    throw new Error('FORBIDDEN');
  }
  const targetOrigin = isLoopback ? new URL(targetUrl).origin : undefined;
  const frame =
    win.webContents.mainFrame.framesInSubtree.find(
      (f) => f !== win.webContents.mainFrame && f.url === targetUrl,
    ) ??
    (isLoopback && targetOrigin
      ? win.webContents.mainFrame.framesInSubtree.find((f) => {
          if (f === win.webContents.mainFrame) return false;
          if (classifyPreviewUrl(f.url, { hostOrigin }).kind !== 'embed_loopback') return false;
          try {
            return new URL(f.url).origin === targetOrigin;
          } catch {
            return false;
          }
        })
      : undefined);
  if (!frame) {
    report?.('frame_missing');
    return null;
  }
  report?.(isSandbox ? 'sandbox' : 'loopback');
  const rawResult: unknown = await frame.executeJavaScript(
    buildLoopbackOneShotPickerScript(),
    true,
  );
  const picked = sanitizePickedPreviewElement(rawResult);
  report?.(picked ? 'picked' : 'cancelled');
  return picked;
}
