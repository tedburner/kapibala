import os from 'node:os';
import {
  type PermissionRuleScope,
  type ShellCommandClass,
  isProjectAllowMaxClassAllowed,
  isValidShellCommandClass,
  validatePermissionRule,
} from '@kiturone/kapibala';
import { HostObservabilityHub, PermissionsConfigService } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandContext, CommandHandler } from './dispatcher.js';
import { modeCommand } from './mode.js';

const MODE_ARGS = new Set(['approval', 'plan', 'auto', 'full-access']);

interface CommandToken {
  readonly value: string;
  readonly quoted: boolean;
}

/** 解析 `/permissions` 原始尾串为支持引号的词元数组，保留含空格或 `--` 前缀的受引号保护规则模式（如 `"pnpm test*"`、`"--foo"`）。 */
function tokenizeCommandTail(raw: string): CommandToken[] {
  const tokens: CommandToken[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasQuote = false;
  let hasContent = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasQuote = true;
      hasContent = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasContent) {
        tokens.push({ value: current, quoted: hasQuote });
        current = '';
        hasQuote = false;
        hasContent = false;
      }
      continue;
    }
    current += ch;
    hasContent = true;
  }
  if (hasContent) tokens.push({ value: current, quoted: hasQuote });
  return tokens;
}

/** 解析后的 `/permissions` 子命令结构。 */
export type ParsedPermissionsArgs =
  | { readonly kind: 'overview' }
  | { readonly kind: 'list' }
  | { readonly kind: 'mode'; readonly modeArg: string }
  | {
      readonly kind: 'upsert';
      readonly effect: 'allow' | 'deny';
      readonly action: string;
      readonly resource: string;
      readonly scope: PermissionRuleScope;
      readonly maxClass: ShellCommandClass;
    }
  | { readonly kind: 'remove'; readonly ruleId: string }
  | { readonly kind: 'approve-project'; readonly expectedSha256Prefix?: string };

function defaultMaxClassForAction(action: string): ShellCommandClass {
  if (action === 'web_fetch') return 'network';
  return 'workspace-write';
}

/**
 * 解析并校验 `/permissions` 原始参数（兼容 `/permissions approval|plan|auto|full-access` 及规则子命令）。
 */
export function parsePermissionsCommandArgs(args: readonly string[]): {
  readonly value?: ParsedPermissionsArgs;
  readonly error?: string;
} {
  const raw = args.join(' ').trim();
  if (!raw) return { value: { kind: 'overview' } };
  const tokens = tokenizeCommandTail(raw);
  if (tokens.length === 0) return { value: { kind: 'overview' } };

  const sub = tokens[0]!.value.toLowerCase();
  if (MODE_ARGS.has(sub)) {
    if (tokens.length !== 1) return { error: '切换权限模式不接受额外参数' };
    return { value: { kind: 'mode', modeArg: sub } };
  }
  if (sub === 'list') {
    if (tokens.length !== 1) return { error: '/permissions list 不接受额外参数' };
    return { value: { kind: 'list' } };
  }
  if (sub === 'approve-project') {
    if (tokens.length > 2) return { error: '用法: /permissions approve-project [sha256前缀]' };
    const prefix = tokens[1]?.value.trim();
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
  if (sub === 'remove') {
    if (tokens.length !== 2 || !tokens[1]?.value.trim()) {
      return { error: '缺少规则 ID（用法: /permissions remove <id>）' };
    }
    return { value: { kind: 'remove', ruleId: tokens[1].value.trim() } };
  }
  if (sub === 'allow' || sub === 'deny') {
    let scope: PermissionRuleScope = 'global';
    let explicitScopeCount = 0;
    let maxClass: ShellCommandClass | undefined;
    const positional: string[] = [];

    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (!token.quoted && token.value === '--project') {
        scope = 'project';
        explicitScopeCount++;
      } else if (!token.quoted && token.value === '--global') {
        scope = 'global';
        explicitScopeCount++;
      } else if (!token.quoted && token.value === '--session') {
        scope = 'session';
        explicitScopeCount++;
      } else if (!token.quoted && token.value === '--max-class') {
        const next = tokens[++i]?.value;
        if (!next || !isValidShellCommandClass(next)) {
          return {
            error:
              '无效的 --max-class（可选: read | workspace-write | vcs-write | network | destructive | escape | unknown）',
          };
        }
        maxClass = next;
      } else if (!token.quoted && token.value.startsWith('--')) {
        return { error: `未知选项: ${token.value}` };
      } else {
        positional.push(token.value);
      }
    }

    if (explicitScopeCount > 1) {
      return { error: '--project / --global / --session 不能同时指定' };
    }
    if (positional.length < 2) {
      return {
        error: `缺少工具名或资源模式（用法: /permissions ${sub} <tool> <pattern> [--project|--global|--session]）`,
      };
    }
    const action = positional[0]!;
    const resource = positional.slice(1).join(' ').trim();
    const resolvedMaxClass = maxClass ?? defaultMaxClassForAction(action);

    if (
      scope === 'project' &&
      sub === 'allow' &&
      !isProjectAllowMaxClassAllowed(resolvedMaxClass)
    ) {
      return {
        error: `项目级 allow 规则 maxClass 最高仅允许 workspace-write（当前为 ${resolvedMaxClass}，请改用 --global）`,
      };
    }

    const validation = validatePermissionRule({
      id: 'cli_check',
      action,
      resource,
      effect: sub,
      maxClass: resolvedMaxClass,
    });
    if (!validation.valid) {
      return { error: validation.reason };
    }

    return {
      value: {
        kind: 'upsert',
        effect: sub,
        action,
        resource,
        scope,
        maxClass: resolvedMaxClass,
      },
    };
  }

  return { error: '未知权限模式或子命令' };
}

