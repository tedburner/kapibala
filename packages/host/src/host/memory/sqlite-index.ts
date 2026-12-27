/**
 * @fileoverview 基于 Bitter Lesson 范式的 SQLite + FTS5 纯派生闭环记忆索引库。
 *
 * 设计取舍：
 * - 源真值始终是不可变会话 JSONL 与 `memory/*.md`；本 SQLite 文件仅作为可随时删除重建的派生视图；
 * - 使用 Node 22+ / Electron 45 内置 `node:sqlite` + FTS5，零第三方原生 `.node`/`.dylib` 依赖；
 *   Node 20 环境下运行时探测不可用时优雅降级，不阻断宿主启动；
 * - 所有入库文本强制经 `redactCommonSecrets` 脱敏；只读 SQL 查询走独立 `readOnly: true` 连接与四重守卫。
 */

import fs from 'node:fs';
import path from 'node:path';
import { type EventLogger, resolveSessionProject } from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import { clampSqlRows, validateReadOnlyMemorySql } from './sql-guard.js';
import {
  MEMORY_INDEX_SCHEMA_SQL,
  type NodeSqliteDatabase,
  extractTurnText,
  loadBuiltinSqlite,
  toSafeFtsQuery,
} from './sqlite-schema.js';

export { loadBuiltinSqlite };

/** 派生索引库构造选项。 */
export interface SqliteMemoryIndexOptions {
  readonly homeDirectory: string;
  readonly workspaceRoot: string;
  readonly projectRootMode?: 'git' | 'exact';
  readonly eventLogger?: EventLogger;
}

/** 历史会话列表条目。 */
export interface IndexedSessionSummary {
  readonly sessionId: string;
  readonly title: string;
  readonly branch: string;
  readonly source: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly turnCount: number;
  readonly archived: boolean;
}

/** FTS5 检索命中条目。 */
export interface IndexedSearchHit {
  readonly kind: 'turn' | 'memory_note';
  readonly sessionId?: string;
  readonly seq?: number;
  readonly recordId?: string;
  readonly role?: string;
  readonly notePath?: string;
  readonly createdAt: number;
  readonly snippet: string;
  readonly rank: number;
}

/** 单条历史回合读取结果。 */
export interface IndexedTurnRecord {
  readonly sessionId: string;
  readonly seq: number;
  readonly recordId: string;
  readonly role: string;
  readonly createdAt: number;
  readonly toolNames: string;
  readonly contentText: string;
}

/** 索引状态统计。 */
export interface SqliteMemoryIndexStats {
  readonly available: boolean;
  readonly dbPath: string;
  readonly sessionCount: number;
  readonly turnCount: number;
  readonly noteCount: number;
}

/** 基于 `node:sqlite` + FTS5 的项目级派生历史与记忆索引。 */
export class SqliteMemoryIndex {
  readonly projectKey: string;
  readonly dbPath: string;
  readonly sessionsDir: string;
  readonly memoryDir: string;
  private readonly eventLogger?: EventLogger;
  private db: NodeSqliteDatabase | null = null;

  constructor(options: SqliteMemoryIndexOptions) {
    const project = resolveSessionProject(options.workspaceRoot, options.projectRootMode);
    this.projectKey = project.projectKey;
    const home = fs.realpathSync.native(options.homeDirectory);
    this.sessionsDir = path.join(home, '.kapibala', 'sessions', this.projectKey);
    this.memoryDir = path.join(home, '.kapibala', 'projects', this.projectKey, 'memory');
    this.dbPath = path.join(this.memoryDir, 'history-index.sqlite');
    this.eventLogger = options.eventLogger;
  }

  /** 当前运行环境是否支持内置 `node:sqlite`。 */
  isAvailable(): boolean {
    return loadBuiltinSqlite() !== null;
  }

