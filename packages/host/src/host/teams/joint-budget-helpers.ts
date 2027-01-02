import { type ModelProfile, resolveContextWindow } from '@kiturone/kapibala';
import type { JointBudgetAttemptRecord } from './types.js';

export interface TeamBudgetDay {
  date: string;
  currency: 'USD' | 'CNY';
  spentMicros: number;
  reservedMicros: number;
  unpricedCount: number;
  attempts: Record<string, JointBudgetAttemptRecord>;
}

/** 联合预算跨层事务记录（joint-ledger.json），用于进程崩溃后启动对账与逐层幂等补偿。 */
export interface JointLedgerEntry {
  attemptRequestId: string;
  teamId: string;
  ownerHostId: string;
  expiresAt: number;
  date: string;
  currency?: 'USD' | 'CNY';
  teamReserved: boolean;
  unpricedWarned: boolean;
  layers: Array<'bot' | 'swarm'>;
  pendingLayers: Array<'bot' | 'swarm'>;
  phase:
    | 'reserving'
    | 'reserved'
    | 'sent'
    | 'settling'
    | 'settled'
    | 'rolling_back'
    | 'rolled_back'
    | 'unknown';
  updatedAt: number;
}

export const JOINT_LEASE_MS = 60_000;

export function dateKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function quoteUpperMicros(model: ModelProfile, outputTokens: number): number | undefined {
  const ctx = resolveContextWindow(model.contextWindow);
  const price = model.pricing;
  if (!price || ctx.estimated || !Number.isSafeInteger(outputTokens) || outputTokens <= 0) {
    return undefined;
  }
  const inputRates = [
    price.inputPerMillion,
    price.cacheWritePerMillion ?? price.inputPerMillion,
    price.cacheReadPerMillion ?? price.inputPerMillion,
  ];
  if (![...inputRates, price.outputPerMillion].every((n) => Number.isFinite(n) && n >= 0)) {
    return undefined;
  }
  const upper = Math.ceil(
    Math.max(1, ctx.tokens) * Math.max(...inputRates) + outputTokens * price.outputPerMillion,
  );
  return Number.isSafeInteger(upper) && upper >= 0 ? upper : undefined;
}

/** 延长本宿主持有票据的租约，防止正常长流请求被其他宿主误判为崩溃。 */
export function renewJointLeaseEntry(options: {
  readonly readLedger: () => string | undefined;
  readonly writeLedger: (raw: string) => void;
  readonly attemptRequestId: string;
  readonly ownerHostId: string;
  readonly nowMs: number;
}): void {
  const { readLedger, writeLedger, attemptRequestId, ownerHostId, nowMs } = options;
  const map: Record<string, JointLedgerEntry> = JSON.parse(readLedger() ?? '{}');
  const cur = map[attemptRequestId];
  if (!cur || cur.ownerHostId !== ownerHostId) return;
  if (cur.phase !== 'reserved' && cur.phase !== 'sent') return;
  map[attemptRequestId] = { ...cur, expiresAt: nowMs + JOINT_LEASE_MS, updatedAt: nowMs };
  writeLedger(JSON.stringify(map));
}
