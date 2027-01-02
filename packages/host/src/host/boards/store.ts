/**
 * @fileoverview Boards 独立稀疏账本存储（`~/.kapibala/boards/<projectKey>.json`）与可选项目内 Git 共享同步。
 *
 * 设计取舍：
 * - 零污染 Core 会话 JSONL；落盘使用临时文件原子写，防半写损坏；
 * - 可选同步 `<project>/.kapibala/boards.json` 时仅输出团队共享字段并按键名/ID 确定性排序，保证 Git Diff 稳定；
 * - 禁止将用户主目录或文件系统根目录作为项目共享同步目标。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';
import type { Board, BoardCard, BoardsLedgerFile } from './types.js';
import {
  requiredLedgerVersion,
  requiresV3,
  sharedAssignee,
  sharedText,
  validateBindings,
} from './v3.js';

/** 构造参数。 */
export interface BoardsStoreOptions {
  readonly homeDirectory: string;
  readonly projectKey: string;
}

/** 校验目标目录是否允许写入 `<project>/.kapibala/boards.json`（禁止根目录与用户主目录）。 */
export function isProjectBoardSyncAllowed(
  workspaceRoot: string,
  homeDirectory = os.homedir(),
): boolean {
  try {
    const physical = fs.realpathSync.native(workspaceRoot);
    const home = fs.realpathSync.native(homeDirectory);
    if (physical === home) return false;
    if (path.parse(physical).root === physical) return false;
    return fs.lstatSync(physical).isDirectory();
  } catch {
    return false;
  }
}

/** 生成用于 Git 共享的确定性排序 JSON（仅含团队共享字段，剥离本机会话 ID 与运行瞬态）。 */
export function serializeSharedBoardsJson(
  boards: readonly Board[],
  cards: readonly BoardCard[],
): string {
  const sharedBoards = [...boards]
    .filter((b) => b.syncToProject)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((board) => {
      const boardCards = cards
        .filter((c) => c.boardId === board.id)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((c) => ({
          agent: requiresV3(c) ? null : (c.agent ?? null),
          ...sharedAssignee(c),
          ...(c.swarmRunId || c.executionSpec?.kind === 'swarm' ? { execution: 'swarm' } : {}),
          body: sharedText(c.body),
          column: c.column,
          createdAt: c.createdAt,
          dependsOn: [...c.dependsOn].sort(),
          finishedAt: c.finishedAt ?? null,
          id: c.id,
          order: c.order,
          priority: c.priority,
          readiness: c.readiness,
          startedAt: c.startedAt ?? null,
          tags: c.tags.map(sharedText).sort(),
          title: sharedText(c.title),
          updatedAt: c.updatedAt,
          useWorktree: c.useWorktree ?? null,
        }));
      return {
        autoClaim: board.autoClaim,
        cards: boardCards,
        createdAt: board.createdAt,
        defaultAgent: board.defaultAgent,
        defaultWorktree: board.defaultWorktree,
        id: board.id,
        name: sharedText(board.name),
        parallel: board.parallel,
        updatedAt: board.updatedAt,
      };
    });
  const version = sharedBoards.some((b) => b.cards.some((c) => c.assigneeKind === 'team'))
    ? 4
    : sharedBoards.some((b) => b.cards.some((c) => c.assigneeKind))
      ? 3
      : sharedBoards.some((board) => board.cards.some((card) => card.execution === 'swarm'))
        ? 2
        : 1;
  return `${JSON.stringify({ version, boards: sharedBoards }, null, 2)}\n`;
}

/** Boards 项目级稀疏账本存储。 */
export class BoardsStore {
  readonly filePath: string;
  private readonly homeDirectory: string;

  constructor(options: BoardsStoreOptions) {
    this.homeDirectory = fs.realpathSync.native(options.homeDirectory);
    const dir = path.join(this.homeDirectory, '.kapibala', 'boards');
    this.filePath = path.join(dir, `${options.projectKey}.json`);
  }