/** 供 `COMMAND_CATALOG` 校验 `/permissions` 入参的静态校验器。 */
export function validatePermissionsCommandArgs(args: string[]): string | undefined {
  return parsePermissionsCommandArgs(args).error;
}

/** 判定本次 `/permissions` 调用是否改变会话或磁盘状态（供忙碌期门禁消费）。 */
export function isPermissionsCommandMutating(args: string[]): boolean {
  const parsed = parsePermissionsCommandArgs(args).value;
  if (!parsed) return false;
  return parsed.kind !== 'overview' && parsed.kind !== 'list';
}

function buildService(ctx: CommandContext): PermissionsConfigService {
  const homeDir = ctx.homeDir ?? os.homedir();
  const projectRoot = ctx.projectRoot ?? ctx.session.workspaceRoot;
  const eventLogger =
    ctx.eventLogger ??
    new HostObservabilityHub({ homeDir, process: 'cli' }).forDomain(
      'host.permission',
      ctx.session.conversationId,
    );
  return new PermissionsConfigService({
    homeDir,
    projectRoot,
    eventLogger,
    sessionId: ctx.session.conversationId,
  });
}

/** 转义 C0/C1 控制符、DEL 与 Unicode BiDi 方向覆盖符，防止恶意项目权限规则借终端控制序列欺骗审批预览。 */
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

function formatRulePreviewLine(r: {
  readonly id: string;
  readonly effect: string;
  readonly action: string;
  readonly resource: string;
  readonly maxClass: string;
}): string {
  return `[${escapeTerminalControlChars(r.id)}] ${r.effect.toUpperCase()} ${escapeTerminalControlChars(r.action)} ${escapeTerminalControlChars(r.resource)} (max: ${escapeTerminalControlChars(r.maxClass)})`;
}

function printRulesSnapshot(ctx: CommandContext, includeModeHeader: boolean): void {
  const out = resolveCommandOutput(ctx);
  if (includeModeHeader) {
    out.log(`当前权限模式: ${ctx.session.getMode()}`);
    out.log('模式可选: approval | plan | auto | full-access');
  }
  const service = buildService(ctx);
  const snapshot = service.getSnapshot(ctx.session.getSessionPermissionRules());

  out.log('\n── 全局规则 (~/.kapibala/permissions.json) ──');
  if (snapshot.globalRules.length === 0) {
    out.log('  (无)');
  } else {
    for (const r of snapshot.globalRules) {
      out.log(`  ${formatRulePreviewLine(r)}`);
    }
  }

  const ps = snapshot.projectStatus;
  const statusLabel = !ps.exists
    ? '无项目规则文件'
    : !ps.trusted
      ? '项目未信任（规则未生效）'
      : ps.approved
        ? `已信任且已批准 (${ps.currentSha256?.slice(0, 12)})`
        : `待确认摘要 (${ps.currentSha256?.slice(0, 12)}，执行 /permissions approve-project 启用)`;
  out.log(`\n── 项目规则 (.kapibala/permissions.json · ${statusLabel}) ──`);
  if (ps.strippedHighRiskCount > 0) {
    out.log(
      `  [警告] 已自动剔除 ${ps.strippedHighRiskCount} 条高危项目 allow 规则（maxClass > workspace-write）。`,
    );
  }
  if (ps.rules.length === 0) {
    out.log('  (无)');
  } else {
    for (const r of ps.rules) {
      const activeTag = ps.trusted && ps.approved ? '' : ' [未生效]';
      out.log(`  ${formatRulePreviewLine(r)}${activeTag}`);
    }
  }

  out.log('\n── 当前会话记忆规则 ──');
  if (snapshot.sessionRules.length === 0) {
    out.log('  (无)');
  } else {
    for (const r of snapshot.sessionRules) {
      out.log(`  ${formatRulePreviewLine(r)}`);
    }
  }
}

/**
 * `/permissions` 命令统一入口（016 P1.3 / 019 §6）：
 * - 兼容 `/permissions [approval|plan|auto|full-access]`（及 `/mode` 别名）切换权限模式；
 * - 新增 `list`、`allow`、`deny`、`remove` 与 `approve-project` 管理三级持久化规则与项目摘要确认。
 */