  private ensureDb(): NodeSqliteDatabase {
    const mod = loadBuiltinSqlite();
    if (!mod)
      throw new Error('SQLITE_UNAVAILABLE: current Node runtime does not expose node:sqlite');
    if (this.db) return this.db;
    fs.mkdirSync(this.memoryDir, { recursive: true, mode: 0o700 });
    const db = new mod.DatabaseSync(this.dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    db.exec(MEMORY_INDEX_SCHEMA_SQL);
    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      /* Windows 或权限受限文件系统忽略 chmod。 */
    }
    this.db = db;
    return db;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  /** 增量同步当前项目的 JSONL 会话文件与 `memory/*.md` 笔记到派生 SQLite 索引。 */
  sync(): SqliteMemoryIndexStats {
    if (!this.isAvailable()) {
      return { available: false, dbPath: this.dbPath, sessionCount: 0, turnCount: 0, noteCount: 0 };
    }
    const db = this.ensureDb();
    this.syncSessionFiles(db);
    this.syncMemoryNotes(db);
    return this.stats();
  }

  /** 清空并从源 JSONL 与 `memory/*.md` 全量重建派生索引。 */
  rebuild(): SqliteMemoryIndexStats {
    const startedAt = Date.now();
    this.close();
    try {
      fs.rmSync(this.dbPath, { force: true });
      fs.rmSync(`${this.dbPath}-wal`, { force: true });
      fs.rmSync(`${this.dbPath}-shm`, { force: true });
    } catch {
      /* ignore */
    }
    const stats = this.sync();
    void this.eventLogger
      ?.recordAudit({
        level: 'info',
        domain: 'host.memory.index',
        event: 'memory.index_rebuilt',
        sessionId: 'memory',
        fields: {
          sessionsIndexed: stats.sessionCount,
          turnsIndexed: stats.turnCount,
          durationMs: Date.now() - startedAt,
        },
      })
      .catch(() => {});
    return stats;
  }

  private syncSessionFiles(db: NodeSqliteDatabase): void {
    if (!fs.existsSync(this.sessionsDir)) return;
    const entries = fs.readdirSync(this.sessionsDir).filter((f) => f.endsWith('.jsonl'));
    const getWm = db.prepare(
      'SELECT mtime_ms, byte_size FROM sync_watermarks WHERE source_path = ?',
    );
    const setWm = db.prepare(
      'INSERT OR REPLACE INTO sync_watermarks(source_path, mtime_ms, byte_size) VALUES (?, ?, ?)',
    );
    const delTurnsFts = db.prepare(
      'DELETE FROM turns_fts WHERE rowid IN (SELECT id FROM turns WHERE session_id = ?)',
    );
    const delTurns = db.prepare('DELETE FROM turns WHERE session_id = ?');
    const insSession = db.prepare(
      'INSERT OR REPLACE INTO sessions(session_id, title, branch, source, created_at, updated_at, turn_count, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insTurn = db.prepare(
      'INSERT INTO turns(session_id, seq, record_id, role, created_at, tool_names, content_text) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insTurnFts = db.prepare(
      'INSERT INTO turns_fts(rowid, content_text, tool_names) VALUES (?, ?, ?)',
    );

    for (const file of entries) {
      const fullPath = path.join(this.sessionsDir, file);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }
      const mtimeMs = Math.trunc(stat.mtimeMs);
      const wm = getWm.get(file);
      if (wm && Number(wm.mtime_ms) === mtimeMs && Number(wm.byte_size) === stat.size) {
        continue;
      }
      const raw = fs.readFileSync(fullPath, 'utf8');
      const sessionId = file.replace(/\.jsonl$/u, '');
      let title = sessionId;
      let branch = '';
      let createdAt = mtimeMs;
      let updatedAt = mtimeMs;
      let archived = 0;
      const turns: Array<{
        seq: number;
        recordId: string;
        role: string;
        createdAt: number;
        toolNames: string;
        contentText: string;
      }> = [];

      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (parsed.type === 'session_meta' || parsed.type === 'metadata') {
          if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim();
          if (typeof parsed.gitBranch === 'string') branch = parsed.gitBranch;
          if (typeof parsed.createdAt === 'number') createdAt = parsed.createdAt;
          continue;
        }
        if (parsed.type === 'archive_state' && typeof parsed.archived === 'boolean') {
          archived = parsed.archived ? 1 : 0;
          continue;
        }
        const msg =
          parsed.message && typeof parsed.message === 'object'
            ? (parsed.message as Record<string, unknown>)
            : parsed;
        const role = typeof msg.role === 'string' ? msg.role : '';
        if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
        const { text, toolNames } = extractTurnText(msg);
        if (!text && !toolNames) continue;
        const ts =
          typeof msg.createdAt === 'number'
            ? msg.createdAt
            : typeof parsed.timestamp === 'number'
              ? parsed.timestamp
              : mtimeMs;
        if (turns.length === 0 && role === 'user' && title === sessionId && text) {
          title = text.split('\n')[0]!.slice(0, 80);
        }
        if (ts < createdAt) createdAt = ts;
        if (ts > updatedAt) updatedAt = ts;
        turns.push({
          seq: turns.length + 1,
          recordId:
            typeof parsed.id === 'string'
              ? parsed.id
              : typeof msg.id === 'string'
                ? msg.id
                : `${sessionId}#${turns.length + 1}`,
          role,
          createdAt: ts,
          toolNames,
          contentText: text,
        });
      }

      delTurnsFts.run(sessionId);
      delTurns.run(sessionId);
      for (const turn of turns) {
        const res = insTurn.run(
          sessionId,
          turn.seq,
          turn.recordId,
          turn.role,
          turn.createdAt,
          turn.toolNames,
          turn.contentText,
        ) as { lastInsertRowid?: number | bigint } | undefined;
        if (res?.lastInsertRowid !== undefined) {
          insTurnFts.run(Number(res.lastInsertRowid), turn.contentText, turn.toolNames);
        }
      }
      insSession.run(
        sessionId,
        redactCommonSecrets(title),
        branch,
        'native',
        createdAt,
        updatedAt,
        turns.length,
        archived,
      );
      setWm.run(file, mtimeMs, stat.size);
    }
  }

  private syncMemoryNotes(db: NodeSqliteDatabase): void {
    if (!fs.existsSync(this.memoryDir)) return;
    const files = fs.readdirSync(this.memoryDir).filter((f) => f.endsWith('.md'));
    const delAllNotes = db.prepare('DELETE FROM memory_notes');
    const delAllFts = db.prepare('DELETE FROM memory_notes_fts');
    const insNote = db.prepare(
      'INSERT INTO memory_notes(path, updated_at, byte_size, content_text) VALUES (?, ?, ?, ?)',
    );
    const insFts = db.prepare('INSERT INTO memory_notes_fts(path, content_text) VALUES (?, ?)');

    delAllNotes.run();
    delAllFts.run();
    for (const file of files) {
      const fullPath = path.join(this.memoryDir, file);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
        const content = redactCommonSecrets(fs.readFileSync(fullPath, 'utf8')).slice(0, 64_000);
        insNote.run(file, Math.trunc(stat.mtimeMs), stat.size, content);
        insFts.run(file, content);
      } catch {
        /* 跳过不可读或并发删除的笔记文件。 */
      }
    }
  }

  stats(): SqliteMemoryIndexStats {
    if (!this.isAvailable()) {
      return { available: false, dbPath: this.dbPath, sessionCount: 0, turnCount: 0, noteCount: 0 };
    }
    const db = this.ensureDb();
    const s = db.prepare('SELECT COUNT(*) AS c FROM sessions').get();
    const t = db.prepare('SELECT COUNT(*) AS c FROM turns').get();
    const n = db.prepare('SELECT COUNT(*) AS c FROM memory_notes').get();
    return {
      available: true,
      dbPath: this.dbPath,
      sessionCount: Number(s?.c ?? 0),
      turnCount: Number(t?.c ?? 0),
      noteCount: Number(n?.c ?? 0),
    };
  }

  listSessions(options?: {
    readonly limit?: number;
    readonly branch?: string;
    readonly includeArchived?: boolean;
  }): IndexedSessionSummary[] {
    this.sync();
    const db = this.ensureDb();
    const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
    const where: string[] = [];
    const params: unknown[] = [];
    if (!options?.includeArchived) {
      where.push('archived = 0');
    }
    if (options?.branch) {
      where.push('branch = ?');
      params.push(options.branch);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT session_id, title, branch, source, created_at, updated_at, turn_count, archived FROM sessions ${clause} ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(...params, limit);
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      title: String(r.title),
      branch: String(r.branch),
      source: String(r.source),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      turnCount: Number(r.turn_count),
      archived: Number(r.archived) === 1,
    }));
  }

  search(query: string, limit = 15): IndexedSearchHit[] {
    this.sync();
    const safeQuery = toSafeFtsQuery(query);
    if (!safeQuery) return [];
    const db = this.ensureDb();
    const cap = Math.max(1, Math.min(50, limit));

    const turnHits = db
      .prepare(
        `SELECT t.session_id, t.seq, t.record_id, t.role, t.created_at,
                snippet(turns_fts, 0, '[', ']', '...', 18) AS snippet,
                bm25(turns_fts) AS rank
         FROM turns_fts
         JOIN turns t ON t.id = turns_fts.rowid
         WHERE turns_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(safeQuery, cap)
      .map(
        (r): IndexedSearchHit => ({
          kind: 'turn',
          sessionId: String(r.session_id),
          seq: Number(r.seq),
          recordId: String(r.record_id),
          role: String(r.role),
          createdAt: Number(r.created_at),
          snippet: String(r.snippet ?? ''),
          rank: Number(r.rank ?? 0),
        }),
      );

    const noteHits = db
      .prepare(
        `SELECT n.path, n.updated_at,
                snippet(memory_notes_fts, 1, '[', ']', '...', 18) AS snippet,
                bm25(memory_notes_fts) AS rank
         FROM memory_notes_fts
         JOIN memory_notes n ON n.path = memory_notes_fts.path
         WHERE memory_notes_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(safeQuery, Math.min(10, cap))
      .map(
        (r): IndexedSearchHit => ({
          kind: 'memory_note',
          notePath: String(r.path),
          createdAt: Number(r.updated_at),
          snippet: String(r.snippet ?? ''),
          rank: Number(r.rank ?? 0),
        }),
      );

    return [...turnHits, ...noteHits].sort((a, b) => a.rank - b.rank).slice(0, cap);
  }

  readTurns(
    sessionId: string,
    fromSeq = 1,
    toSeq = 20,
  ): {
    readonly turns: IndexedTurnRecord[];
    readonly truncated: boolean;
  } {
    this.sync();
    const db = this.ensureDb();
    const start = Math.max(1, Math.trunc(fromSeq));
    const end = Math.max(start, Math.min(start + 100, Math.trunc(toSeq)));
    const rows = db
      .prepare(
        `SELECT session_id, seq, record_id, role, created_at, tool_names, content_text
         FROM turns
         WHERE session_id = ? AND seq >= ? AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(sessionId, start, end);

    const turns: IndexedTurnRecord[] = [];
    let totalChars = 0;
    let truncated = false;
    for (const r of rows) {
      const contentText = String(r.content_text ?? '');
      if (totalChars + contentText.length > 24_000 && turns.length > 0) {
        truncated = true;
        break;
      }
      totalChars += contentText.length;
      turns.push({
        sessionId: String(r.session_id),
        seq: Number(r.seq),
        recordId: String(r.record_id),
        role: String(r.role),
        createdAt: Number(r.created_at),
        toolNames: String(r.tool_names ?? ''),
        contentText,
      });
    }
    return { turns, truncated };
  }

  /** 在独立只读连接与四重安全守卫下执行受控 SQL 查询。 */
  queryReadOnlySql(rawSql: string): {
    readonly rows: Record<string, unknown>[];
    readonly truncated: boolean;
  } {
    const verdict = validateReadOnlyMemorySql(rawSql);
    if (!verdict.ok) {
      void this.eventLogger
        ?.recordAudit({
          level: 'warn',
          domain: 'host.memory.index',
          event: 'memory.sql_blocked',
          sessionId: 'memory',
          fields: { reason: verdict.reason },
        })
        .catch(() => {});
      throw new Error(`MEMORY_SQL_BLOCKED: ${verdict.reason}`);
    }
    this.sync();
    const mod = loadBuiltinSqlite();
    if (!mod)
      throw new Error('SQLITE_UNAVAILABLE: current Node runtime does not expose node:sqlite');
    const ro = new mod.DatabaseSync(this.dbPath, { readOnly: true });
    try {
      ro.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500; PRAGMA temp_store = MEMORY;');
      const rawRows = ro.prepare(verdict.boundedSql).all();
      return clampSqlRows(rawRows);
    } finally {
      ro.close();
    }
  }
}