  /** 仅在文件不存在时初始化空板，损坏时拒绝写入。 */
  load(): BoardsLedgerFile {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BoardsLedgerFile>;
      if (
        (parsed.version !== 1 &&
          parsed.version !== 2 &&
          parsed.version !== 3 &&
          parsed.version !== 4) ||
        !Array.isArray(parsed.boards) ||
        !Array.isArray(parsed.cards)
      ) {
        throw new Error('BOARD_LEDGER_INVALID');
      }
      const ledger = {
        version: parsed.version,
        boards: parsed.boards,
        cards: parsed.cards,
      } as BoardsLedgerFile;
      validateBindings(ledger);
      return ledger;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error('BOARD_LEDGER_UNREADABLE');
      return { version: 1, boards: [], cards: [] };
    }
  }

  /** 原子持久化账本（带跨进程文件锁），并在看板开启 `syncToProject` 时同步写入 `<workspaceRoot>/.kapibala/boards.json`。 */
  save(ledger: BoardsLedgerFile): void {
    this.transaction(() => this.commit(ledger));
  }

  /** 在同一把进程间锁内读取、校验并落盘。事务内不得等待外部派发。 */
  transaction<T>(fn: () => T): T {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    return withFileLockSync(this.filePath, fn);
  }
  /** 仅限已持有项目锁的调用者。上一次共享的最后一块板也需要同步清空。 */
  commit(ledger: BoardsLedgerFile): void {
    const previous = this.load();
    if (previous.version === 4 && ledger.version < 4) throw Error('BOARD_LEDGER_STALE');
    if (previous.version === 3 && ledger.version < 3) throw Error('BOARD_LEDGER_STALE');
    const nextVersion = requiredLedgerVersion(previous.version, ledger);
    ledger = { ...ledger, version: nextVersion };
    validateBindings(ledger);
    const migrating = nextVersion > previous.version && nextVersion >= 3;
    const freezingIds = new Set(
      ledger.cards.filter((c) => c.freezeState?.freezing).map((c) => c.id),
    );
    if (
      migrating &&
      previous.cards.some(
        (c) =>
          !(nextVersion === 4 && freezingIds.has(c.id)) &&
          (c.column === 'doing' || ['running', 'dispatched'].includes(c.runStatus)),
      )
    )
      throw Error('BOT_BOARD_BUSY');
    const upgrading = nextVersion === 2 && previous.version === 1;
    if (upgrading && previous.cards.some((c) => c.column === 'doing' && !c.swarmRunId))
      throw new Error('SWARM_BOARD_BUSY');
    const syncedRoots = new Set<string>();
    const pending = new Map<string, string>();
    for (const board of [...previous.boards, ...ledger.boards]) {
      if (
        board.syncToProject &&
        isProjectBoardSyncAllowed(board.workspaceRoot, this.homeDirectory)
      ) {
        syncedRoots.add(fs.realpathSync.native(board.workspaceRoot));
      }
    }
    const syncStateFile = `${this.filePath}.sync-state.json`;
    const syncState: Record<string, string> = fs.existsSync(syncStateFile)
      ? JSON.parse(fs.readFileSync(syncStateFile, 'utf8'))
      : {};
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    for (const root of syncedRoots) {
      const targetDir = path.join(root, '.kapibala');
      fs.mkdirSync(targetDir, { recursive: true });
      if (fs.realpathSync.native(targetDir) !== targetDir)
        throw new Error('BOARD_SYNC_PATH_DENIED');
      const rootBoards = ledger.boards.filter(
        (b) => b.syncToProject && fs.realpathSync.native(b.workspaceRoot) === root,
      );
      const boardIds = new Set(rootBoards.map((b) => b.id));
      const rootCards = ledger.cards.filter((c) => boardIds.has(c.boardId));
      const old = previous.boards.filter(
        (b) => b.syncToProject && fs.realpathSync.native(b.workspaceRoot) === root,
      );
      const dest = path.join(targetDir, 'boards.json');
      if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink())
        throw Error('BOARD_SYNC_PATH_DENIED');
      const current = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : undefined;
      const desired = serializeSharedBoardsJson(rootBoards, rootCards);
      if (current === desired) continue;
      const lastSynced = syncState[root];
      const matchesLastSynced =
        (lastSynced === 'MISSING' && current === undefined) ||
        (current !== undefined && lastSynced === sha(current));
      if (
        !matchesLastSynced &&
        (old.length
          ? current !== serializeSharedBoardsJson(old, previous.cards)
          : current !== undefined && current !== serializeSharedBoardsJson([], []))
      )
        throw Error('BOARD_SYNC_CONFLICT');
      pending.set(dest, desired);
      if (!syncState[root]) syncState[root] = current === undefined ? 'MISSING' : sha(current);
    }
    if (upgrading || migrating) {
      const backup = `${this.filePath}.v${previous.version}.backup`;
      writeTextFileAtomic(backup, JSON.stringify(previous));
    }
    if (pending.size > 0 && Object.keys(syncState).length > 0) {
      writeTextFileAtomic(syncStateFile, JSON.stringify(syncState));
    }
    // 先原子提交权威账本，再写入项目共享投影并更新成功摘要，支持首次迁移投影失败后幂等重试
    writeTextFileAtomic(this.filePath, `${JSON.stringify(ledger, null, 2)}\n`);
    for (const [dest, desired] of pending) {
      writeTextFileAtomic(dest, desired);
      const root = path.dirname(path.dirname(dest));
      syncState[root] = sha(desired);
    }
    if (pending.size > 0) writeTextFileAtomic(syncStateFile, JSON.stringify(syncState));
  }
}
