/**
 * @fileoverview /plugins 与 /plugin 命令：管理当前会话扩展插件与 4 层声明式插件包（`.kapibala/plugins` / `.agents/plugins`）
 *
 * 约束、边界与为什么：
 * 1. 双层视图统一纳管：同时展示运行时会话内挂载的扩展插件（如 `mcp-ecosystem`）与本地 4 层声明式插件包；
 *    纯只读查询（`list` / `inspect` / `<name>`）可在会话忙碌期安全执行，变更状态操作（`approve` / `enable` / `disable`）标记为 mutating；
 * 2. 终端注入防护：项目声明式插件清单中的名称、描述与字段列表在输出前统一转义 C0/C1 与 Unicode BiDi 控制字符，
 *    避免不受信任仓库借助终端控制序列伪造信任状态或遮蔽摘要；
 * 3. 项目插件信任隔离：项目级插件包须经显式 SHA-256 摘要批准（`/plugins approve <id> [sha256前缀]`）后才激活，
 *    且可执行声明（`hooks` / `native` / `scripts`）会被安全剥离。
 */

import os from 'node:os';
import {
  HostObservabilityHub,
  type PluginSummary,
  PluginsService,
  getSessionMcpPlugin,
  isProjectTrusted,
  loadSettings,
} from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import { color } from '../ui/events.js';
import type { CommandContext, CommandHandler } from './dispatcher.js';

/** 解析后的 `/plugins` 子命令结构。 */
export type ParsedPluginsArgs =
  | { readonly kind: 'list' }
  | { readonly kind: 'inspect'; readonly query: string }
  | {
      readonly kind: 'approve';
      readonly pluginId: string;
      readonly expectedSha256Prefix?: string;
    }
  | { readonly kind: 'toggle'; readonly pluginId: string; readonly enabled: boolean };

/**
 * 解析并校验 `/plugins` 命令参数。
 *
 * 支持子命令：
 * - `/plugins` 或 `/plugins list`
 * - `/plugins inspect <id>` 或兼容旧写法 `/plugins <name>`
 * - `/plugins approve <id> [sha256前缀]`
 * - `/plugins enable <id>` / `/plugins disable <id>`
 */
export function parsePluginsCommandArgs(args: readonly string[]): {
  readonly value?: ParsedPluginsArgs;
  readonly error?: string;
} {
  if (args.length === 0) return { value: { kind: 'list' } };
  const first = args[0]!.trim();
  const sub = first.toLowerCase();
  if (sub === 'list') {
    return args.length === 1
      ? { value: { kind: 'list' } }
      : { error: '/plugins list 不接受额外参数' };
  }
  if (sub === 'inspect') {
    if (args.length !== 2 || !args[1]?.trim()) {
      return { error: '用法: /plugins inspect <id>' };
    }
    return { value: { kind: 'inspect', query: args[1].trim() } };
  }
  if (sub === 'approve') {
    if (args.length < 2 || args.length > 3 || !args[1]?.trim()) {
      return { error: '用法: /plugins approve <id> [sha256前缀]' };
    }
    const prefix = args[2]?.trim();
    if (prefix !== undefined && !/^[a-f0-9]{6,64}$/i.test(prefix)) {
      return { error: 'SHA-256 摘要前缀必须为 6–64 位十六进制字符' };
    }
    return {
      value: {
        kind: 'approve',
        pluginId: args[1].trim(),
        ...(prefix ? { expectedSha256Prefix: prefix.toLowerCase() } : {}),
      },
    };
  }
  if (sub === 'enable' || sub === 'disable') {
    if (args.length !== 2 || !args[1]?.trim()) {
      return { error: `用法: /plugins ${sub} <id>` };
    }
    return {
      value: {
        kind: 'toggle',
        pluginId: args[1].trim(),
        enabled: sub === 'enable',
      },
    };
  }
  if (args.length === 1 && first) {
    return { value: { kind: 'inspect', query: first } };
  }
  return {
    error:
      '用法: /plugins [list | inspect <id> | approve <id> [sha256前缀] | enable <id> | disable <id>]',
  };
}

/** 供 `COMMAND_CATALOG` 校验 `/plugins` 入参的静态校验器。 */
export function validatePluginsCommandArgs(args: string[]): string | undefined {
  return parsePluginsCommandArgs(args).error;
}

/** 判定本次 `/plugins` 调用是否变更持久化状态（`approve` / `enable` / `disable` 为变更操作）。 */
export function isPluginsCommandMutating(args: string[]): boolean {
  const parsed = parsePluginsCommandArgs(args).value;
  if (!parsed) return false;
  return parsed.kind === 'approve' || parsed.kind === 'toggle';
}

function escapeTerminalControlChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code === 0x09) out += '\\t';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      out += `\\u{${code.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function hasWorkspaceOrHomeContext(ctx: CommandContext): boolean {
  return Boolean(ctx.homeDir || ctx.projectRoot || ctx.session.workspaceRoot);
}

function buildPluginsService(ctx: CommandContext): PluginsService {
  const homeDir = ctx.homeDir ?? os.homedir();
  const projectRoot = ctx.projectRoot ?? ctx.session.workspaceRoot;
  const loaded = loadSettings({ homeDir, cwd: projectRoot, includeProject: false });
  const trusted = projectRoot ? isProjectTrusted(loaded.settings, projectRoot) : false;
  const eventLogger =
    ctx.eventLogger ??
    new HostObservabilityHub({ homeDir, process: 'cli' }).forDomain(
      'host.plugin',
      ctx.session.conversationId,
    );
  return new PluginsService({
    homeDir,
    projectRoot,
    projectTrusted: trusted,
    eventLogger,
    sessionId: ctx.session.conversationId,
  });
}

function formatBundleStatus(bundle: PluginSummary): string {
  if (!bundle.enabled) return '已停用';
  if (bundle.provenance.scope === 'project' && !bundle.approved) {
    return '待批准';
  }
  return '已激活';
}

/**
 * `/plugins` / `/plugin` 命令统一处理器。
 *
 * - 只读视图合并会话运行时插件与 4 层声明式插件包；
 * - 变更子命令（`approve` / `enable` / `disable`）写入用户侧 `TrustDigestsStore` 与全局 `disabledPlugins`。
 */
export const pluginsCommand: CommandHandler = async (args: string[], ctx: CommandContext) => {
  const parsed = parsePluginsCommandArgs(args);
  if (!parsed.value) {
    resolveCommandOutput(ctx).log(parsed.error!);
    return;
  }

  const out = resolveCommandOutput(ctx);
  const action = parsed.value;
  const isTTY = Boolean(process.stdout.isTTY);

  if (action.kind === 'approve') {
    const projectRoot = ctx.projectRoot ?? ctx.session.workspaceRoot;
    if (!projectRoot) {
      out.log('当前会话无项目工作区上下文，无法执行项目插件批准。');
      return;
    }
    const service = buildPluginsService(ctx);
    const snapshot = service.getSnapshot();
    const target = snapshot.summaries.find(
      (p) => p.id.toLowerCase() === action.pluginId.toLowerCase(),
    );
    if (!target) {
      out.log(`未找到扩展插件: '${escapeTerminalControlChars(action.pluginId)}'。`);
      return;
    }
    if (target.provenance.scope !== 'project') {
      out.log(`插件 '${escapeTerminalControlChars(target.id)}' 为用户全局插件，无需项目批准。`);
      return;
    }
    if (
      action.expectedSha256Prefix &&
      !target.digest.toLowerCase().startsWith(action.expectedSha256Prefix)
    ) {
      out.log(
        `SHA-256 前缀不匹配：期望 ${action.expectedSha256Prefix}，实际 ${target.digest.slice(0, 12)}。`,
      );
      return;
    }
    service.approveProjectPlugin(target.id, target.digest);
    out.log(
      `已批准项目插件 '${escapeTerminalControlChars(target.id)}'（SHA-256: ${target.digest.slice(0, 12)}）。`,
    );
    return;
  }

  if (action.kind === 'toggle') {
    const service = buildPluginsService(ctx);
    const snapshot = service.getSnapshot();
    const target = snapshot.summaries.find(
      (p) => p.id.toLowerCase() === action.pluginId.toLowerCase(),
    );
    if (!target) {
      out.log(`未找到扩展插件: '${escapeTerminalControlChars(action.pluginId)}'。`);
      return;
    }
    const targetScope = target.provenance.scope === 'project' ? 'project' : 'global';
    service.togglePlugin(target.id, targetScope, action.enabled);
    out.log(
      `已${action.enabled ? '启用' : '停用'}插件 '${escapeTerminalControlChars(target.id)}'（全局持久化于 ~/.kapibala/settings.json）。`,
    );
    return;
  }

  const runtimePlugins = ctx.session.getPlugins();
  const bundleSnapshot = hasWorkspaceOrHomeContext(ctx)
    ? buildPluginsService(ctx).getSnapshot()
    : undefined;
  const bundles = bundleSnapshot?.summaries ?? [];

  if (action.kind === 'inspect') {
    const queryLower = action.query.toLowerCase();
    const runtimeMatched = runtimePlugins.find((p) => p.name.toLowerCase() === queryLower);
    if (runtimeMatched) {
      out.log(
        `\n🧩 扩展插件详情: ${color(runtimeMatched.name, 1, isTTY)} (v${runtimeMatched.version ?? 'unknown'})`,
      );
      if (runtimeMatched.description) {
        out.log(`  描述: ${runtimeMatched.description}`);
      }

      const contrib = runtimeMatched.contributes;
      if (contrib?.commands && contrib.commands.length > 0) {
        out.log(`\n  🛠 贡献命令（共 ${contrib.commands.length} 个）：`);
        for (const cmd of contrib.commands) {
          out.log(`    · ${color(`/${cmd.name}`, 1, isTTY)}: ${cmd.description}`);
          if (cmd.usage) out.log(`      用法: ${cmd.usage}`);
        }
      }

      if (contrib?.skillsRoots && contrib.skillsRoots.length > 0) {
        out.log(`\n  📚 附加技能根目录（共 ${contrib.skillsRoots.length} 个）：`);
        for (const root of contrib.skillsRoots) out.log(`    · ${root}`);
      }

      const mcpPlugin = getSessionMcpPlugin(ctx.session);
      if (mcpPlugin && mcpPlugin.name === runtimeMatched.name) {
        const statuses = mcpPlugin.manager.getAllStatuses();
        out.log(`\n  🐾 MCP 运行状态概况（共 ${statuses.length} 个配置服务）：`);
        for (const s of statuses) {
          const toolCount = mcpPlugin.manager.getServerTools(s.name).length;
          const promptCount = mcpPlugin.promptRegistry.getPromptsByServer(s.name).length;
          out.log(
            `    · ${s.name}: ${s.connectionState} (Tools: ${toolCount}, Prompts: ${promptCount})`,
          );
        }
      }
      out.log('');
      return;
    }

    const bundleMatched = bundles.find((b) => b.id.toLowerCase() === queryLower);
    if (bundleMatched) {
      out.log(
        `\n📦 声明式插件包详情: ${color(escapeTerminalControlChars(bundleMatched.id), 1, isTTY)} (v${escapeTerminalControlChars(bundleMatched.version ?? 'unknown')})`,
      );
      out.log(
        `  来源: ${bundleMatched.provenance.scope}/${bundleMatched.provenance.origin} · 状态: ${formatBundleStatus(bundleMatched)}`,
      );
      out.log(`  摘要: ${bundleMatched.digest}`);
      if (bundleMatched.description) {
        out.log(`  描述: ${escapeTerminalControlChars(bundleMatched.description)}`);
      }
      out.log(
        `  声明资产: Skills ${bundleMatched.skillCount} 个 · Agents ${bundleMatched.agentCount} 个 · MCP ${bundleMatched.mcpCount} 个`,
      );
      if (bundleMatched.strippedExecutableFields.length > 0) {
        out.log(
          `  已剥离可执行字段: ${bundleMatched.strippedExecutableFields.map(escapeTerminalControlChars).join(', ')}`,
        );
      }
      out.log('');
      return;
    }

    out.log(
      `未找到扩展插件: '${escapeTerminalControlChars(queryLower)}'。输入 /plugins 查看已挂载插件列表。`,
    );
    return;
  }

  if (runtimePlugins.length === 0 && bundles.length === 0) {
    out.log('当前会话未挂载任何扩展插件（可通过配置文件或启动参数启用扩展生态）。');
    return;
  }

  if (runtimePlugins.length > 0) {
    out.log(`\n🧩 当前会话已挂载扩展插件清单（共 ${runtimePlugins.length} 个）：`);
    for (const p of runtimePlugins) {
      const ver = p.version ? `(v${p.version})` : '';
      out.log(`  · ${color(p.name, 1, isTTY)} ${ver}`);
      if (p.description) out.log(`    描述: ${p.description}`);
      const cmds = p.contributes?.commands;
      if (cmds && cmds.length > 0) {
        const cmdNames = cmds.map((c) => `/${c.name}`).join(', ');
        out.log(`    贡献命令: ${color(cmdNames, 36, isTTY)}`);
      }
      const mcpPlugin = getSessionMcpPlugin(ctx.session);
      if (mcpPlugin && mcpPlugin.name === p.name) {
        const statuses = mcpPlugin.manager.getAllStatuses();
        const readyCount = statuses.filter((s) => s.connectionState === 'ready').length;
        out.log(`    生态概况: ${statuses.length} 个 MCP 服务 (已就绪 ${readyCount} 个)`);
      }
    }
  }

  if (bundles.length > 0) {
    out.log(`\n📦 已发现声明式插件包（共 ${bundles.length} 个）：`);
    for (const b of bundles) {
      const status = formatBundleStatus(b);
      out.log(
        `  · ${color(escapeTerminalControlChars(b.id), 1, isTTY)} [${b.provenance.scope}/${b.provenance.origin}] (${status}) · Skills:${b.skillCount} Agents:${b.agentCount} MCP:${b.mcpCount}`,
      );
      if (b.strippedExecutableFields.length > 0) {
        out.log(`    安全提示: 已剥离可执行字段 (${b.strippedExecutableFields.join(', ')})`);
      }
    }
  }

  out.log(
    '\n提示: 使用 /plugins inspect <id> 查看详情；项目级插件需 /plugins approve <id> [sha256前缀] 后激活。\n',
  );
};
