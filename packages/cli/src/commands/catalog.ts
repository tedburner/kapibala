import { PRIMARY_MODEL_ROLES, ROUTABLE_MODEL_ROLES } from '@kiturone/kapibala-host/internal';
import { isInteractiveTerminal } from '../input-coordinator.js';
import { BOTS_COMMAND_DEFINITION } from './bots.js';
import { validateBranchCommandArgs } from './branch.js';
import { validateCheckpointsCommandArgs } from './checkpoints.js';
import { CRON_COMMAND_DEFINITION } from './cron.js';
import { parseDelegateInput } from './delegate.js';
import { validateExternalCommandArgs } from './external.js';
import { isHooksCommandMutating, validateHooksCommandArgs } from './hooks.js';
import { validateLogsCommandArgs } from './logs.js';
import { parseMcpConfigArgs, parseMcpImportArgs } from './mcp.js';
import { isPermissionsCommandMutating, validatePermissionsCommandArgs } from './permissions.js';
import { PLAN_COMMAND_DEFINITION } from './plan.js';
import { isPluginsCommandMutating, validatePluginsCommandArgs } from './plugins.js';
import { REVIEW_COMMAND_DEFINITION } from './review.js';
import { parseSkillImportArgs, parseSkillTask } from './skills.js';
import { SWARM_COMMAND_DEFINITION } from './swarm.js';
import { V0115_COMMAND_DEFINITIONS, validateHistoryImportArgs } from './v0115-definitions.js';
import { isWorktreesCommandMutating, validateWorktreesCommandArgs } from './worktrees.js';

/** 单个命令的静态定义：`/help`、注册冲突检查与运行期门禁共用的唯一事实。 */
export interface CommandDefinition {
  name: string;
  aliases?: string[];
  usage: string;
  description: string;
  group: 'session' | 'context' | 'model' | 'permissions' | 'diagnostic';
  /** 会话内交互分级（缺省视为需要交互，保守降级）。 */
  interactionLevel?: 'none' | 'select' | 'question' | 'secret';
  /** 尾部不按空白切分，整段作为单个参数传递（供 /rename 这类自由文本）。 */
  rawTail?: boolean;
  mutates: (args: string[]) => boolean;
  validate: (args: string[]) => string | undefined;
}

const none = (args: string[]) => (args.length ? '不接受参数' : undefined);
const one = (args: string[]) => (args.length > 1 ? '最多接受一个参数' : undefined);
/** 可选上限的计数参数：至多一个正整数且不超过 maximum。 */
const integer = (args: string[], maximum = Number.MAX_SAFE_INTEGER) =>
  args.length > 1 ||
  (args[0] !== undefined &&
    (!/^[1-9]\d*$/.test(args[0]) ||
      !Number.isSafeInteger(Number(args[0])) ||
      Number(args[0]) > maximum))
    ? '参数必须为范围内的正整数'
    : undefined;
function settings(args: string[]) {
  if (!args.length || (args[0] === 'setup' && args.length === 1)) return;
  if (args[0] !== 'default' || args.length !== 2) return '使用 setup 或 default <id>';
}
// /model 的参数白名单：无参、key [id]、setup、set-default <id>、route <主任务角色>、
// 显式角色绑定 <角色> <id>，以及裸 <id> 直切。
const model = (args: string[]) =>
  !args.length ||
  (args[0] === 'key' && args.length <= 2) ||
  (args[0] === 'setup' && args.length === 1) ||
  (args[0] === 'set-default' && args.length === 2) ||
  (args[0] === 'route' && args.length === 2 && PRIMARY_MODEL_ROLES.includes(args[1] as never)) ||
  (ROUTABLE_MODEL_ROLES.includes(args[0] as never) && args.length === 2) ||
  (![...ROUTABLE_MODEL_ROLES, 'route', 'key', 'setup', 'set-default'].includes(args[0]) &&
    args.length === 1)
    ? undefined
    : '模型参数或子命令不正确';

const mcp = (args: string[]) => {
  if (args.length === 0) return undefined;
  const sub = args[0];
  if (['tools', 'reconnect', 'enable', 'disable'].includes(sub)) {
    return args.length === 2 && args[1].trim() ? undefined : `用法: /mcp ${sub} <server>`;
  }
  if (['approve', 'revoke'].includes(sub)) {
    return args.length === 2 && args[1].trim() ? undefined : `用法: /mcp ${sub} <server>`;
  }
  if (['add', 'remove', 'edit'].includes(sub)) {
    const parsed = parseMcpConfigArgs(args.slice(1));
    return parsed.options ? undefined : parsed.error;
  }
  if (sub === 'import') {
    const parsed = parseMcpImportArgs(args.slice(1));
    return parsed.value ? undefined : parsed.error;
  }
  return '用法: /mcp [tools <server> | reconnect <server> | enable <server> | disable <server> | add|remove|edit <name> ... | import [<server>|--all] ... | approve|revoke <server>]';
};

