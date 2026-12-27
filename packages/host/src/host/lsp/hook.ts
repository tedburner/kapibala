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
import { type AgentSession, PathSandbox, readBoundedSkillText } from '@kiturone/kapibala';
import type { LspDiagnosticsStore } from './diagnostics-stream.js';
import { supportsLanguageServer } from './registry.js';
import type { LspService } from './service.js';

/** 触发写后诊断的内置编辑工具集合。 */
const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'multi_edit', 'apply_patch']);
/** 一个补丁可能包含大量文件；限制单次工具为语言服务器排队的读取和检查次数。 */
const MAX_FILES_PER_EDIT = 4;

/**
 * 把 LSP 写后诊断挂到会话的 `tool:after` 切点；多文件补丁只使用提交后的实际变更清单。
 *
 * @param session 目标会话；钩子注册后无法移除，会话销毁即失效
 * @param service 已绑定项目根的语言服务
 * @param executionRoot 会话实际执行根；工作树会话始终从自己的工作树读取文件
 */
export function attachPostEditDiagnostics(
  session: AgentSession,
  service: LspService,
  executionRoot: string,
  diagnosticsStore?: LspDiagnosticsStore,
): void {
  const root = fs.realpathSync.native(executionRoot);
  const sandbox = new PathSandbox({ workspaceRoot: root });
  session.hooks.on('tool:after', async (ctx, call, result) => {
    if (result.isError || !EDIT_TOOLS.has(call.name)) return;
    const pathInput = call.input.path ?? call.input.file_path ?? call.input.filePath;
    const candidates = result.fileChanges
      ? result.fileChanges
          .filter((change) => change.operation !== 'delete')
          .map((change) => change.path)
      : call.name !== 'apply_patch' && typeof pathInput === 'string'
        ? [pathInput]
        : [];
    const files = [...new Set(candidates.filter(supportsLanguageServer))];
    const blocks: string[] = [];
    let attemptedDiagnostics = false;
    for (const candidate of files.slice(0, MAX_FILES_PER_EDIT)) {
      if (ctx.signal?.aborted) return;
      try {
        // 读取前复核词法路径、物理路径与编辑工具的写硬禁区。
        const absolute = fs.realpathSync.native(sandbox.resolveSafePath(candidate));
        sandbox.resolveSafePath(absolute);
        if (!fs.lstatSync(absolute).isFile()) continue;
        const relative = path.relative(root, absolute).split(path.sep).join('/');
        const content = await readBoundedSkillText(absolute, 512 * 1024, ctx.signal);
        const outcome = await service.diagnose(absolute, content, {
          executionRoot: root,
          signal: ctx.signal,
        });
        if (ctx.signal?.aborted) return;
        if (outcome.skipped === undefined) {
          diagnosticsStore?.updateFile(relative, outcome.diagnostics);
        }
        const block =
          outcome.diagnostics.length > 0
            ? service.renderForModel(relative, outcome.diagnostics)
            : service.renderIncomplete(relative, outcome.skipped);
        attemptedDiagnostics ||= outcome.skipped === undefined || block !== undefined;
        if (block) blocks.push(block);
      } catch {
        /* 并发删除、超出读取预算或无权读取均跳过该文件，不影响其它诊断。 */
      }
    }
    if (files.length > MAX_FILES_PER_EDIT && attemptedDiagnostics)
      blocks.unshift(`[LSP 检查未完成: 本次最多检查 ${MAX_FILES_PER_EDIT} 个改动文件]`);
    return blocks.length ? { additionalContext: blocks.join('\n\n') } : undefined;
  });
}