export const permissionsCommand: CommandHandler = async (args, ctx) => {
  const parsed = parsePermissionsCommandArgs(args);
  if (!parsed.value) {
    throw new Error(parsed.error ?? '无效的 /permissions 参数');
  }
  const out = resolveCommandOutput(ctx);
  const cmd = parsed.value;

  if (cmd.kind === 'mode') {
    await modeCommand([cmd.modeArg], ctx);
    return;
  }
  if (cmd.kind === 'overview') {
    printRulesSnapshot(ctx, true);
    return;
  }
  if (cmd.kind === 'list') {
    printRulesSnapshot(ctx, false);
    return;
  }

  const clearCaches = (): void => {
    ctx.clearApprovalCache?.();
    ctx.session.clearApprovalCache?.();
  };

  const service = buildService(ctx);
  if (cmd.kind === 'upsert') {
    if (cmd.scope === 'session') {
      const rule = ctx.session.upsertSessionPermissionRule({
        action: cmd.action,
        resource: cmd.resource,
        effect: cmd.effect,
        maxClass: cmd.maxClass,
      });
      await ctx.eventLogger?.recordAudit({
        level: 'info',
        domain: 'host.permission',
        event: 'permission.rule_upserted',
        sessionId: ctx.session.conversationId,
        fields: {
          ruleId: rule.id,
          ruleScope: 'session',
          toolName: rule.action,
          decision: rule.effect,
          maxClass: rule.maxClass,
        },
      });
      if (rule.effect === 'deny') clearCaches();
      out.log(`已写入会话权限规则 ${formatRulePreviewLine(rule)}`);
      return;
    }
    const rule = await service.upsertRule(cmd.scope, {
      action: cmd.action,
      resource: cmd.resource,
      effect: cmd.effect,
      maxClass: cmd.maxClass,
    });
    if (rule.effect === 'deny') clearCaches();
    const scopeLabel = cmd.scope === 'project' ? '项目' : '全局';
    out.log(`已写入${scopeLabel}权限规则 ${formatRulePreviewLine(rule)}`);
    return;
  }

  if (cmd.kind === 'remove') {
    if (ctx.session.removeSessionPermissionRule(cmd.ruleId)) {
      clearCaches();
      await ctx.eventLogger?.recordAudit({
        level: 'info',
        domain: 'host.permission',
        event: 'permission.rule_removed',
        sessionId: ctx.session.conversationId,
        fields: {
          ruleId: cmd.ruleId,
          ruleScope: 'session',
        },
      });
      out.log(`已移除会话权限规则 [${escapeTerminalControlChars(cmd.ruleId)}]。`);
      return;
    }
    if (await service.removeRule('global', cmd.ruleId)) {
      clearCaches();
      out.log(`已移除全局权限规则 [${escapeTerminalControlChars(cmd.ruleId)}]。`);
      return;
    }
    const snap = service.getSnapshot(ctx.session.getSessionPermissionRules());
    if (
      snap.projectStatus.exists &&
      snap.projectStatus.rules.some((rule) => rule.id === cmd.ruleId)
    ) {
      if (await service.removeRule('project', cmd.ruleId)) {
        clearCaches();
        out.log(`已移除项目权限规则 [${escapeTerminalControlChars(cmd.ruleId)}]。`);
        return;
      }
    }
    throw new Error(`未找到规则 ID: ${cmd.ruleId}`);
  }

  if (cmd.kind === 'approve-project') {
    const snap = service.getSnapshot(ctx.session.getSessionPermissionRules());
    const ps = snap.projectStatus;
    if (!ps.exists || !ps.currentSha256) {
      throw new Error('当前项目不存在 .kapibala/permissions.json');
    }
    if (!ps.trusted) {
      throw new Error(
        'PROJECT_UNTRUSTED: 当前项目目录尚未授信，请先授信项目后再批准项目权限规则。',
      );
    }
    out.log(`项目规则文件 SHA-256: ${ps.currentSha256}`);
    if (ps.strippedHighRiskCount > 0) {
      out.log(
        `[提示] ${ps.strippedHighRiskCount} 条高危 allow 规则（maxClass > workspace-write）已被剔除，不会生效。`,
      );
    }
    for (const r of ps.rules) {
      out.log(`  - ${formatRulePreviewLine(r)}`);
    }
    if (
      cmd.expectedSha256Prefix &&
      !ps.currentSha256.toLowerCase().startsWith(cmd.expectedSha256Prefix)
    ) {
      throw new Error(
        `PERMISSION_DIGEST_MISMATCH: 提供的 SHA-256 前缀 (${cmd.expectedSha256Prefix}) 与当前文件摘要 (${ps.currentSha256.slice(0, 12)}) 不匹配`,
      );
    }
    if (ctx.confirm) {
      const confirmed = await ctx.confirm(
        `确认批准当前项目权限规则摘要 (${ps.currentSha256.slice(0, 12)})？`,
      );
      if (!confirmed) {
        out.log('已取消批准项目权限规则摘要。');
        return;
      }
    } else if (!cmd.expectedSha256Prefix) {
      throw new Error(
        `非交互环境必须显式传入摘要前缀确认：/permissions approve-project ${ps.currentSha256.slice(0, 12)}`,
      );
    }
    await service.approveProject(ps.currentSha256);
    out.log(`已批准当前项目权限规则摘要 (${ps.currentSha256.slice(0, 12)})，规则已立即生效。`);
  }
};
