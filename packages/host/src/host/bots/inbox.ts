import { createHash, randomUUID } from 'node:crypto';
import { assertMemoryContentSafe } from '@kiturone/kapibala';
import type { BotBoards } from './boards.js';
import { loadBot } from './identity.js';
import type { BotStore, BotTransaction } from './store.js';
import type { BotInboxEntry, BotInboxItem } from './types.js';

type Source = Pick<BotInboxItem, 'botId' | 'projectKey' | 'sourceSessionId'> & {
  taskId: string;
  sourceRunId: string;
};
const key = (id: string) => `${id}/inbox.json`;
const read = (tx: BotTransaction, id: string): BotInboxEntry[] =>
  JSON.parse(tx.read(key(id)) ?? '[]');
/** 保留待审项、记忆外键和冷却中的记录，优先回收最早的无依赖终态。 */
export function reserveInboxSlot(items: BotInboxEntry[], now = Date.now()) {
  if (items.length < 200) return;
  const expired = items
    .filter(
      (x): x is BotInboxItem =>
        x.kind !== 'memory_proposal' &&
        (x.status === 'superseded' || (x.status === 'dismissed' && x.updatedAt <= now - 86400000)),
    )
    .sort((a, b) => a.updatedAt - b.updatedAt)[0];
  if (!expired) throw Error('BOT_INBOX_FULL');
  items.splice(items.indexOf(expired), 1);
}

/** 仅接受绑定到实际运行的宿主回执，模型不能自行指定归属或链接。 */
export class BotInbox {
  constructor(
    private readonly store: BotStore,
    private readonly trusted: (key: string) => boolean,
    private readonly now = Date.now,
    private readonly boards?: BotBoards,
  ) {}
  list(id: string) {
    return this.store.transact((tx) => {
      const p = loadBot(tx, id);
      return read(tx, id).filter(
        (x): x is BotInboxItem =>
          x.kind !== 'memory_proposal' &&
          p.allowedProjectKeys.includes(x.projectKey) &&
          this.trusted(x.projectKey),
      );
    });
  }
  submit(
    tx: BotTransaction,
    source: Source,
    input: { stableIssueId: string; title: string; summary: string },
  ) {
    const { botId: id, projectKey, taskId, sourceRunId, sourceSessionId } = source;
    const p = loadBot(tx, id);
    if (
      p.status !== 'active' ||
      !p.allowedProjectKeys.includes(projectKey) ||
      !this.trusted(projectKey)
    )
      throw Error('BOT_PROJECT_DENIED');
    const { stableIssueId, title, summary } = input;
    if (
      !/^[\w.-]{1,128}$/.test(stableIssueId) ||
      !title.trim() ||
      !summary.trim() ||
      title.length > 160 ||
      summary.length > 2000
    )
      throw Error('BOT_SUGGESTION_INVALID');
    assertMemoryContentSafe(`${title}\n${summary}`);
    const counter = `${id}/staging/${sourceRunId}.count`;
    const count = Number(tx.read(counter) ?? 0);
    if (!Number.isSafeInteger(count) || count >= 5) throw Error('BOT_PATROL_LIMIT');
    tx.write(counter, String(count + 1));
    const items = read(tx, id);
    const now = this.now();
    const sourceKey = `patrol:${encodeURIComponent(taskId)}:${stableIssueId}`;
    const contentDigest = createHash('sha256')
      .update(JSON.stringify([title, summary]))
      .digest('hex')
      .slice(0, 16);
    const previous = [...items]
      .reverse()
      .find(
        (x): x is BotInboxItem =>
          x.kind === 'patrol_suggestion' &&
          x.projectKey === projectKey &&
          x.sourceKey === sourceKey,
      );
    const linkedCardId = this.boards?.active({ botId: id, projectKey, sourceKey });
    if (
      !linkedCardId &&
      previous?.status === 'dismissed' &&
      previous.contentDigest === contentDigest &&
      now - previous.updatedAt < 86400000
    )
      return previous;
    const old =
      previous?.status === 'pending' || (linkedCardId && previous?.linkedCardId === linkedCardId)
        ? previous
        : undefined;
    const item: BotInboxItem = {
      itemId: old?.itemId ?? randomUUID(),
      botId: id,
      projectKey,
      sourceKey,
      contentDigest,
      kind: 'patrol_suggestion',
      title,
      summary,
      evidenceRefs: [],
      status: linkedCardId ? 'accepted' : 'pending',
      linkedCardId,
      observationCount: (old?.observationCount ?? 0) + 1,
      sourceRunId,
      sourceSessionId,
      createdAt: old?.createdAt ?? now,
      updatedAt: now,
    };
    if (old) items[items.indexOf(old)] = item;
    else {
      reserveInboxSlot(items, now);
      items.push(item);
    }
    tx.write(key(id), JSON.stringify(items));
    return item;
  }
  /** 摘要必须匹配用户实际看到的版本，私有摘要不写入可共享的卡片正文。 */
  acceptDraft(operationId: string, id: string, itemId: string, digest: string, boardId: string) {
    return this.store.change(
      operationId,
      { kind: 'acceptDraft', id, itemId, digest, boardId },
      (tx) => {
        const p = loadBot(tx, id);
        const items = read(tx, id);
        const item = items.find(
          (x): x is BotInboxItem => x.kind === 'patrol_suggestion' && x.itemId === itemId,
        );
        if (
          !this.boards ||
          !item ||
          item.botId !== id ||
          p.status !== 'active' ||
          item.status !== 'pending' ||
          item.contentDigest !== digest ||
          !p.allowedProjectKeys.includes(item.projectKey) ||
          !this.trusted(item.projectKey)
        )
          throw Error('BOT_INBOX_STALE');
        const cardId = this.boards.draft(item, boardId, p.name);
        items[items.indexOf(item)] = {
          ...item,
          status: 'accepted',
          linkedCardId: cardId,
          updatedAt: this.now(),
        };
        tx.write(key(id), JSON.stringify(items));
        return { cardId };
      },
    );
  }
  dismiss(operationId: string, id: string, itemId: string, digest: string) {
    return this.store.change(operationId, { kind: 'dismiss', id, itemId, digest }, (tx) => {
      const p = loadBot(tx, id);
      const items = read(tx, id);
      const item = items.find(
        (x): x is BotInboxItem => x.kind !== 'memory_proposal' && x.itemId === itemId,
      );
      if (
        !item ||
        item.status !== 'pending' ||
        item.contentDigest !== digest ||
        !p.allowedProjectKeys.includes(item.projectKey) ||
        !this.trusted(item.projectKey)
      )
        throw Error('BOT_INBOX_STALE');
      items[items.indexOf(item)] = { ...item, status: 'dismissed', updatedAt: this.now() };
      tx.write(key(id), JSON.stringify(items));
      return { itemId };
    });
  }
}
