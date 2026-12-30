import { createHash, randomUUID } from 'node:crypto';
import type { EventLogger } from '@kiturone/kapibala';
import { loadBot } from './identity.js';
import { BotLeases, type BotRunLease } from './leases.js';
import type { BotStore, BotTransaction } from './store.js';
import type { BotProfile, BotTriggerEnvelope, BotTriggerSource } from './types.js';

/** 仅由已认证的本机入口、调度器或通道适配器构造。 */
export type BotRequest = Pick<
  BotTriggerEnvelope,
  'botId' | 'targetProjectKey' | 'prompt' | 'source'
>;
type Terminal = 'cancelled' | 'failed' | 'succeeded' | 'interrupted';
/** 持久化回执只保存结果和引用，不能携带提示正文。 */
export interface BotReceipt {
  triggerId: string;
  sourceKind: BotTriggerSource['kind'];
  status: 'queued' | 'running' | Terminal;
  profileRevision: number;
  receivedAt: number;
  updatedAt: number;
  runId?: string;
  sessionId?: string;
  cancelRequested?: boolean;
}
interface Entry extends BotReceipt {
  key: string;
  digest: string;
  lease?: BotRunLease;
  board?: { source: Extract<BotTriggerSource, { kind: 'board' }>; targetProjectKey: string };
}
const day = 86400000;
const pendingFile = (id: string, triggerId: string) => `${id}/staging/${triggerId}.json`;

/** 去重时排除调度器为每次投递临时生成的运行编号。 */
function keyFor(s: BotTriggerSource) {
  const atom = (id: string) => encodeURIComponent(id);
  switch (s.kind) {
    case 'manual':
      return `manual:${atom(s.operationId)}`;
    case 'channel':
      return `channel:${s.channel}:${atom(s.chatId)}:${atom(s.messageId)}`;
    case 'board':
      return `board:${atom(s.cardId)}:${atom(s.dispatchId)}`;
    case 'cron':
      return `cron:${atom(s.taskId)}:${s.scheduledFireTime}`;
  }
}
function fingerprint(input: BotRequest) {
  const source =
    input.source.kind === 'cron' ? { ...input.source, runId: undefined } : input.source;
  return createHash('sha256')
    .update(
      JSON.stringify({ ...input, source }, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v,
      ),
    )
    .digest('hex');
}
function receipt({ key, digest, lease, board, ...item }: Entry): BotReceipt {
  return item;
}

