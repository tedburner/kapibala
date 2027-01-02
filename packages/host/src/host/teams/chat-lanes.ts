import { type TeamTransaction, assertTeamId, assertThreadId } from './store.js';
import type { TeamChatTurnRecord } from './types.js';

/** 持久化跨进程成员发言车道租约（lanes.json）。 */
export interface TeamLaneLease {
  readonly memberKey: string;
  readonly turnId: string;
  readonly ownerHostId: string;
  readonly ownerPid: number;
  readonly fencingToken: number;
  readonly expiresAt: number;
}

/** 持久化 Triage 路由认领状态（routing.json），用于防重放、授权复核与崩溃对账。 */
export interface TeamTriageRouteRecord {
  readonly rootRequestId: string;
  readonly routeGeneration: number;
  readonly ownerHostId?: string;
  readonly teamRevision?: number;
  readonly expiresAt?: number;
  readonly status: 'routing' | 'completed' | 'interrupted';
  readonly updatedAt: number;
}

const LANE_LEASE_MS = 30_000;
const TRIAGE_LEASE_MS = 15_000;

export function threadLanesKey(teamId: string, threadId: string): string {
  return `${assertTeamId(teamId)}/threads/${assertThreadId(threadId)}/lanes.json`;
}

export function threadRoutingKey(teamId: string, threadId: string): string {
  return `${assertTeamId(teamId)}/threads/${assertThreadId(threadId)}/routing.json`;
}

export function readLaneLeases(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
): Record<string, TeamLaneLease> {
  return JSON.parse(tx.read(threadLanesKey(teamId, threadId)) ?? '{}');
}

export function writeLaneLeases(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
  leases: Record<string, TeamLaneLease>,
): void {
  tx.write(threadLanesKey(teamId, threadId), JSON.stringify(leases));
}

/**
 * 清理过期跨进程租约，并将对应孤儿 `running` 回合转为 `interrupted`（仅允许显式 retryTurn）。
 * 返回是否有状态变更。
 */
export function recoverExpiredLanes(options: {
  readonly tx: TeamTransaction;
  readonly teamId: string;
  readonly threadId: string;
  readonly turns: TeamChatTurnRecord[];
  readonly now: number;
}): boolean {
  const { tx, teamId, threadId, turns, now } = options;
  const leases = readLaneLeases(tx, teamId, threadId);
  let mutated = false;

  for (const [memberKey, lease] of Object.entries(leases)) {
    if (lease.expiresAt > now) continue;
    delete leases[memberKey];
    mutated = true;
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      if (t.turnId === lease.turnId && t.status === 'running') {
        turns[i] = { ...t, status: 'interrupted', reasonCode: 'LEASE_EXPIRED', updatedAt: now };
      }
    }
  }
  if (mutated) writeLaneLeases(tx, teamId, threadId, leases);
  return mutated;
}

/** 为成员车道获取跨进程租约；若仍被活跃租约占用则返回 undefined。 */
export function acquireLaneLease(options: {
  readonly tx: TeamTransaction;
  readonly teamId: string;
  readonly threadId: string;
  readonly memberKey: string;
  readonly turnId: string;
  readonly ownerHostId: string;
  readonly now: number;
}): TeamLaneLease | undefined {
  const { tx, teamId, threadId, memberKey, turnId, ownerHostId, now } = options;
  const leases = readLaneLeases(tx, teamId, threadId);
  const existing = leases[memberKey];
  if (existing && existing.expiresAt > now) return undefined;
  const lease: TeamLaneLease = {
    memberKey,
    turnId,
    ownerHostId,
    ownerPid: process.pid,
    fencingToken: (existing?.fencingToken ?? 0) + 1,
    expiresAt: now + LANE_LEASE_MS,
  };
  leases[memberKey] = lease;
  writeLaneLeases(tx, teamId, threadId, leases);
  return lease;
}

/** 仅按匹配 turnId 与 fencingToken 释放租约，阻止旧持有者误删新租约。 */
export function releaseLaneLease(options: {
  readonly tx: TeamTransaction;
  readonly teamId: string;
  readonly threadId: string;
  readonly memberKey: string;
  readonly turnId: string;
  readonly fencingToken: number;
}): void {
  const { tx, teamId, threadId, memberKey, turnId, fencingToken } = options;
  const leases = readLaneLeases(tx, teamId, threadId);
  const cur = leases[memberKey];
  if (!cur || cur.turnId !== turnId || cur.fencingToken !== fencingToken) return;
  delete leases[memberKey];
  writeLaneLeases(tx, teamId, threadId, leases);
}