const history = (args: string[]) => {
  if (args.length === 0) return undefined;
  if (args[0] === 'import') return validateHistoryImportArgs(args);
  if (args[0] === '--tree' || args[0] === '--agents') {
    return args.length === 1 ? undefined : '选项 --tree 与 --agents 不接受额外参数';
  }
  if (args[0] === '--all') {
    return args.length === 1 || (args.length === 2 && /^[1-9]\d*$/.test(args[1]))
      ? undefined
      : '用法: /history --all [页码]';
  }
  if (args[0] === '--search' || args[0] === '-s') {
    return args.length >= 2 ? undefined : '用法: /history --search <关键词>';
  }
  return integer(args);
};

const quote = (args: string[]) => {
  if (!args.length) return undefined;
  if (args[0] === '--list') {
    if (args.length === 1) return undefined;
    return args.length === 3 && args[1] === '--remove' && /^[1-9]\d*$/.test(args[2])
      ? undefined
      : '用法: /quote --list [--remove <序号>]';
  }
  if (args[0] === '--search')
    return args.length >= 2 ? undefined : '用法: /quote --search <关键词>';
  return args.length === 1
    ? undefined
    : '用法: /quote [<sessionId>[#<recordId>]] | /quote --search <query> | /quote --list';
};

const archive = (args: string[]) => {
  if (args.length === 0)
    return '用法: /archive <id> | /archive list [page] | /archive restore <id>';
  if (args[0] === 'list') {
    return args.length === 1 || (args.length === 2 && /^[1-9]\d*$/.test(args[1]))
      ? undefined
      : '用法: /archive list [page]';
  }
  if (args[0] === 'restore') {
    return args.length === 2 && args[1].trim() ? undefined : '用法: /archive restore <id>';
  }
  return args.length === 1 ? undefined : '用法: /archive <id>';
};

const agents = (args: string[]) => {
  if (args.length === 0) return undefined;
  const sub = args[0];
  if (sub === 'show' || sub === 'cancel' || sub === 'collect' || sub === 'inspect') {
    return args.length === 2 && args[1]?.trim()
      ? undefined
      : `用法: /agents ${sub} <${sub === 'inspect' ? 'name' : 'agentId'}>`;
  }
  if (sub === 'list' || sub === 'import') return undefined;
  return '用法: /agents [show <id> | cancel <id> | collect <id> | list | inspect <name> | import [harness/name]]';
};

const delegate = (args: string[]) => {
  if (args.length !== 1 || !args[0]?.trim()) {
    return '用法: /delegate <任务描述> [--role <角色> | --agent <代理名>] [--model <模型 id>] [--name <名称>] [--worktree [--branch <分支名>]]';
  }
  const parsed = parseDelegateInput(args[0]);
  if (parsed.flagError) return parsed.flagError;
  return parsed.task
    ? undefined
    : '用法: /delegate <任务描述> [--role <角色> | --agent <代理名>] [--model <模型 id>] [--name <名称>] [--worktree [--branch <分支名>]]';
};

const delegations = (args: string[]) => {
  if (args.length === 0 || args[0] === 'list') {
    return args.length <= 1 ? undefined : '用法: /delegations [list]';
  }
  if (args[0] === 'prune') {
    return args.length === 1 ? undefined : '用法: /delegations prune';
  }
  const sub = args[0];
  if (['show', 'open', 'cancel', 'delete'].includes(sub)) {
    return args.length === 2 && args[1].trim() ? undefined : `用法: /delegations ${sub} <id>`;
  }
  return '用法: /delegations [list | prune | show <id> | open <id> | cancel <id> | delete <id>]';
};

const watches = (args: string[]) => {
  if (args.length === 0) return undefined;
  if (args[0] === 'cancel') {
    return args.length === 2 && args[1].trim() ? undefined : '用法: /watches cancel <watchId>';
  }
  return '用法: /watches [cancel <watchId>]';
};

