/**
 * @fileoverview 写后被动诊断钩子：仅在编辑类工具成功后触发，结果以附加上下文回注。
 *
 * 约束：
 * - 钩子异常一律吞掉，绝不把工具成功改判为失败；
 * - 只读取项目根内的真实文件；目标不存在或不在根内直接跳过；
 * - 回注块由服务层完成条数与字节裁剪，钩子不再追加原始输出。
 */

import fs from 'node:fs';
import path from 'node:path';
import { type AgentSession, readBoundedSkillText } from '@kiturone/kapibala';
import type { LspService } from './service.js';

/** 触发写后诊断的内置编辑工具集合。 */
const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'multi_edit', 'apply_patch']);

/**
 * 把 LSP 写后诊断挂到会话的 `tool:after` 切点。
 *
 * @param session 目标会话；钩子注册后无法移除，会话销毁即失效
 * @param service 已绑定项目根的语言服务
 * @param executionRoot 会话实际执行根；工作树会话始终从自己的工作树读取文件
 */
export function attachPostEditDiagnostics(
  session: AgentSession,
  service: LspService,
  executionRoot: string,
): void {
  const root = fs.realpathSync.native(executionRoot);
  session.hooks.on('tool:after', async (ctx, call, result) => {
    if (result.isError || !EDIT_TOOLS.has(call.name)) return;
    const raw = call.input.path ?? call.input.file_path ?? call.input.filePath;
    if (typeof raw !== 'string' || !raw.trim()) return;
    try {
      const absolute = fs.realpathSync.native(path.resolve(root, raw));
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative))
        return;
      if (!fs.lstatSync(absolute).isFile()) return;
      const content = await readBoundedSkillText(absolute, 512 * 1024, ctx.signal);
      const outcome = await service.diagnose(absolute, content, {
        executionRoot: root,
        signal: ctx.signal,
      });
      // 有诊断时回注诊断；检查失败（超时/崩溃/熔断）时也必须显式标注未完成，绝不静默当作通过。
      const block =
        outcome.diagnostics.length > 0
          ? service.renderForModel(relative, outcome.diagnostics)
          : service.renderIncomplete(relative, outcome.skipped);
      return block ? { additionalContext: block } : undefined;
    } catch {
      return;
    }
  });
}
