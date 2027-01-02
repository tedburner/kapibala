import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { type EventLogger, resolveSessionProject } from '@kiturone/kapibala';
import { BotRuntime, TeamRuntime, loadSettings } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';

/** 为 CLI 构造惰性 BotRuntime 与 TeamRuntime 访问器，按受信任项目与本机 Bot 活跃状态校验授权。 */
export function createCliTeamAccessors(
  homeDirectory: string,
  leaseCoordinator: ConstructorParameters<typeof BotRuntime>[0]['leaseCoordinator'],
  logger?: EventLogger,
): { bots: () => BotRuntime; teams: () => TeamRuntime } {
  let bots: BotRuntime | undefined;
  let teams: TeamRuntime | undefined;
  const getBots = () => {
    if (!bots) bots = new BotRuntime({ homeDirectory, leaseCoordinator, logger });
    return bots;
  };
  return {
    bots: getBots,
    teams: () => {
      if (!teams) {
        teams = new TeamRuntime({
          homeDirectory,
          isProjectTrusted: (pk) => {
            const trusted =
              loadSettings({ cwd: process.cwd(), homeDir: os.homedir(), includeProject: false })
                .settings.trustedProjects ?? [];
            return trusted.some((root) => {
              try {
                return resolveSessionProject(root, 'exact').projectKey === pk;
              } catch {
                return false;
              }
            });
          },
          isBotActive: (botId) => {
            try {
              return getBots().profiles.get(botId).status === 'active';
            } catch {
              return false;
            }
          },
          isBotAllowedInProject: (botId, pk) => {
            try {
              const bot = getBots().profiles.get(botId);
              return bot.status === 'active' && bot.allowedProjectKeys.includes(pk);
            } catch {
              return false;
            }
          },
          getBotRevision: (botId) => {
            try {
              return getBots().profiles.get(botId).profileRevision;
            } catch {
              return undefined;
            }
          },
          useDefaultExecutors: true,
          logger,
        });
      }
      return teams;
    },
  };
}
import type { CommandDefinition } from './catalog.js';
import type { CommandHandler } from './dispatcher.js';

const USAGE =
  '/teams list | create <JSON> | show <teamId> | edit <teamId> <JSON> | pause|resume|archive <teamId> <修订> | threads <teamId> | thread-create <teamId> <JSON> | messages <teamId> <threadId> [afterSeq] | send <teamId> <threadId> <文本> | stop <teamId> <threadId> [rootSeq] | retry <teamId> <threadId> <turnId> | mode <teamId> <threadId> <lead_only|triage> | snapshot <teamId> <threadId> <JSON> | plan-from-snapshot <teamId> <threadId> <JSON> | card-from-snapshot <teamId> <threadId> <JSON> | rebind <teamId> <projectKey> <cardId> | proposals <teamId> | apply|reject|revert <teamId> <proposalId>';

/** 本机固定团队与多 Bot 群聊命令；保留 JSON 与消息正文中的空白。 */
export const TEAMS_COMMAND_DEFINITION: CommandDefinition = {
  name: 'teams',
  interactionLevel: 'none',
  group: 'session',
  rawTail: true,
  usage: USAGE,
  description: '管理固定团队、多 Bot 持久群聊（A+B 双模式）、共享知识与协作阵型',
  mutates: (args) =>
    !['', 'help', 'list', 'show', 'threads', 'messages', 'proposals'].includes(
      (args[0] ?? '').trim().split(/\s+/)[0] ?? '',
    ),
  validate: () => undefined,
};

function parseJson<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw Error('TEAM_JSON_INVALID');
  }
}