function entries(tx: BotTransaction, id: string): Entry[] {
  return (tx.read(`${id}/triggers.jsonl`) ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function save(tx: BotTransaction, id: string, items: Entry[], now: number) {
  const kept = items.filter(
    (item) =>
      item.status === 'running' ||
      item.status === 'queued' ||
      item.status === 'interrupted' ||
      !!item.board ||
      item.updatedAt >= now - day,
  );
  tx.write(`${id}/triggers.jsonl`, kept.map((item) => `${JSON.stringify(item)}\n`).join(''));
}

/** 与停用操作同锁取消排队任务，避免恢复后补跑旧节拍。 */
export function cancelQueued(tx: BotTransaction, id: string, now: number) {
  const items = entries(tx, id);
  for (const item of items)
    if (item.status === 'queued') {
      item.status = 'cancelled';
      item.updatedAt = now;
      tx.write(pendingFile(id, item.triggerId), undefined);
    }
  save(tx, id, items, now);
}

/** 持久化队列按单 Bot 文件锁串行领取，授权回调必须同步复核当前传输、绑定及物理项目。 */
export class BotTriggerRouter {
  readonly leases: BotLeases;
  constructor(
    private readonly store: BotStore,
    private readonly authorize: (p: BotProfile, input: BotRequest, tx: BotTransaction) => boolean,
    private readonly now = Date.now,
    private readonly logger?: EventLogger,
    hostId: string = processInstance,
  ) {
    this.leases = new BotLeases(store, hostId, now);
  }
  private permitted(p: BotProfile, input: BotRequest, tx: BotTransaction) {
    const s = input.source;
    const home = s.kind === 'manual' && s.action === 'home';
    if (
      !home &&
      (!input.targetProjectKey || !p.allowedProjectKeys.includes(input.targetProjectKey))
    )
      return false;
    if (
      s.kind === 'channel' &&
      (!Number.isSafeInteger(s.eventAt) ||
        s.eventAt < this.now() - day ||
        s.eventAt > this.now() + 60000)
    )
      return false;
    return p.status === 'active' && this.authorize(p, input, tx);
  }

  list(id: string) {
    return this.store.transact((tx) => {
      loadBot(tx, id);
      return entries(tx, id).map(receipt);
    });
  }

  /** 终态和待回填标记同时持久化。写板失败或进程崩溃后按原派发编号重试。 */
  projectBoards(
    id: string,
    write: (request: Omit<BotRequest, 'prompt'>, receipt: BotReceipt) => boolean,
  ) {
    this.store.transact((tx) => {
      const p = loadBot(tx, id);
      const items = entries(tx, id);
      let changed = false;
      for (const item of items) {
        if (
          !item.board ||
          !['succeeded', 'cancelled', 'failed'].includes(item.status) ||
          !p.allowedProjectKeys.includes(item.board.targetProjectKey)
        )
          continue;
        if (write({ botId: id, ...item.board }, receipt(item))) {
          item.board = undefined;
          changed = true;
        }
      }
      if (changed) save(tx, id, items, this.now());
    });
  }

  /** 排队任务可直接删除输入。运行中仅标记取消请求，由持有者停止后释放槽位。 */
  cancel(operationId: string, id: string, triggerId: string) {
    this.store.change(operationId, { kind: 'cancel', id, triggerId }, (tx) => {
      loadBot(tx, id);
      const items = entries(tx, id);
      const item = items.find((x) => x.triggerId === triggerId);
      if (!item) throw Error('BOT_TRIGGER_NOT_FOUND');
      if (item.status === 'running' || item.status === 'queued') {
        if (item.status === 'running') item.cancelRequested = true;
        else {
          item.status = 'cancelled';
          tx.write(pendingFile(id, triggerId), undefined);
        }
        item.updatedAt = this.now();
        save(tx, id, items, item.updatedAt);
      }
      return triggerId;
    });
    const current = this.list(id).find((x) => x.triggerId === triggerId);
    if (!current) throw Error('BOT_TRIGGER_NOT_FOUND');
    return current;
  }

  /** 运行前和副作用提交前均查询持久化取消状态，跨进程生效。 */
  assertRunning(tx: BotTransaction, id: string, triggerId: string, runId: string) {
    const current = entries(tx, id).find((x) => x.triggerId === triggerId);
    if (!current || current.runId !== runId || current.status !== 'running')
      throw Error('BOT_RUN_STALE');
    if (current.cancelRequested) throw Error('BOT_CANCELLED');
    return current.profileRevision;
  }

  /** 先验权再返回原回执，异参同键不允许修改旧任务。 */
  admit(input: BotRequest, owned?: BotTransaction) {
    let decision = 'rejected';
    try {
      const apply = (tx: BotTransaction) => {
        const p = loadBot(tx, input.botId);
        if (!this.permitted(p, input, tx)) throw Error('BOT_ACCESS_DENIED');
        if (!input.prompt.trim() || Buffer.byteLength(input.prompt) > 256000)
          throw Error('BOT_PROMPT_INVALID');
        const key = keyFor(input.source);
        const digest = fingerprint(input);
        const items = entries(tx, p.botId);
        const existing = items.find((i) => i.key === key);
        if (existing) {
          if (existing.digest !== digest) throw Error('OPERATION_CONFLICT');
          decision = 'duplicate';
          return receipt(existing);
        }
        if (items.filter((i) => i.status === 'queued').length >= 100) throw Error('BOT_QUEUE_FULL');
        const now = this.now();
        const item: Entry = {
          triggerId: randomUUID(),
          key,
          digest,
          sourceKind: input.source.kind,
          board:
            input.source.kind === 'board' && input.targetProjectKey
              ? { source: input.source, targetProjectKey: input.targetProjectKey }
              : undefined,
          status: 'queued',
          profileRevision: p.profileRevision,
          receivedAt: now,
          updatedAt: now,
        };
        tx.write(pendingFile(p.botId, item.triggerId), JSON.stringify(input));
        save(tx, p.botId, [...items, item], now);
        decision = 'queued';
        return receipt(item);
      };
      return owned ? apply(owned) : this.store.transact(apply);
    } finally {
      void this.logger
        ?.recordAudit({
          domain: 'host.bots.trigger',
          event: 'bot.trigger_decided',
          level: 'info',
          sessionId: 'bots',
          fields: { decision, sourceKind: input.source.kind },
        })
        .catch(() => {});
    }
  }

  /** 仅领取有空闲槽且授权仍有效的任务，旧修订不得复用放宽后的权限。 */
  take(id: string) {
    return this.store.transact((tx) => {
      const p = loadBot(tx, id);
      const items = entries(tx, id);
      const now = this.now();
      let changed = false;
      for (const item of items) {
        if (item.status !== 'queued') continue;
        const file = pendingFile(id, item.triggerId);
        const input: BotRequest = JSON.parse(tx.read(file) ?? 'null');
        if (
          !input ||
          input.botId !== id ||
          fingerprint(input) !== item.digest ||
          item.profileRevision !== p.profileRevision ||
          !this.permitted(p, input, tx)
        ) {
          item.status = 'cancelled';
          item.updatedAt = now;
          changed = true;
          tx.write(file, undefined);
          continue;
        }
        const s = input.source;
        const patrol =
          (s.kind === 'cron' && s.readOnlyPatrol) ||
          (s.kind === 'manual' && (s.action === 'patrol' || s.action === 'cron_test'));
        const runId = randomUUID();
        try {
          item.lease = this.leases.claim(
            id,
            runId,
            patrol ? 'patrol' : s.kind === 'manual' && s.action === 'home' ? 'home' : 'task',
            tx,
          );
        } catch (e) {
          if (e instanceof Error && e.message === 'BOT_BUSY') continue;
          throw e;
        }
        item.runId = runId;
        item.updatedAt = now;
        item.status = 'running';
        save(tx, id, items, now);
        const envelope: BotTriggerEnvelope = {
          ...input,
          triggerId: item.triggerId,
          receivedAt: item.receivedAt,
          idempotencyKey: keyFor(s),
        };
        return { runId, lease: item.lease, envelope };
      }
      if (changed) save(tx, id, items, now);
      return undefined;
    });
  }

  /** 只接受仍在运行且租约有效的结果，终态与释放槽位共同提交。 */
  finish(
    id: string,
    triggerId: string,
    runId: string,
    status: Terminal,
    sessionId?: string,
    settle?: (tx: BotTransaction) => void,
  ) {
    return this.store.transact((tx) => {
      const profile = loadBot(tx, id);
      const items = entries(tx, id);
      const item = items.find((i) => i.triggerId === triggerId);
      if (!item || item.runId !== runId || item.status !== 'running' || !item.lease)
        throw Error('BOT_RUN_STALE');
      this.leases.verify(item.lease, tx);
      if (item.cancelRequested) status = 'cancelled';
      else if (status === 'succeeded') {
        const staged: BotRequest | null = JSON.parse(tx.read(pendingFile(id, triggerId)) ?? 'null');
        if (
          !staged ||
          staged.botId !== id ||
          fingerprint(staged) !== item.digest ||
          profile.profileRevision !== item.profileRevision ||
          !this.permitted(profile, staged, tx)
        )
          status = 'failed';
        else settle?.(tx);
      } else settle?.(tx);
      if (item.lease.slotId === 'patrol') tx.write(`${id}/staging/${runId}.count`, undefined);
      this.leases.release(item.lease, tx);
      item.status = status;
      item.updatedAt = this.now();
      item.sessionId = sessionId;
      item.lease = undefined;
      save(tx, id, items, item.updatedAt);
      if (status !== 'interrupted') tx.write(pendingFile(id, triggerId), undefined);
      return receipt(item);
    });
  }
}
const processInstance = randomUUID();