/** 活跃回合心跳续租：仅当所有者、turnId 与 fencingToken 全部匹配时延长租约，失败说明租约已失效。 */
export function renewLaneLease(options: {
  readonly tx: TeamTransaction;
  readonly teamId: string;
  readonly threadId: string;
  readonly memberKey: string;
  readonly turnId: string;
  readonly ownerHostId: string;
  readonly fencingToken: number;
  readonly now: number;
}): boolean {
  const { tx, teamId, threadId, memberKey, turnId, ownerHostId, fencingToken, now } = options;
  const leases = readLaneLeases(tx, teamId, threadId);
  const cur = leases[memberKey];
  if (
    !cur ||
    cur.turnId !== turnId ||
    cur.ownerHostId !== ownerHostId ||
    cur.fencingToken !== fencingToken ||
    cur.expiresAt <= now
  ) {
    return false;
  }
  leases[memberKey] = { ...cur, expiresAt: now + LANE_LEASE_MS };
  writeLaneLeases(tx, teamId, threadId, leases);
  return true;
}

/** Stop 取消在途回合时立即释放对应 turnId 占用的车道租约，防止后续消息被残留租约阻塞。 */
export function releaseLaneLeaseByTurn(options: {
  readonly tx: TeamTransaction;
  readonly teamId: string;
  readonly threadId: string;
  readonly memberKey: string;
  readonly turnId: string;
}): void {
  const { tx, teamId, threadId, memberKey, turnId } = options;
  const leases = readLaneLeases(tx, teamId, threadId);
  if (leases[memberKey]?.turnId !== turnId) return;
  delete leases[memberKey];
  writeLaneLeases(tx, teamId, threadId, leases);
}

/** 在锁内认领一次性 Triage 路由代次；若该 rootRequestId 已在路由或已完成则返回 undefined。 */
export function claimTriageRoute(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
  rootRequestId: string,
  now: number,
  meta?: { readonly ownerHostId?: string; readonly teamRevision?: number },
): TeamTriageRouteRecord | undefined {
  const map: Record<string, TeamTriageRouteRecord> = JSON.parse(
    tx.read(threadRoutingKey(teamId, threadId)) ?? '{}',
  );
  if (map[rootRequestId]) return undefined;
  const nextGen = Object.values(map).reduce((max, r) => Math.max(max, r.routeGeneration), 0) + 1;
  const rec: TeamTriageRouteRecord = {
    rootRequestId,
    routeGeneration: nextGen,
    ...(meta?.ownerHostId ? { ownerHostId: meta.ownerHostId } : {}),
    ...(meta?.teamRevision !== undefined ? { teamRevision: meta.teamRevision } : {}),
    expiresAt: now + TRIAGE_LEASE_MS,
    status: 'routing',
    updatedAt: now,
  };
  map[rootRequestId] = rec;
  tx.write(threadRoutingKey(teamId, threadId), JSON.stringify(map));
  return rec;
}

/** 清理已超时的孤儿 Triage 路由认领（转为 interrupted，绝不自动重放）。 */
export function recoverExpiredTriageRoutes(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
  now: number,
): string[] {
  const map: Record<string, TeamTriageRouteRecord> = JSON.parse(
    tx.read(threadRoutingKey(teamId, threadId)) ?? '{}',
  );
  const expired: string[] = [];
  for (const [reqId, rec] of Object.entries(map)) {
    if (rec.status === 'routing' && rec.expiresAt !== undefined && rec.expiresAt <= now) {
      map[reqId] = { ...rec, status: 'interrupted', updatedAt: now };
      expired.push(reqId);
    }
  }
  if (expired.length > 0) tx.write(threadRoutingKey(teamId, threadId), JSON.stringify(map));
  return expired;
}

/** 一次性提交 Triage 路由完成标志；若 routeGeneration 不匹配或已完成返回 false（阻止重放）。 */
export function finishTriageRoute(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
  rootRequestId: string,
  routeGeneration: number,
  now: number,
): boolean {
  const map: Record<string, TeamTriageRouteRecord> = JSON.parse(
    tx.read(threadRoutingKey(teamId, threadId)) ?? '{}',
  );
  const cur = map[rootRequestId];
  if (!cur || cur.status !== 'routing' || cur.routeGeneration !== routeGeneration) return false;
  map[rootRequestId] = { ...cur, status: 'completed', updatedAt: now };
  tx.write(threadRoutingKey(teamId, threadId), JSON.stringify(map));
  return true;
}

/** 查询指定 rootRequestId + routeGeneration 是否仍处于待提交路由态（防止幂等重放重复调用外部路由）。 */
export function isTriageRoutePending(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
  rootRequestId: string,
  routeGeneration: number,
): boolean {
  const map: Record<string, TeamTriageRouteRecord> = JSON.parse(
    tx.read(threadRoutingKey(teamId, threadId)) ?? '{}',
  );
  const cur = map[rootRequestId];
  return Boolean(cur && cur.status === 'routing' && cur.routeGeneration === routeGeneration);
}
