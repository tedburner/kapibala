import fs from 'node:fs';
import path from 'node:path';
import { ToolError } from '../../errors/index.js';
import { extractPatchTargetPaths } from '../tools/builtin/patch.js';
import { PathSandbox } from './sandbox.js';

/**
 * 剥除每个路径段的 NTFS 数据流后缀（如 `::$DATA`）与末尾空白/点（保留 `.` 与 `..` 段本身）：
 * Windows Win32 API 在创建文件时会把默认数据流后缀与尾随空格/点落到同一文件身份，
 * 词法归一化先行折叠才能让新建文件的敏感路径判定与落盘真实身份一致。
 */
export function normalizePathSegments(relativePath: string): string {
  return relativePath
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .split('/')
    .map((segment, index) => {
      if (segment === '.' || segment === '..') return segment;
      const withoutStream =
        index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : segment.replace(/:.*$/, '');
      return withoutStream.replace(/[ .]+$/, '');
    })
    .join('/');
}

/**
 * 按目标平台归一化工作区相对路径，作为权限规则求值与审批缓存的文件真实身份：
 * - Windows 上沿用 `normalizePathSegments`，折叠 `\`、NTFS 数据流后缀（`::$DATA`）与段尾空白/点以对齐 Win32 落盘身份；
 * - POSIX（macOS / Linux）上仅剥除前导 `./` 与尾随 `/`，保留 `:`、尾随 `.`、尾随空格与 `\` 等合法文件名字符，
 *   防止两个不同 POSIX 文件被折叠成同一授权标识。
 */
export function normalizeWorkspacePathIdentity(
  relativePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return normalizePathSegments(relativePath);
  }
  return relativePath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

/**
 * 「escape 类」敏感路径清单：向这些位置写入等于取得 CI 执行权
 * 或完成凭据注入，属「跨边界」行为而非普通工作区写入。
 *
 * 与硬禁区（`sandbox.ts` 的 `isProtectedWorkspacePath`）刻意区分：
 * - 硬禁区命中 → 三档一致直接 `deny`，不进入审批（写入即不可逆提权）；
 * - 本清单命中 → 风险类别升为 `escape`，Auto / Approval 一律询问，FullAccess 放行并审计。
 *
 * 边界：纯函数、只做词法匹配，不读取文件系统；按 `/` 归一、剥段尾空白/点并统一小写，
 * Windows 大小写与尾随点/空格变体及嵌套目录（如 `sub/.npmrc`）同样命中——宁可多问一次，不可漏判。
 */
export function isEscapeClassPath(relativePath: string): boolean {
  const normalized = normalizePathSegments(relativePath).toLowerCase();
  // `.github/workflows/**`：写入即定义 CI 流程，推送后获得远程代码执行面。
  if (
    normalized === '.github/workflows' ||
    normalized.startsWith('.github/workflows/') ||
    normalized.includes('/.github/workflows/')
  )
    return true;
  // 凭据与注册表配置按 basename 匹配（与 `.env` 同口径，任意目录深度）。
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base === '.npmrc' || base === '.netrc' || base === '.git-credentials';
}