/** 固定团队 CLI 命令处理器：非 TTY 明确输出 JSON 不挂起。 */
export const teamsCommand: CommandHandler = async (args, ctx) => {
  const out = resolveCommandOutput(ctx);
  const print = (v: unknown) => out.log(JSON.stringify(v));
  let rest = (args[0] ?? '').trim();
  const next = () => {
    const token = rest.match(/^\S+/)?.[0] ?? '';
    rest = rest.slice(token.length).trimStart();
    return token;
  };
  const action = next() || 'list';
  if (action === 'help') {
    out.log(TEAMS_COMMAND_DEFINITION.usage);
    return;
  }

  const runtime = ctx.teams?.();
  if (!runtime) throw Error('TEAM_LOCAL_ONLY');
  const op = randomUUID();

  if (action === 'list') {
    print(
      runtime.profiles.list().map((t) => ({
        teamId: t.teamId,
        slug: t.slug,
        name: t.name,
        status: t.status,
        revision: t.revision,
        memberCount: t.members.length,
        defaultFormation: t.defaultFormation,
        defaultChatDispatchMode: t.defaultChatDispatchMode,
      })),
    );
    return;
  }
  if (action === 'create') {
    print(runtime.profiles.create(op, parseJson(rest)));
    return;
  }
  const teamId = next();
  if (!teamId) throw Error('TEAM_ID_REQUIRED');

  if (action === 'show') {
    print(runtime.profiles.get(teamId));
    return;
  }
  if (action === 'edit') {
    print(runtime.profiles.update(op, teamId, parseJson(rest)));
    return;
  }
  if (action === 'pause' || action === 'resume' || action === 'archive') {
    const rev = Number(next());
    const status = action === 'resume' ? 'active' : action === 'pause' ? 'paused' : 'archived';
    print(runtime.profiles.setStatus(op, teamId, status, rev));
    return;
  }
  if (action === 'threads') {
    print(runtime.chat.listThreads(teamId));
    return;
  }
  if (action === 'thread-create') {
    const body = parseJson<{
      title: string;
      projectKey?: string;
      dispatchMode?: 'lead_only' | 'triage';
    }>(rest);
    print(runtime.chat.createThread(op, { teamId, ...body }));
    return;
  }
  if (action === 'proposals') {
    print(runtime.memory.listProposals(teamId));
    return;
  }
  if (action === 'apply' || action === 'reject') {
    const proposalId = next();
    print(runtime.memory.resolve(op, { teamId, proposalId, action }));
    return;
  }
  if (action === 'revert') {
    const proposalId = next();
    print(runtime.memory.revert(op, teamId, proposalId));
    return;
  }

  if (action === 'rebind') {
    const projectKey = next();
    const cardId = next();
    if (!projectKey || !cardId) throw Error('TEAM_REBIND_ARGS_REQUIRED');
    const boardsStore = runtime.openBoardsStore(projectKey);
    print(runtime.boards.rebindTeamCard(boardsStore, cardId, projectKey, teamId));
    return;
  }

  const threadId = next();
  if (!threadId) throw Error('TEAM_THREAD_ID_REQUIRED');
  if (action === 'messages') {
    const afterSeq = Number(next() || '0');
    print(runtime.chat.listMessages(teamId, threadId, { afterSeq }));
    return;
  }
  if (action === 'send') {
    print(await runtime.chat.postHumanMessage(op, { teamId, threadId, body: rest }));
    return;
  }
  if (action === 'stop') {
    const seqTok = next();
    const target = seqTok ? Number(seqTok) : undefined;
    print(runtime.chat.stopThread(op, teamId, threadId, target));
    return;
  }
  if (action === 'retry') {
    const turnId = next();
    print(runtime.chat.retryTurn(op, teamId, threadId, turnId));
    return;
  }
  if (action === 'mode') {
    const mode = next() as 'lead_only' | 'triage';
    if (mode !== 'lead_only' && mode !== 'triage') throw Error('TEAM_DISPATCH_MODE_INVALID');
    print(runtime.chat.updateThread(op, teamId, threadId, { dispatchMode: mode }));
    return;
  }
  if (action === 'snapshot') {
    const payload = parseJson<{ messageIds: string[]; projectKey?: string }>(rest);
    print(runtime.chat.createContextSnapshot(op, { teamId, threadId, ...payload }));
    return;
  }
  if (action === 'plan-from-snapshot') {
    const payload = parseJson<{
      snapshotId: string;
      goal: string;
      formation?: 'parallel' | 'relay' | 'compete' | 'staged_review';
      verifierMemberKey?: string;
    }>(rest);
    print(runtime.buildSwarmPlanFromSnapshot({ teamId, threadId, ...payload }));
    return;
  }
  if (action === 'card-from-snapshot') {
    const payload = parseJson<{
      snapshotId: string;
      boardId: string;
      title: string;
      summary?: string;
    }>(rest);
    const snap = runtime.getSnapshot(teamId, payload.snapshotId);
    const boardsStore = runtime.openBoardsStore(snap.projectKey);
    print(runtime.createBoardCardFromSnapshot(boardsStore, { teamId, threadId, ...payload }));
    return;
  }
  throw Error(`TEAM_UNKNOWN_ACTION:${action}`);
};
