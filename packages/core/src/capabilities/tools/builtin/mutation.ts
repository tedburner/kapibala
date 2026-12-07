import { createHash } from 'node:crypto';
import type { PostEditDiagnosticsHook } from '../index.js';

/**
 * 通知宿主编辑类工具已成功写盘。
 *
 * 边界：没有回调时零开销直接返回；回调同步抛出或异步拒绝一律吞掉，绝不把成功写入
 * 改判为工具失败；`contentSha256` 始终按 UTF-8 原文计算，供宿主做诊断新鲜度比对。
 */
export function notifyFilesMutated(
  ctx: { readonly onFilesMutated?: PostEditDiagnosticsHook },
  absolutePath: string,
  content: string,
): void {
  const hook: PostEditDiagnosticsHook | undefined = ctx.onFilesMutated;
  if (!hook) return;
  const contentSha256 = createHash('sha256').update(content, 'utf8').digest('hex');
  try {
    void Promise.resolve(hook({ path: absolutePath, content, contentSha256 })).catch(() => {});
  } catch {
    /* 诊断回调失败不得影响写盘结果。 */
  }
}