// rawTail 命令经分发器切分后 args 至多一个元素，「最多一个参数」分支恒假，不再保留死代码；
// inspect 尾部先归一空白再判断，与 handler 内的 trim 行为对齐（容忍多余空格，不把多空格误判成查询）。
const skills = (args: string[]) => {
  const raw = args[0];
  if (!raw) return undefined;
  const normalized = raw.trim().replace(/\s+/g, ' ');
  if (!normalized || normalized === 'inspect' || normalized === 'inspect --json') return undefined;
  return normalized.startsWith('inspect ') ? '用法: /skills inspect [--json]' : undefined;
};

/**
 * 解析 /prompt 原始输入行，提取 `<server>/<name>` 与可选参数。
 */
export function parsePromptInvocation(
  input: string,
): { promptId: string; rawArgs?: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const spaceIdx = trimmed.search(/\s/);
  const promptId = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const rawArgs = spaceIdx === -1 ? undefined : trimmed.slice(spaceIdx).trim();

  const slashIdx = promptId.indexOf('/');
  if (slashIdx <= 0 || slashIdx === promptId.length - 1) {
    return null;
  }
  return { promptId, rawArgs: rawArgs && rawArgs.length > 0 ? rawArgs : undefined };
}

/** 注册、帮助、别名、参数和状态门的唯一命令定义，不列出尚未交付的未来能力。 */
export const COMMAND_CATALOG: readonly CommandDefinition[] = [
  {
    name: 'plugins',
    interactionLevel: 'none',
    aliases: ['plugin'],
    usage:
      '/plugins [list | inspect <id> | approve <id> [sha256前缀] | enable <id> | disable <id> | <name>]',
    description: '查看、启停或批准当前会话扩展插件与 4 层声明式插件包贡献清单',
    group: 'diagnostic',
    mutates: isPluginsCommandMutating,
    validate: validatePluginsCommandArgs,
  },
  {
    name: 'mcp',
    interactionLevel: 'none',
    usage:
      '/mcp [tools <server> | reconnect <server> | enable <server> | disable <server> | add|remove|edit <name> ... | import [<server>|--all] ... | approve|revoke <server>]',
    description:
      '查看 MCP 服务状态、工具；配置级增删改与跨工具导入走 mcp.json 事务（--project 需已信任项目）；approve/revoke 维护逐服务器启动批准',
    group: 'diagnostic',
    mutates: (args) => {
      if (args.length === 0) return false;
      if (args[0] === 'import') {
        const parsed = parseMcpImportArgs(args.slice(1));
        return Boolean(parsed.value && (parsed.value.all || parsed.value.name));
      }
      return [
        'reconnect',
        'enable',
        'disable',
        'add',
        'remove',
        'edit',
        'approve',
        'revoke',
      ].includes(args[0]);
    },
    validate: mcp,
  },
  {
    name: 'prompts',
    interactionLevel: 'none',
    usage: '/prompts [query]',
    description: '搜索 MCP 提示词模板与参数',
    group: 'diagnostic',
    rawTail: true,
    mutates: () => false,
    validate: one,
  },
  {
    name: 'prompt',
    interactionLevel: 'none',
    usage: '/prompt <server/name> [arguments-json]',
    description: '执行 MCP 提示词模板任务',
    group: 'session',
    rawTail: true,
    mutates: () => true,
    validate: (args) =>
      args.length === 1 && parsePromptInvocation(args[0])
        ? undefined
        : '请输入合法提示词标识 <server>/<name> 及可选参数',
  },
  {
    name: 'skills',
    interactionLevel: 'none',
    usage: '/skills [query] | /skills inspect [--json]',
    description: '搜索技能、来源、诊断和活动状态；inspect 输出发现环境与生命周期事件',
    group: 'diagnostic',
    rawTail: true,
    mutates: () => false,
    validate: skills,
  },
  {
    name: 'memory',
    interactionLevel: 'none',
    usage: '/memory [show [<path>] | clear --yes]',
    description: '查看当前项目持久记忆（200 行 / 25 KB 注入预算）与主题笔记；clear 需显式确认',
    group: 'context',
    mutates: (args) => args[0] === 'clear',
    validate: (args) => {
      if (args.length === 0) return undefined;
      if (args[0] === 'show') return args.length <= 2 ? undefined : '用法: /memory show [<path>]';
      if (args[0] === 'clear') return args.length <= 2 ? undefined : '用法: /memory clear --yes';
      return '用法: /memory [show [<path>] | clear --yes]';
    },
  },
  {
    name: 'stats',
    interactionLevel: 'none',
    usage: '/stats [--days <1-90>] [--json] [--rebuild]',
    description: '查看近 7/30 天 Token、费用、缓存命中、会话/子代理与工具成功率的全局洞察',
    group: 'diagnostic',
    mutates: (args) => args.includes('--rebuild'),
    validate: (args) => {
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--json' || arg === '--rebuild') continue;
        if (arg === '--days') {
          const value = args[++index];
          if (!value || !/^[1-9]\d*$/.test(value) || Number(value) > 90)
            return '--days 必须是 1–90 的整数';
          continue;
        }
        return '用法: /stats [--days <1-90>] [--json] [--rebuild]';
      }
      return undefined;
    },
  },
  {
    name: 'lsp',
    interactionLevel: 'none',
    usage: '/lsp [status | approve <language> | revoke <language>]',
    description: '查看 10 语言 LSP 注册表、安装/批准/熔断状态；approve/revoke 维护启动摘要',
    group: 'diagnostic',
    mutates: (args) => args[0] === 'approve' || args[0] === 'revoke',
    validate: (args) => {
      if (args.length === 0) return undefined;
      if (args[0] === 'status') return args.length === 1 ? undefined : '用法: /lsp status';
      if (args[0] === 'approve' || args[0] === 'revoke')
        return args.length === 2 && args[1].trim() ? undefined : `用法: /lsp ${args[0]} <language>`;
      return '用法: /lsp [status | approve <language> | revoke <language>]';
    },
  },
  {
    name: 'skill',
    interactionLevel: 'none',
    usage:
      '/skill <name> [task...] | /skill import [...] | /skill install <source> [--skill <name>] [--project] [--force] | /skill update [name|--all] [--project] | /skill uninstall <name> [--project]',
    description: '显式加载技能；import 跨工具拷贝；install/update/uninstall 管理远程 GitHub 技能',
    group: 'session',
    rawTail: true,
    mutates: (args) => {
      const raw = args[0] ?? '';
      if (raw === 'import' || raw.startsWith('import ')) {
        const parsed = parseSkillImportArgs(raw.slice('import'.length).trim());
        return Boolean(parsed.value && (parsed.value.all || parsed.value.name));
      }
      return true;
    },
    validate: (args) => {
      const raw = args[0] ?? '';
      if (raw === 'import' || raw.startsWith('import ')) {
        const parsed = parseSkillImportArgs(raw.slice('import'.length).trim());
        return parsed.value ? undefined : parsed.error;
      }
      if (/^(install|update|uninstall)(\s|$)/.test(raw)) return undefined;
      return args.length === 1 && parseSkillTask(raw) ? undefined : '请输入合法技能名';
    },
  },
  {
    name: 'new',
    interactionLevel: 'none',
    aliases: ['clear'],
    usage: '/new',
    description: '保留旧历史并新建会话',
    group: 'session',
    mutates: () => true,
    validate: none,
  },
  {
    name: 'resume',
    interactionLevel: 'select',
    usage: '/resume [id]',
    description: '选择历史或按唯一 ID 前缀续答',
    group: 'session',
    mutates: () => true,
    validate: one,
  },
  {
    name: 'history',
    interactionLevel: 'none',
    usage:
      '/history [page] | /history --all [page] | /history --search <query> | /history --tree | /history --agents | /history import [--source claude|codex] [--id <externalId>]',
    description: '查看、全文检索历史或导入外部 CLI 历史；支持跨项目、因果树与子代理任务',
    group: 'session',
    mutates: (args) =>
      args[0] === 'import' && args.some((token) => token === '--id' || token.startsWith('--id=')),
    validate: history,
  },
  {
    name: 'quote',
    interactionLevel: 'select',
    usage:
      '/quote [<sessionId>[#<recordId>]] | /quote --search <query> | /quote --list [--remove <序号>]',
    description: '引用同项目其它会话的历史，挂载后随下一条输入注入',
    group: 'session',
    mutates: (args) => args[0] !== '--list' || args[1] === '--remove',
    validate: quote,
  },
  {
    name: 'branch',
    interactionLevel: 'none',
    usage:
      '/branch [recordId [name]] [--summary|--with-summary] [--restore-files [--force]] | /branch switch <branchId> [--restore-files [--force]]',
    description: '查看、创建（可选附带背景摘要）或切换历史因果持久分支，支持联动还原检查点文件',
    group: 'session',
    mutates: (args) => args.length > 0,
    validate: validateBranchCommandArgs,
  },
  {
    name: 'checkpoints',
    interactionLevel: 'none',
    usage: '/checkpoints [list | diff [ordinal] | restore <ordinal> [--force]]',
    description: '查看当前会话的轮次级检查点、文件 Diff，或将归因文件还原到指定轮次',
    group: 'session',
    mutates: (args) => args[0]?.toLowerCase() === 'restore',
    validate: validateCheckpointsCommandArgs,
  },
  {
    name: 'worktrees',
    interactionLevel: 'none',
    rawTail: true,
    usage:
      '/worktrees [list | create [name] [--branch <branch>] [--base <ref>] | status <id> | diff <id> | merge <id> [--commit <msg>] | remove <id> [--force] | prune]',
    description: '管理当前项目的受管 Git Worktree（并行隔离、状态对比、冲突隔离合并与清理）',
    group: 'session',
    mutates: isWorktreesCommandMutating,
    validate: validateWorktreesCommandArgs,
  },
  {
    name: 'fork',
    interactionLevel: 'none',
    usage: '/fork [title]',
    description: '从当前活动路径导出全新独立会话',
    group: 'session',
    rawTail: true,
    mutates: () => true,
    validate: one,
  },
  {
    name: 'archive',
    interactionLevel: 'none',
    usage: '/archive <id> | /archive list [page] | /archive restore <id>',
    description: '查看已归档会话或逻辑归档/恢复指定会话',
    group: 'session',
    mutates: (args) => args[0] !== 'list',
    validate: archive,
  },
  {
    name: 'agents',
    interactionLevel: 'none',
    usage:
      '/agents [show <id> | cancel <id> | collect <id> | list | inspect <name> | import [harness/name]]',
    description: '查看后台子代理任务树、声明式自定义代理目录，或跨生态导入代理',
    group: 'diagnostic',
    mutates: (args) => {
      if (args[0] === 'cancel' || args[0] === 'collect') return true;
      if (args[0] === 'import') {
        return args.slice(1).some((token) => !token.startsWith('--'));
      }
      return false;
    },
    validate: agents,
  },
  {
    name: 'delegate',
    interactionLevel: 'none',
    usage:
      '/delegate <任务描述> [--role <角色> | --agent <代理名>] [--model <模型 id>] [--name <名称>] [--worktree [--branch <分支名>]]',
    description: '以当前会话策略派发可续聊的保留型委派会话（可选绑定独立 Git Worktree）',
    group: 'session',
    rawTail: true,
    mutates: () => true,
    validate: delegate,
  },
  {
    name: 'delegations',
    interactionLevel: 'none',
    usage: '/delegations [list | prune | show <id> | open <id> | cancel <id> | delete <id>]',
    description: '查看、清理、接续、取消或删除保留型委派会话',
    group: 'diagnostic',
    mutates: (args) => ['open', 'cancel', 'delete', 'prune'].includes(args[0] ?? ''),
    validate: delegations,
  },
  {
    name: 'evidence',
    interactionLevel: 'none',
    usage: '/evidence',
    description: '查看当前会话的变更行数、引用来源、MCP 调用与委派任务',
    group: 'diagnostic',
    mutates: () => false,
    validate: none,
  },
  {
    name: 'todos',
    interactionLevel: 'none',
    usage: '/todos',
    description: '查看当前会话的任务清单与完成进度',
    group: 'session',
    mutates: () => false,
    validate: none,
  },
  {
    name: 'watches',
    interactionLevel: 'none',
    usage: '/watches [cancel <watchId>]',
    description: '查看当前会话的外部条件监视，或取消其中一条',
    group: 'diagnostic',
    mutates: (args) => args[0] === 'cancel',
    validate: watches,
  },
  {
    name: 'rename',
    interactionLevel: 'none',
    usage: '/rename <title>',
    description: '修改当前会话标题',
    group: 'session',
    rawTail: true,
    mutates: () => true,
    validate: (args) => (args.length === 1 && args[0].trim() ? undefined : '请输入非空标题'),
  },
  {
    name: 'context',
    interactionLevel: 'none',
    usage: '/context',
    description: '查看最终请求预算和压缩状态快照',
    group: 'context',
    mutates: () => false,
    validate: none,
  },
  {
    name: 'compact',
    interactionLevel: 'none',
    usage: '/compact',
    description: '手动摘要旧完整交互，保留当前任务',
    group: 'context',
    mutates: () => true,
    validate: none,
  },
  {
    name: 'model',
    interactionLevel: 'secret',
    usage:
      '/model [id] | /model <planning|execution|fast|summary> <id> | /model route <default|planning|execution|fast> | /model key [id]',
    description: '选择当前模型或更新密钥；兼容 setup/set-default',
    group: 'model',
    // 与协调器同口径的双边判定：stdout 非终端时无参 /model 只是只读列表，
    // 忙碌期不应按「变更命令」拒绝（ctx.select 届时返回 null，什么都改不了）。
    mutates: (args) => args.length > 0 || isInteractiveTerminal(),
    validate: model,
  },
  {
    name: 'settings',
    interactionLevel: 'secret',
    aliases: ['config'],
    usage: '/settings [setup | default <id>]',
    description: '查看配置或设置下次默认启动模型',
    group: 'model',
    mutates: (args) => args.length > 0,
    validate: settings,
  },
  PLAN_COMMAND_DEFINITION,
  SWARM_COMMAND_DEFINITION,
  {
    name: 'permissions',
    interactionLevel: 'none',
    aliases: ['mode'],
    rawTail: true,
    usage:
      '/permissions [approval|plan|auto|full-access | list | allow <tool> <pattern> [--project|--global|--session] [--max-class <class>] | deny <tool> <pattern> [--project|--global|--session] | remove <id> | approve-project [sha256前缀]]',
    description: '查看或切换权限模式，以及管理全局/项目/会话三级权限规则与项目摘要确认',
    group: 'permissions',
    mutates: isPermissionsCommandMutating,
    validate: validatePermissionsCommandArgs,
  },
  {
    name: 'hooks',
    interactionLevel: 'none',
    usage: '/hooks [list | approve-project [sha256前缀] | enable <id> | disable <id>]',
    description: '查看、启停或批准全局与项目 .kapibala/hooks.json 声明式生命周期钩子',
    group: 'permissions',
    mutates: isHooksCommandMutating,
    validate: validateHooksCommandArgs,
  },
  {
    name: 'status',
    interactionLevel: 'none',
    usage: '/status',
    description: '查看当前会话、模型、权限及消耗概况',
    group: 'diagnostic',
    mutates: () => false,
    validate: none,
  },
  {
    name: 'logs',
    interactionLevel: 'none',
    usage:
      '/logs [count] [--level trace|debug|info|warn|error] [--domain <prefix>] [--session <id>] [--audit]',
    description: '按级别、领域、会话或审计通道筛选查看最近 1–200 条运行和审计日志',
    group: 'diagnostic',
    mutates: () => false,
    validate: validateLogsCommandArgs,
  },
  {
    name: 'instructions',
    interactionLevel: 'none',
    usage: '/instructions',
    description: '查看当前项目指令来源',
    group: 'diagnostic',
    mutates: () => false,
    validate: none,
  },
  {
    name: 'help',
    interactionLevel: 'none',
    usage: '/help [command]',
    description: '查看实际注册命令的用法与别名',
    group: 'diagnostic',
    mutates: () => false,
    validate: one,
  },
  {
    name: 'external',
    interactionLevel: 'none',
    rawTail: true,
    usage:
      '/external [list | harnesses | harness <test|add|enable|disable|remove|reset> ... | start [--worktree [--branch <name>]] [--model <id>] <harnessId> <任务> | config <sessionId> [model|mode|thought <值>] | show|prompt|approve|cancel|close|delete ...]',
    description: '管理外部代理（ACP / Claude / Codex / Pi）并运行独立外部任务会话',
    group: 'session',
    mutates: (args) => {
      const [first = '', second = ''] = (args[0] ?? '').trim().toLowerCase().split(/\s+/);
      if ((first === 'harness' && second === 'test') || first === 'config') return false;
      return !['', 'list', 'harnesses', 'show', 'approve', 'cancel'].includes(first);
    },
    validate: validateExternalCommandArgs,
  },
  CRON_COMMAND_DEFINITION,
  BOTS_COMMAND_DEFINITION,
  REVIEW_COMMAND_DEFINITION,
  ...V0115_COMMAND_DEFINITIONS,
  {
    name: 'exit',
    interactionLevel: 'none',
    aliases: ['quit'],
    usage: '/exit',
    description: '取消并等待资源清理后退出；兼容裸 exit/quit',
    group: 'diagnostic',
    mutates: () => false,
    validate: none,
  },
];
