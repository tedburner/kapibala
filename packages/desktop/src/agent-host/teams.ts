import { resolveSessionProject } from '@kiturone/kapibala';
import type { TeamRuntime } from '@kiturone/kapibala-host/internal';
import type { z } from 'zod';
import { type teamParams, teamResult } from '../shared/teams-contracts.js';

type View = z.infer<typeof teamResult>;

/**
 * 桌面本地固定团队与多 Bot 群聊受控工作台服务：
 * 仅处理主进程已验证信任的当前工作区，按 `projectKey` 严格隔离房间与共享知识提议。
 */
export async function desktopTeams(
  runtime: TeamRuntime,
  workspaceRoot: string,
  action: z.infer<typeof teamParams>['action'],
): Promise<View> {
  const projectKey = resolveSessionProject(workspaceRoot, 'exact').projectKey;
  let selectedTeamId = 'teamId' in action ? action.teamId : undefined;
  let selectedThreadId = 'threadId' in action ? action.threadId : undefined;
  let notice: string | undefined;

  const ensureTeamAllowed = (teamId: string) => {
    const profile = runtime.profiles.get(teamId);
    if (!profile.allowedProjectKeys.includes(projectKey)) throw Error('TEAM_PROJECT_DENIED');
    return profile;
  };
  const ensureThreadAllowed = (teamId: string, threadId: string) => {
    const thread = runtime.chat.getThread(teamId, threadId);
    if (thread.projectKey !== undefined && thread.projectKey !== projectKey) {
      throw Error('TEAM_PROJECT_DENIED');
    }
    return thread;
  };

  if (selectedTeamId) ensureTeamAllowed(selectedTeamId);
  if (selectedTeamId && selectedThreadId) ensureThreadAllowed(selectedTeamId, selectedThreadId);

  switch (action.type) {
    case 'read':
      break;
    case 'create': {
      const members: Parameters<TeamRuntime['profiles']['create']>[1]['members'] =
        action.members.map((m) =>
          m.kind === 'bot'
            ? {
                memberKey: m.memberKey,
                handle: m.handle,
                roleTitle: m.roleTitle,
                kind: 'bot',
                botId: m.botId ?? m.memberKey,
              }
            : {
                memberKey: m.memberKey,
                handle: m.handle,
                roleTitle: m.roleTitle,
                kind: 'agent',
                agentId: m.agentId ?? m.memberKey,
              },
        );
      const created = runtime.profiles.create(action.operationId, {
        slug: action.slug,
        name: action.name,
        leadMemberKey: action.leadMemberKey,
        members,
        allowedProjectKeys: [projectKey],
        defaultFormation: action.defaultFormation,
        defaultChatDispatchMode: action.defaultChatDispatchMode,
      });
      selectedTeamId = created.teamId;
      notice = `已创建团队 ${created.name}`;
      break;
    }
    case 'status':
      runtime.profiles.setStatus(action.operationId, action.teamId, action.status, action.revision);
      break;
    case 'createThread': {
      const created = runtime.chat.createThread(action.operationId, {
        teamId: action.teamId,
        title: action.title,
        projectKey,
        dispatchMode: action.dispatchMode,
      });
      selectedThreadId = created.threadId;
      break;
    }
    case 'setThreadMode':
      runtime.chat.updateThread(action.operationId, action.teamId, action.threadId, {
        dispatchMode: action.dispatchMode,
      });
      break;
    case 'post':
      await runtime.chat.postHumanMessage(action.operationId, {
        teamId: action.teamId,
        threadId: action.threadId,
        body: action.body,
      });
      break;
    case 'stop':
      runtime.chat.stopThread(action.operationId, action.teamId, action.threadId);
      break;
    case 'retry':
      runtime.chat.retryTurn(action.operationId, action.teamId, action.threadId, action.turnId);
      break;
    case 'proposal': {
      const visible = new Set([projectKey]);
      const proposals = runtime.memory.listProposals(action.teamId, visible);
      if (!proposals.some((p) => p.proposalId === action.proposalId)) {
        throw Error('TEAM_PROPOSAL_NOT_FOUND');
      }
      if (action.decision === 'revert') {
        runtime.memory.revert(action.operationId, action.teamId, action.proposalId);
      } else {
        runtime.memory.resolve(action.operationId, {
          teamId: action.teamId,
          proposalId: action.proposalId,
          action: action.decision,
        });
      }
      break;
    }
  }

  const all = runtime.profiles.list().filter((t) => t.allowedProjectKeys.includes(projectKey));
  const teams = all.map((t) => ({
    teamId: t.teamId,
    slug: t.slug,
    name: t.name,
    status: t.status,
    revision: t.revision,
    memberCount: t.members.length,
    defaultFormation: t.defaultFormation,
    defaultChatDispatchMode: t.defaultChatDispatchMode,
  }));

  const current =
    (selectedTeamId ? all.find((t) => t.teamId === selectedTeamId) : undefined) ?? all[0];
  let detail: View['detail'];
  if (current) {
    const threads = runtime.chat
      .listThreads(current.teamId)
      .filter((th) => th.projectKey === projectKey || th.projectKey === undefined);
    const activeThread =
      (selectedThreadId ? threads.find((th) => th.threadId === selectedThreadId) : undefined) ??
      threads[0];
    const feed = activeThread
      ? runtime.chat.listMessages(current.teamId, activeThread.threadId, {
          limit: 100,
          latest: true,
        })
      : undefined;
    const proposals = runtime.memory.listProposals(current.teamId, new Set([projectKey]));
    detail = {
      teamId: current.teamId,
      slug: current.slug,
      name: current.name,
      status: current.status,
      revision: current.revision,
      memberCount: current.members.length,
      defaultFormation: current.defaultFormation,
      defaultChatDispatchMode: current.defaultChatDispatchMode,
      leadMemberKey: current.leadMemberKey,
      members: current.members.map((m) => ({
        memberKey: m.memberKey,
        handle: m.handle,
        roleTitle: m.roleTitle,
        kind: m.kind,
      })),
      threads: threads.map((th) => ({
        threadId: th.threadId,
        title: th.title,
        dispatchMode: th.dispatchMode,
        lastSeq: th.lastSeq,
        stoppedThroughSequence: th.stoppedThroughSequence,
        archived: th.archived,
      })),
      selectedThreadId: activeThread?.threadId,
      messages: (feed?.messages ?? []).map((m) => ({
        messageId: m.messageId,
        seq: m.seq,
        kind: m.kind,
        senderKey: m.senderKey,
        senderName: m.senderName,
        body: m.body,
        createdAt: m.createdAt,
      })),
      turns: (feed?.turns ?? []).map((t) => ({
        turnId: t.turnId,
        memberKey: t.memberKey,
        status: t.status,
        reasonCode: t.reasonCode,
        triggerKind: t.triggerKind,
      })),
      proposals: proposals.map((p) => ({
        proposalId: p.proposalId,
        proposedMarkdown: p.proposedMarkdown,
        rationale: p.rationale,
        status: p.status,
      })),
    };
  }

  return teamResult.parse({ teams, ...(detail ? { detail } : {}), ...(notice ? { notice } : {}) });
}
