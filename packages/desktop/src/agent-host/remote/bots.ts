import { resolveSessionProject } from '@kiturone/kapibala';
import { type BotRuntime, redactCommonSecrets } from '@kiturone/kapibala-host/internal';
import {
  RemoteBotSummary,
  RemoteBotsGetSummaryResult,
  RemoteBotsListResult,
} from '@kiturone/kapibala-protocol/remote';
import type { RemoteServiceHost } from './subscription.js';

function authorizedProjectKeys(host: RemoteServiceHost, deviceKey: string): Set<string> {
  const keys = new Set<string>();
  for (const ws of host.grants.listWorkspaces(deviceKey, host.workspaces).workspaces) {
    try {
      const { root } = host.workspaces.get(ws.id, true);
      keys.add(resolveSessionProject(root).projectKey);
    } catch {
      /* 失信或已移除的工作区直接跳过，不纳入可见集合。 */
    }
  }
  return keys;
}

function sanitizeTitle(raw: string): string {
  return redactCommonSecrets(raw).replace(/\s+/gu, ' ').trim().slice(0, 160);
}

function projectBot(
  runtime: BotRuntime,
  botId: string,
  allowedKeys: ReadonlySet<string>,
): RemoteBotSummary | undefined {
  const profile = runtime.profiles.get(botId);
  const visibleProjects = new Set(profile.allowedProjectKeys.filter((k) => allowedKeys.has(k)));
  if (visibleProjects.size === 0) return undefined;

  const triggers = runtime.router.list(botId);
  const activeRuns = triggers.filter(
    (t) =>
      (t.status === 'queued' || t.status === 'running') &&
      (t.sourceKind === 'manual' ||
        t.sourceKind === 'cron' ||
        t.sourceKind === 'board' ||
        t.sourceKind === 'channel'),
  ).length;

  const inbox = runtime.inbox
    .list(botId)
    .filter((item) => item.status === 'pending' && visibleProjects.has(item.projectKey));

  const proposals = runtime.memory
    .list(botId)
    .filter(
      (p) =>
        p.status === 'pending' &&
        p.scope !== 'bot_global' &&
        visibleProjects.has(p.scope.projectKey),
    );

  const recentTitles = inbox
    .slice(-10)
    .reverse()
    .map((item) => sanitizeTitle(item.title))
    .filter(Boolean);

  return RemoteBotSummary.parse({
    botId: profile.botId,
    name: sanitizeTitle(profile.name) || profile.slug,
    status: profile.status,
    activeRuns,
    pendingInboxCount: inbox.length,
    pendingProposalCount: proposals.length,
    recentTitles,
  });
}

/** 列出当前设备在已授权项目内可见的 Bot 摘要；无可见项目的 Bot 静默省略，防推断未授权项目。 */
export function listRemoteBots(host: RemoteServiceHost, deviceKey: string): RemoteBotsListResult {
  const runtime = host.bots?.();
  if (!runtime) return RemoteBotsListResult.parse({ bots: [] });
  const allowedKeys = authorizedProjectKeys(host, deviceKey);
  if (allowedKeys.size === 0) return RemoteBotsListResult.parse({ bots: [] });
  const bots: RemoteBotSummary[] = [];
  for (const item of runtime.profiles.list()) {
    const projected = projectBot(runtime, item.botId, allowedKeys);
    if (projected) bots.push(projected);
    if (bots.length >= 128) break;
  }
  return RemoteBotsListResult.parse({ bots });
}

/** 读取单个 Bot 的远端只读摘要；Bot 不存在或无交集授权项目一律抛 FORBIDDEN。 */
export function getRemoteBotSummary(
  host: RemoteServiceHost,
  deviceKey: string,
  botId: string,
): RemoteBotsGetSummaryResult {
  const runtime = host.bots?.();
  if (!runtime) throw new Error('FORBIDDEN');
  const allowedKeys = authorizedProjectKeys(host, deviceKey);
  if (allowedKeys.size === 0) throw new Error('FORBIDDEN');
  let projected: RemoteBotSummary | undefined;
  try {
    projected = projectBot(runtime, botId, allowedKeys);
  } catch {
    throw new Error('FORBIDDEN');
  }
  if (!projected) throw new Error('FORBIDDEN');
  return RemoteBotsGetSummaryResult.parse({ bot: projected });
}
