import { advisorCommand } from './advisor.js';
import { agentsCommand } from './agents.js';
import { archiveCommand } from './archive.js';
import { balanceCommand } from './balance.js';
import { botsCommand } from './bots.js';
import { branchCommand } from './branch.js';
import { btwCommand } from './btw.js';
import type { CommandDefinition } from './catalog.js';
import { COMMAND_CATALOG } from './catalog.js';
import { checkpointsCommand } from './checkpoints.js';
import { compactCommand, contextCommand } from './context.js';
import { cronCommand } from './cron.js';
import { delegateCommand } from './delegate.js';
import { delegationsCommand } from './delegations.js';
import { CommandDispatcher, type CommandHandler } from './dispatcher.js';
import { evidenceCommand } from './evidence.js';
import { externalCommand } from './external.js';
import { forkCommand } from './fork.js';
import { handoffCommand } from './handoff.js';
import { helpCommand } from './help.js';
import { historyCommand, newCommand, renameCommand, resumeCommand } from './history.js';
import { hooksCommand } from './hooks.js';
import { instructionsCommand } from './instructions.js';
import { logsCommand } from './logs.js';
import { lspCommand } from './lsp.js';
import { mcpCommand } from './mcp.js';
import { memoryCommand, statsCommand } from './memory.js';
import { modelCommand } from './model.js';
import { permissionsCommand } from './permissions.js';
import { planCommand } from './plan.js';
import { pluginsCommand } from './plugins.js';
import { promptCommand, promptsCommand } from './prompts.js';
import { quoteCommand } from './quote.js';
import { reviewCommand } from './review.js';
import { settingsCommand } from './settings.js';
import { skillCommand, skillsCommand } from './skills.js';
import { statusCommand } from './status.js';
import { swarmCommand } from './swarm.js';
import { teamsCommand } from './teams.js';
import { todosCommand } from './todos.js';
import { watchesCommand } from './watches.js';
import { worktreesCommand } from './worktrees.js';

/**
 * 按 COMMAND_CATALOG 装配默认斜杠命令分发器：CLI REPL 与桌面会话命令面共用同一装配源。
 *
 * 保证与边界：
 * - 命令处理器全部无状态、经 dispatch 时传入的 CommandContext 取得会话与能力；
 *   本装配不绑定任何具体会话、输入协调器或终端资源；
 * - `/exit` 是宿主语义（退出当前交互循环），桌面侧由适配器把 onExit 映射为空操作，
 *   因此此处按同一静态处理器注册；
 * - 调用方不得再向返回的 dispatcher 注册同名命令（重复注册会抛错）。
 */
export function createDefaultCommandDispatcher(): CommandDispatcher {
  const dispatcher = new CommandDispatcher();
  const handlers: Record<string, CommandHandler> = {
    new: newCommand,
    resume: resumeCommand,
    history: historyCommand,
    rename: renameCommand,
    context: contextCommand,
    compact: compactCommand,
    model: modelCommand,
    settings: settingsCommand,
    plan: planCommand,
    swarm: swarmCommand,
    permissions: permissionsCommand,
    hooks: hooksCommand,
    status: statusCommand,
    logs: logsCommand,
    instructions: instructionsCommand,
    skills: skillsCommand,
    skill: skillCommand,
    memory: memoryCommand,
    stats: statsCommand,
    lsp: lspCommand,
    plugins: pluginsCommand,
    mcp: mcpCommand,
    prompts: promptsCommand,
    prompt: promptCommand,
    quote: quoteCommand,
    help: helpCommand,
    branch: branchCommand,
    checkpoints: checkpointsCommand,
    worktrees: worktreesCommand,
    fork: forkCommand,
    archive: archiveCommand,
    agents: agentsCommand,
    delegate: delegateCommand,
    delegations: delegationsCommand,
    evidence: evidenceCommand,
    todos: todosCommand,
    watches: watchesCommand,
    cron: cronCommand,
    bots: botsCommand,
    teams: teamsCommand,
    review: reviewCommand,
    external: externalCommand,
    btw: btwCommand,
    advisor: advisorCommand,
    handoff: handoffCommand,
    balance: balanceCommand,
    exit: async (_args, context) => {
      await context.onExit();
    },
  };
  for (const definition of COMMAND_CATALOG)
    dispatcher.registerDefinition(definition, handlers[definition.name]);
  return dispatcher;
}

/** 命令目录只读视图；宿主据此做补全与交互分级判断，不得直接改动定义。 */
export function defaultCommandDefinitions(): readonly CommandDefinition[] {
  return COMMAND_CATALOG;
}
