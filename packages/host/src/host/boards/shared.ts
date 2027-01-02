import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildNewBoardCard, hasDependencyCycle } from './helpers.js';
import { type BoardCard, type BoardsLedgerFile, MAX_CARDS_PER_BOARD } from './types.js';
import { sharedText } from './v3.js';

const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
function invalid(): never {
  throw Error('BOARD_IMPORT_INVALID');
}
function record(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) invalid();
  return x as Record<string, unknown>;
}
function text(x: unknown, max = 256) {
  if (typeof x !== 'string' || x.length > max || sharedText(x) !== x || x.includes('\0')) invalid();
  return x;
}
function id(x: unknown) {
  const s = text(x, 128);
  if (!/^[a-zA-Z0-9_-]+$/.test(s)) invalid();
  return s;
}
function array(x: unknown, max = MAX_CARDS_PER_BOARD): unknown[] {
  if (!Array.isArray(x) || x.length > max) invalid();
  return x;
}
/** 仅比较导入允许变更的字段。重新绑定本地负责人不应被当成正文冲突。 */
function content(c: BoardCard) {
  return hash([c.title, c.body, c.tags, c.dependsOn, c.priority, c.executionSpec?.kind]);
}
/** 逐卡建立导入候选，确认时在项目锁内重算同一摘要。共享文件不可授予派发权。 */
export function planSharedImport(root: string, projectKey: string, ledger: BoardsLedgerFile) {
  const dir = path.join(root, '.kapibala');
  const file = path.join(dir, 'boards.json');
  if (fs.realpathSync.native(dir) !== dir || fs.realpathSync.native(file) !== file) invalid();
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) invalid();
  const raw = fs.readFileSync(file, 'utf8');
  const source = record(JSON.parse(raw));
  if (source.version !== 1 && source.version !== 2 && source.version !== 3 && source.version !== 4)
    invalid();
  const boards = [...ledger.boards];
  const cards = [...ledger.cards];
  const seen = new Set<string>();
  const boardIds = new Set<string>();
  const added: string[] = [];
  const updated: string[] = [];
  const conflicts: string[] = [];
  const now = Date.now();
  for (const b of array(source.boards, 100)) {
    const board = record(b);
    const boardId = id(board.id);
    if (boardIds.has(boardId)) invalid();
    boardIds.add(boardId);
    const existing = boards.find((x) => x.id === boardId);
    if (
      existing &&
      (!existing.imported || existing.projectKey !== projectKey || existing.workspaceRoot !== root)
    ) {
      conflicts.push(boardId);
      continue;
    }
    if (!existing)
      boards.push({
        id: boardId,
        name: text(board.name),
        workspaceRoot: root,
        projectKey,
        parallel: 3,
        autoClaim: false,
        defaultAgent: 'native',
        defaultWorktree: true,
        syncToProject: false,
        createdAt: now,
        updatedAt: now,
        imported: true,
      });
    const entries = array(board.cards).map(record);
    const ids = new Set(entries.map((x) => id(x.id)));
    for (const c of entries) {
      const cardId = id(c.id);
      if (seen.has(cardId)) invalid();
      seen.add(cardId);
      const kind = c.assigneeKind;
      if (
        kind !== undefined &&
        ((source.version !== 3 && source.version !== 4) ||
          (kind === 'team' && source.version !== 4) ||
          !['agent', 'user', 'bot', 'team'].includes(String(kind)) ||
          typeof kind !== 'string')
      )
        invalid();
      if (c.execution !== undefined && c.execution !== 'swarm') invalid();
      const label = text(c.assigneeLabel ?? kind ?? '', 128);
      const ownership = hash([kind, label, c.execution, c.agent]);
      const priority = c.priority ?? 'medium';
      if (priority !== 'low' && priority !== 'medium' && priority !== 'high') invalid();
      const dependsOn = array(c.dependsOn ?? []).map(id);
      if (dependsOn.some((x) => !ids.has(x) || x === cardId)) invalid();
      const fields: Pick<BoardCard, 'title' | 'body' | 'tags' | 'priority' | 'dependsOn'> = {
        title: text(c.title),
        body: text(c.body ?? '', 64000),
        tags: array(c.tags ?? [], 12).map((t) => text(t, 128)),
        priority,
        dependsOn,
      };
      const digest = hash([fields, ownership]);
      const old = cards.find((x) => x.id === cardId);
      if (old) {
        const o = old.sharedOrigin;
        if (!o || o.boardId !== boardId || o.cardId !== cardId) {
          conflicts.push(cardId);
          continue;
        }
        if (o.digest === digest) continue;
        if (
          old.column !== 'todo' ||
          old.sessionId ||
          old.dispatchId ||
          o.localDigest !== content(old)
        ) {
          conflicts.push(cardId);
          continue;
        }
      }
      const same = old?.sharedOrigin?.ownership === ownership;
      const unboundTeam =
        !same &&
        (kind === 'team' || old?.assignee?.kind === 'team' || old?.bindingState === 'unbound_team');
      const unboundBot =
        !same &&
        !unboundTeam &&
        (kind === 'bot' || old?.assignee?.kind === 'bot' || !!old?.bindingState);
      const unbound = unboundTeam || unboundBot;
      const card: BoardCard = {
        ...(old ??
          buildNewBoardCard(
            boardId,
            cards.filter((x) => x.boardId === boardId),
            cardId,
            now,
            fields,
          )),
        ...fields,
        readiness: 'draft',
        updatedAt: Math.max(now, (old?.updatedAt ?? 0) + 1),
        assignee: same ? old?.assignee : unbound ? undefined : { kind: 'user' },
        bindingState: same
          ? old?.bindingState
          : unboundTeam
            ? 'unbound_team'
            : unboundBot
              ? 'unbound_bot'
              : undefined,
        assigneeLabel: same ? old?.assigneeLabel : label,
        executionSpec: c.execution === 'swarm' ? { kind: 'swarm' } : { kind: 'single' },
      };
      const next = {
        ...card,
        sharedOrigin: { cardId, boardId, digest, ownership, localDigest: content(card) },
      };
      if (old) {
        cards[cards.indexOf(old)] = next;
        updated.push(cardId);
      } else {
        cards.push(next);
        added.push(cardId);
      }
    }
    if (cards.filter((x) => x.boardId === boardId).length > MAX_CARDS_PER_BOARD) invalid();
  }
  for (const c of cards) {
    if (!c.sharedOrigin) continue;
    if (!seen.has(c.id)) conflicts.push(c.id);
    if (hasDependencyCycle(cards, c.id, c.dependsOn)) invalid();
  }
  return {
    preview: { digest: hash([projectKey, raw, ledger]), added, updated, conflicts },
    ledger: { ...ledger, boards, cards },
    changed: !!(added.length || updated.length || boards.length !== ledger.boards.length),
  };
}