/** 向上回溯最近已存在祖先展开 native realpath，识破指向敏感目录的符号链接写入。 */
function resolveAncestorRealpath(resolvedPath: string): string {
  const pending: string[] = [];
  let probe = resolvedPath;
  for (;;) {
    try {
      const real = fs.realpathSync.native(probe);
      return pending.length > 0 ? path.join(real, ...pending) : real;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return resolvedPath;
      pending.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

/**
 * 对声明 `fs:write` 且带 `path` 入参的文件写工具做审批前目标分级：
 * - 命中硬禁区（含附加 `protectedPaths`）→ 返回 `protectedTarget`，让策略在三档一致直接 `deny`（不产生审批请求）；
 * - 命中 escape 清单（`.github/workflows/**`、`.npmrc`、`.netrc`、`.git-credentials`）
 *   → 返回 `requiresAsk: true`，阻止 Auto 模式免审自动放行（FullAccess 仍放行并审计）。
 * - 工作区越界保持由工具内 `PathSandbox.resolveSafePath` 原样拦截，不改变既有错误码与提示。
 */
export function inspectFileWriteTarget(
  targetPath: string,
  rootDir: string,
  sandbox?: PathSandbox,
): { protectedTarget?: string; requiresAsk?: boolean } {
  if (!targetPath || typeof targetPath !== 'string') return {};
  const effectiveSandbox = sandbox ?? new PathSandbox({ workspaceRoot: rootDir });
  try {
    const safePath = effectiveSandbox.resolveSafePath(targetPath);
    const realRoot = resolveAncestorRealpath(effectiveSandbox.workspaceRoot);
    const realTarget = resolveAncestorRealpath(safePath);
    const relative = path.relative(realRoot, realTarget);
    if (isEscapeClassPath(relative)) return { requiresAsk: true };
    return {};
  } catch (error) {
    if (error instanceof ToolError && error.code === 'PERMISSION_DENIED') {
      return { protectedTarget: normalizePathSegments(targetPath) || targetPath };
    }
    return {};
  }
}

/**
 * 从任意文件写工具（`write_file` / `edit_file` / `multi_edit` / `apply_patch`）入参中提取全部涉及的工作区路径集合。
 *
 * 边界：对于 `apply_patch`，覆盖 `Add File`、`Delete File`、`Update File` 与 `Move to` 新路径，
 * 确保多文件补丁中的第 2..N 个目标无法绕过审批前禁区与越权检查。
 */
export function extractFileWriteTargetPaths(
  toolName: string,
  input: Record<string, unknown>,
): string[] {
  if (toolName === 'apply_patch' && typeof input.patch === 'string') {
    return extractPatchTargetPaths(input.patch);
  }
  if (typeof input.path === 'string' && input.path.trim()) {
    return [input.path];
  }
  return [];
}

/**
 * 将工作区内目标路径经沙箱校验与祖先物理 realpath 归一为工作区相对 POSIX 路径
 * （无 `./` 前缀、无 `..` 穿越段、无前导 `/`），用于消除词法穿越、绝对路径与工作区内符号链接对权限规则的绕过。
 */
function resolveCanonicalWorkspaceRelativePath(
  targetPath: string,
  effectiveSandbox: PathSandbox,
): { canonicalPath: string; requiresAsk: boolean } {
  const safePath = effectiveSandbox.resolveSafePath(targetPath);
  const realRoot = resolveAncestorRealpath(effectiveSandbox.workspaceRoot);
  const realTarget = resolveAncestorRealpath(safePath);
  const rawRelative = path.relative(realRoot, realTarget);
  const relative = normalizeWorkspacePathIdentity(rawRelative).replace(/^\/+/, '');
  return {
    canonicalPath: relative,
    requiresAsk: isEscapeClassPath(rawRelative),
  };
}

/**
 * 对多目标或单目标文件写操作执行审批前全量路径安全分级：
 * - 任一目标触碰硬禁区（`.git` / `.kapibala/**` / `.env*` / `.envrc`）或越出工作区沙箱 → 立即返回 `protectedTarget` 触发零弹窗硬拒；
 * - 任一目标命中 `escape` 类路径（`.github/workflows/**` / `.npmrc` / `.netrc` / `.git-credentials`）→ 返回 `requiresAsk: true`；
 * - 返回经沙箱与物理真实路径归一后的 `impactedPaths`（工作区相对 POSIX 路径），供权限规则求值与审批卡一致消费。
 */
export function inspectFileWriteTargets(
  toolName: string,
  input: Record<string, unknown>,
  rootDir: string,
  sandbox?: PathSandbox,
): {
  protectedTarget?: string;
  requiresAsk?: boolean;
  impactedPaths: string[];
} {
  const rawPaths = extractFileWriteTargetPaths(toolName, input);
  if (rawPaths.length === 0) {
    return { impactedPaths: [] };
  }
  const effectiveSandbox = sandbox ?? new PathSandbox({ workspaceRoot: rootDir });
  const canonicalPaths: string[] = [];
  let requiresAsk = false;

  for (const targetPath of rawPaths) {
    if (toolName === 'apply_patch') {
      // 多文件补丁在审批前同步拦截工作区逃逸路径，杜绝越界补丁弹出无意义的审批卡
      try {
        const resolved = resolveCanonicalWorkspaceRelativePath(targetPath, effectiveSandbox);
        if (resolved.canonicalPath) {
          canonicalPaths.push(resolved.canonicalPath);
        }
        if (resolved.requiresAsk) {
          requiresAsk = true;
        }
      } catch (error) {
        if (error instanceof ToolError) {
          const fallbackPath = normalizeWorkspacePathIdentity(targetPath) || targetPath;
          return {
            protectedTarget: fallbackPath,
            impactedPaths: [...canonicalPaths, fallbackPath],
          };
        }
      }
      continue;
    }

    try {
      const resolved = resolveCanonicalWorkspaceRelativePath(targetPath, effectiveSandbox);
      if (resolved.canonicalPath) {
        canonicalPaths.push(resolved.canonicalPath);
      }
      if (resolved.requiresAsk) {
        requiresAsk = true;
      }
    } catch (error) {
      const fallbackPath = normalizeWorkspacePathIdentity(targetPath) || targetPath;
      if (error instanceof ToolError && error.code === 'PERMISSION_DENIED') {
        return {
          protectedTarget: fallbackPath,
          impactedPaths: [...canonicalPaths, fallbackPath],
        };
      }
      // 工作区越界保持由工具内 PathSandbox.resolveSafePath 原样拦截，不改变既有错误码与提示；
      // 同时保留原始路径供 matchPermissionRuleResource 的 fail-closed 拦截。
      canonicalPaths.push(fallbackPath);
    }
  }

  return {
    ...(requiresAsk ? { requiresAsk: true } : {}),
    impactedPaths: canonicalPaths,
  };
}
