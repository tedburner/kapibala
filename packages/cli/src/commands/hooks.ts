import os from 'node:os';
import { HooksConfigService, HostObservabilityHub } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandContext, CommandHandler } from './dispatcher.js';

/** 解析后的 `/hooks` 子命令结构。 */
export type ParsedHooksArgs =
  | { readonly kind: 'list' }
  | { readonly kind: 'approve-project'; readonly expectedSha256Prefix?: string }
  | { readonly kind: 'toggle'; readonly hookId: string; readonly enabled: boolean };

/** 解析并校验 `/hooks` 参数（支持 `list`、`approve-project [sha256前缀]`、`enable <id>`、`disable <id>`）。 */
export function parseHooksCommandArgs(args: readonly string[]): {
  readonly value?: ParsedHooksArgs;
  readonly error?: string;
} {
  if (args.length === 0) return { value: { kind: 'list' } };
  const sub = args[0]!.toLowerCase();
  if (sub === 'list') {
    return args.length === 1
      ? { value: { kind: 'list' } }
      : { error: '/hooks list 不接受额外参数' };
  }
  if (sub === 'approve-project') {
    if (args.length > 2) return { error: '用法: /hooks approve-project [sha256前缀]' };
    const prefix = args[1]?.trim();
    if (prefix !== undefined && !/^[a-f0-9]{6,64}$/i.test(prefix)) {
      return { error: 'SHA-256 摘要前缀必须为 6–64 位十六进制字符' };
    }
    return {
      value: {
        kind: 'approve-project',
        ...(prefix ? { expectedSha256Prefix: prefix.toLowerCase() } : {}),
      },
    };
  }
  if (sub === 'enable' || sub === 'disable') {
    if (args.length !== 2 || !args[1]?.trim()) {
      return { error: `用法: /hooks ${sub} <id>` };
    }
    return {
      value: {
        kind: 'toggle',
        hookId: args[1].trim(),
        enabled: sub === 'enable',
      },
    };
  }
  return {
    error: '用法: /hooks [list | approve-project [sha256前缀] | enable <id> | disable <id>]',
  };
}

/** 供 `COMMAND_CATALOG` 校验 `/hooks` 入参的静态校验器。 */
export function validateHooksCommandArgs(args: string[]): string | undefined {
  return parseHooksCommandArgs(args).error;
}

/** 判定本次 `/hooks` 调用是否变更持久化状态（供忙碌期门禁消费）。 */
export function isHooksCommandMutating(args: string[]): boolean {
  const parsed = parseHooksCommandArgs(args).value;
  if (!parsed) return false;
  return parsed.kind !== 'list';
}

function buildService(ctx: CommandContext): HooksConfigService {
  const homeDir = ctx.homeDir ?? os.homedir();
  const projectRoot = ctx.projectRoot ?? ctx.session.workspaceRoot;
  const eventLogger =
    ctx.eventLogger ??
    new HostObservabilityHub({ homeDir, process: 'cli' }).forDomain(
      'host.hook',
      ctx.session.conversationId,
    );
  return new HooksConfigService({
    homeDir,
    projectRoot,
    eventLogger,
    sessionId: ctx.session.conversationId,
  });
}

/**
 * `/hooks` 命令统一入口（019 §7.1）：
 * - `/hooks` / `/hooks list`：列出全局与项目 `.kapibala/hooks.json` 钩子、来源、匹配器与 SHA-256 信任状态；
 * - `/hooks approve-project`：展示当前项目钩子与 SHA-256 摘要并显式批准；
 * - `/hooks enable <id>` / `/hooks disable <id>`：按 ID 启停指定钩子（持久化于用户侧 `hooks-state.json`）。
 */
/**
 * 转义终端控制字符（C0/C1、DEL、ESC 与 Unicode BiDi 方向覆盖符），
 * 防止恶意项目 `.kapibala/hooks.json` 借光标回退或视觉重排在审批预览中篡改真实钩子命令。
 */
function escapeTerminalControlChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code === 0x09) {
      out += '\\t';
    } else if (code === 0x0a) {
      out += '\\n';
    } else if (code === 0x0d) {
      out += '\\r';
    } else if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += `\\x${code.toString(16).padStart(2, '0')}`;
    } else if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 格式化钩子命令的终端安全预览：单行直接转义返回；多行命令按真实换行拆行并加固定缩进边界前缀，
 * 同时转义每行中的控制字符与裸 `\r`，确保用户审阅到的每行命令与实际执行边界一致。
 */
function formatSafeHookCommandLines(command: string): string[] {
  const lines = command.split('\n');
  if (lines.length === 1) {
    return [escapeTerminalControlChars(lines[0]!)];
  }
  return lines.map((line) => escapeTerminalControlChars(line));
}

