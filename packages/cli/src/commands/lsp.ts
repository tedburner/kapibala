/**
 * @fileoverview `/lsp` 诊断命令：查看 10 语言服务器状态并批准/撤销启动摘要。
 *
 * 边界：批准只写用户级摘要文件，不安装服务器、不改项目配置；
 * 语言服务器可执行文件缺失时保持 unavailable，直到用户自行安装。
 */

import fs from 'node:fs';
import os from 'node:os';
import { isProjectTrusted } from '@kiturone/kapibala-host/host';
import { LspService } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

/** `/lsp [status | approve <language> | revoke <language>]`。 */
export const lspCommand: CommandHandler = (args, ctx) => {
  const output = resolveCommandOutput(ctx);
  const sub = args[0] ?? 'status';
  let projectRoot: string;
  try {
    projectRoot = fs.realpathSync.native(ctx.projectRoot ?? ctx.session.rootDir);
  } catch {
    output.log('当前工作区不可解析，无法启用 LSP。');
    return;
  }
  const service = LspService.forProject({
    homeDirectory: ctx.homeDir ?? os.homedir(),
    projectRoot,
    eventLogger: ctx.eventLogger,
  });
  if (sub === 'approve' || sub === 'revoke') {
    if (sub === 'approve' && !isProjectTrusted(ctx.settings, projectRoot)) {
      output.log('请先信任当前项目，再批准语言服务器。');
      return;
    }
    const languageId = args[1];
    if (!languageId) {
      output.log(`用法: /lsp ${sub} <language>`);
      return;
    }
    try {
      const snapshot = sub === 'approve' ? service.approve(languageId) : service.revoke(languageId);
      output.log(`${sub === 'approve' ? '已批准' : '已撤销'} ${languageId}。`);
      printSnapshot(output, snapshot);
    } catch (error) {
      if (error instanceof Error && error.message === 'LSP_LANGUAGE_UNSUPPORTED') {
        output.log(`未知语言: ${languageId}`);
      } else {
        output.error(
          `${sub === 'approve' ? '批准' : '撤销'} ${languageId} 失败: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return;
  }
  if (sub !== 'status') {
    output.log('用法: /lsp [status | approve <language> | revoke <language>]');
    return;
  }
  printSnapshot(output, service.snapshot());
};

/** 统一输出注册表状态；不打印绝对路径，只展示摘要前缀。 */
function printSnapshot(
  output: ReturnType<typeof resolveCommandOutput>,
  snapshot: ReturnType<LspService['snapshot']>,
): void {
  output.log(
    `LSP: ${snapshot.enabled ? '启用' : '禁用'}（项目摘要 ${snapshot.projectRootDigest.slice(0, 12)}）`,
  );
  for (const server of snapshot.servers) {
    const flags = [
      server.available ? 'installed' : 'missing',
      server.approved ? 'approved' : 'unapproved',
      server.disabled ? `disabled(${server.consecutiveFailures})` : 'active',
    ];
    output.log(
      `  ${server.languageId.padEnd(12)} ${server.command.padEnd(26)} ${flags.join(' / ')}${server.lastFailure ? ` · ${server.lastFailure}` : ''}`,
    );
  }
  output.log('写后诊断仅回注 error/warning，最多 20 条；连续 3 次失败自动熔断。');
}
