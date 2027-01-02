import { resolveSessionProject } from '@kiturone/kapibala';
import { type TeamRuntime, redactCommonSecrets } from '@kiturone/kapibala-host/internal';
import {
  RemoteTeamSummary,
  RemoteTeamsGetSummaryResult,
  RemoteTeamsListResult,
} from '@kiturone/kapibala-protocol/remote';
import type { RemoteServiceHost } from './subscription.js';

function authorizedProjectKeys(host: RemoteServiceHost, deviceKey: string): Set<string> {
  const keys = new Set<string>();
  for (const ws of host.grants.listWorkspaces(deviceKey, host.workspaces).workspaces) {
    try {
      const { root } = host.workspaces.get(ws.id, true);
      keys.add(resolveSessionProject(root, 'exact').projectKey);
    } catch {
      /* 失信或已移除的工作区直接跳过，不纳入可见集合。 */
    }
  }
  return keys;
}

/**
 * 投影单个 Team 的远端只读摘要：
 * 严格先按当前设备已授权项目过滤房间与待审知识计数再聚合，绝不泄露未授权项目活动或群聊正文。
 */
function projectTeam(
  runtime: TeamRuntime,
  teamId: string,
  allowedKeys: ReadonlySet<string>,
): RemoteTeamSummary | undefined {
  const profile = runtime.profiles.get(teamId);
  const visibleProjects = new Set(profile.allowedProjectKeys.filter((k) => allowedKeys.has(k)));
  if (visibleProjects.size === 0) return undefined;

  const threads = runtime.chat
    .listThreads(teamId)
    .filter((t) => !t.archived && t.projectKey !== undefined && visibleProjects.has(t.projectKey));

  const proposals = runtime.memory
    .listProposals(teamId, visibleProjects)
    .filter(
      (p) =>
        p.status === 'pending' &&
        p.scope !== 'team_global' &&
        visibleProjects.has(p.scope.projectKey),
    );

  return RemoteTeamSummary.parse({
    teamId: profile.teamId,
    name:
      redactCommonSecrets(profile.name).replace(/\s+/gu, ' ').trim().slice(0, 128) || profile.slug,
    status: profile.status,
    memberCount: profile.members.length,
    visibleThreadCount: threads.length,
    pendingProposalCount: proposals.length,
    defaultFormation: profile.defaultFormation,
    defaultChatDispatchMode: profile.defaultChatDispatchMode,
  });
}

/** 列出当前设备在已授权项目内可见的 Team 只读摘要；无可见项目的 Team 静默省略。 */
export function listRemoteTeams(host: RemoteServiceHost, deviceKey: string): RemoteTeamsListResult {
  const runtime = host.teams?.();
  if (!runtime) return RemoteTeamsListResult.parse({ teams: [] });
  const allowedKeys = authorizedProjectKeys(host, deviceKey);
  if (allowedKeys.size === 0) return RemoteTeamsListResult.parse({ teams: [] });
  const teams: RemoteTeamSummary[] = [];
  for (const profile of runtime.profiles.list()) {
    const summary = projectTeam(runtime, profile.teamId, allowedKeys);
    if (summary) teams.push(summary);
    if (teams.length >= 128) break;
  }
  return RemoteTeamsListResult.parse({ teams });
}

/** 读取单个 Team 的远端只读摘要；Team 不存在或无交集授权项目一律抛 FORBIDDEN。 */
export function getRemoteTeamSummary(
  host: RemoteServiceHost,
  deviceKey: string,
  teamId: string,
): RemoteTeamsGetSummaryResult {
  const runtime = host.teams?.();
  if (!runtime) throw new Error('FORBIDDEN');
  const allowedKeys = authorizedProjectKeys(host, deviceKey);
  if (allowedKeys.size === 0) throw new Error('FORBIDDEN');
  let summary: RemoteTeamSummary | undefined;
  try {
    summary = projectTeam(runtime, teamId, allowedKeys);
  } catch {
    throw new Error('FORBIDDEN');
  }
  if (!summary) throw new Error('FORBIDDEN');
  return RemoteTeamsGetSummaryResult.parse({ team: summary });
}

/** 校验指定远端设备是否同时具备该 Team 可见性与特定变更来源项目授权（防跨项目活动侧信道）。 */
export function isRemoteTeamChangeVisible(
  host: RemoteServiceHost,
  deviceKey: string,
  teamId: string,
  projectKey?: string,
): boolean {
  try {
    if (projectKey !== undefined) {
      const allowed = authorizedProjectKeys(host, deviceKey);
      if (!allowed.has(projectKey)) return false;
    }
    getRemoteTeamSummary(host, deviceKey, teamId);
    return true;
  } catch {
    return false;
  }
}