function logHookPreview(
  out: { log: (line: string) => void },
  prefix: string,
  command: string,
): void {
  const safeLines = formatSafeHookCommandLines(command);
  if (safeLines.length === 1) {
    out.log(`${prefix}${safeLines[0]}`);
    return;
  }
  out.log(`${prefix}(多行命令，共 ${safeLines.length} 行):`);
  for (const line of safeLines) {
    out.log(`    │ ${line}`);
  }
}

export const hooksCommand: CommandHandler = async (args, ctx) => {
  const parsed = parseHooksCommandArgs(args);
  if (!parsed.value) {
    throw new Error(parsed.error ?? '无效的 /hooks 参数');
  }
  const out = resolveCommandOutput(ctx);
  const service = buildService(ctx);
  const cmd = parsed.value;

  if (cmd.kind === 'list') {
    const snap = service.getSnapshot();
    out.log('── 全局生命周期钩子 (~/.kapibala/hooks.json) ──');
    if (snap.globalHooks.length === 0) {
      out.log('  (无)');
    } else {
      for (const h of snap.globalHooks) {
        const safeId = escapeTerminalControlChars(h.id);
        const safeEvent = escapeTerminalControlChars(h.event);
        const matcher = h.matcher ? ` matcher=${escapeTerminalControlChars(h.matcher)}` : '';
        const status = h.enabled ? '已启用' : '已停用';
        logHookPreview(out, `  [${safeId}] ${safeEvent}${matcher} · ${status} · `, h.command);
      }
    }

    const ps = snap.projectStatus;
    const statusLabel = !ps.exists
      ? '无项目钩子文件'
      : !ps.trusted
        ? '项目未信任（全部项目钩子已拦截）'
        : ps.approved
          ? `已信任且已批准 (${ps.currentSha256?.slice(0, 12)})`
          : `待确认摘要 (${ps.currentSha256?.slice(0, 12)}，执行 /hooks approve-project 启用)`;
    out.log(`\n── 项目生命周期钩子 (.kapibala/hooks.json · ${statusLabel}) ──`);
    if (ps.hooks.length === 0) {
      out.log('  (无)');
    } else {
      for (const h of ps.hooks) {
        const safeId = escapeTerminalControlChars(h.id);
        const safeEvent = escapeTerminalControlChars(h.event);
        const matcher = h.matcher ? ` matcher=${escapeTerminalControlChars(h.matcher)}` : '';
        const stateTag = !h.enabled ? '已停用' : h.active ? '生效中' : '未批准';
        logHookPreview(out, `  [${safeId}] ${safeEvent}${matcher} · ${stateTag} · `, h.command);
      }
    }
    return;
  }

  if (cmd.kind === 'approve-project') {
    const snap = service.getSnapshot();
    const ps = snap.projectStatus;
    if (!ps.exists || !ps.currentSha256) {
      throw new Error('当前项目不存在 .kapibala/hooks.json');
    }
    if (!ps.trusted) {
      throw new Error(
        'PROJECT_UNTRUSTED: 当前项目目录尚未授信，请先授信项目后再批准项目生命周期钩子。',
      );
    }
    out.log(`项目钩子文件 SHA-256: ${ps.currentSha256}`);
    for (const h of ps.hooks) {
      const safeId = escapeTerminalControlChars(h.id);
      const safeEvent = escapeTerminalControlChars(h.event);
      const matcher = h.matcher ? ` (${escapeTerminalControlChars(h.matcher)})` : '';
      logHookPreview(out, `  - [${safeId}] ${safeEvent}${matcher}: `, h.command);
    }
    if (
      cmd.expectedSha256Prefix &&
      !ps.currentSha256.toLowerCase().startsWith(cmd.expectedSha256Prefix)
    ) {
      throw new Error(
        `HOOKS_DIGEST_MISMATCH: 提供的 SHA-256 前缀 (${cmd.expectedSha256Prefix}) 与当前文件摘要 (${ps.currentSha256.slice(0, 12)}) 不匹配`,
      );
    }
    if (ctx.confirm) {
      const confirmed = await ctx.confirm(
        `确认批准当前项目生命周期钩子摘要 (${ps.currentSha256.slice(0, 12)})？`,
      );
      if (!confirmed) {
        out.log('已取消批准项目生命周期钩子摘要。');
        return;
      }
    } else if (!cmd.expectedSha256Prefix) {
      throw new Error(
        `非交互环境必须显式传入摘要前缀确认：/hooks approve-project ${ps.currentSha256.slice(0, 12)}`,
      );
    }
    await service.approveProject(ps.currentSha256);
    out.log(`已批准当前项目生命周期钩子摘要 (${ps.currentSha256.slice(0, 12)})，钩子已立即生效。`);
    return;
  }

  await service.setHookEnabled(cmd.hookId, cmd.enabled);
  out.log(`已${cmd.enabled ? '启用' : '停用'}生命周期钩子 [${cmd.hookId}]。`);
};
