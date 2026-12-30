import type {
  IndexedSearchHit,
  IndexedSessionSummary,
  IndexedTurnRecord,
  SqliteMemoryIndexStats,
} from './index-types.js';
export type {
  IndexedSessionSummary,
  IndexedSearchHit,
  IndexedTurnRecord,
  SqliteMemoryIndexStats,
} from './index-types.js';
import { historyId, parseHistory, textHistory } from './history-source.js';
import { runSql } from './sql-runner.js';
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
import { validateReadOnlyMemorySql } from './sql-guard.js';
import {
  MEMORY_INDEX_SCHEMA_SQL,
  type NodeSqliteDatabase,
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

/** 基于 `node:sqlite` + FTS5 的项目级派生历史与记忆索引。 */
export class SqliteMemoryIndex {
  readonly projectKey: string;
  readonly dbPath: string;
  readonly sessionsDir: string;
  readonly memoryDir: string;
  private readonly eventLogger?: EventLogger;
  private db: NodeSqliteDatabase | null = null;

  private readonly source: Pick<
    SqliteMemoryIndexOptions,
    'workspaceRoot' | 'homeDirectory' | 'projectRootMode'
  >;
  /** 发布包在独立线程扫描派生数据，源码环境直接运行以便检查相同的解析和事务逻辑。 */
  async background<K extends 'listSessions' | 'search' | 'readTurns' | 'sync' | 'rebuild'>(
    method: K,
    args: Parameters<SqliteMemoryIndex[K]>,
    signal?: AbortSignal,
  ): Promise<ReturnType<SqliteMemoryIndex[K]>> {
    signal?.throwIfAborted();
    if (import.meta.url.endsWith('.ts')) return Reflect.apply(this[method], this, args);
    const { runIndexWorker } = await import('./index-worker.js');
    const result = await runIndexWorker(this.source, method, args, signal);
    if (method === 'rebuild')
      this.recordRebuild(result.value as SqliteMemoryIndexStats, result.duration);
    return result.value as ReturnType<SqliteMemoryIndex[K]>;
  }
  constructor(options: SqliteMemoryIndexOptions) {
    this.source = {
      workspaceRoot: options.workspaceRoot,
      homeDirectory: options.homeDirectory,
      projectRootMode: options.projectRootMode,
    };
    const project = resolveSessionProject(
      options.workspaceRoot,
      options.projectRootMode ?? 'exact',
    );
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
    try {
      db.exec('PRAGMA busy_timeout = 2000');
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      db.exec(MEMORY_INDEX_SCHEMA_SQL);
    } catch (error) {
      db.close();
      throw error;
    }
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
  sync(rebuild = false): SqliteMemoryIndexStats {
    if (!this.isAvailable()) {
      return { available: false, dbPath: this.dbPath, sessionCount: 0, turnCount: 0, noteCount: 0 };
    }
    const db = this.ensureDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (rebuild || db.prepare('PRAGMA user_version').get()?.user_version !== 2) {
        db.exec(
          'DELETE FROM turns_fts; DELETE FROM turns; DELETE FROM sessions; DELETE FROM sync_watermarks; DELETE FROM memory_notes; DELETE FROM memory_notes_fts; PRAGMA user_version=2;',
        );
      }
      this.syncSessionFiles(db);
      this.syncMemoryNotes(db);
      const stats = this.stats();
      db.exec('COMMIT');
      return stats;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  /** 事务内重建，避免删除仍由其他窗口读取的数据库和 WAL。 */
  rebuild(): SqliteMemoryIndexStats {
    const startedAt = Date.now();
    const stats = this.sync(true);
    this.recordRebuild(stats, Date.now() - startedAt);
    return stats;
  }
  private recordRebuild(stats: SqliteMemoryIndexStats, durationMs: number) {
    void this.eventLogger
      ?.recordAudit({
        level: 'info',
        domain: 'host.memory.index',
        event: 'memory.index_rebuilt',
        sessionId: 'memory',
        fields: {
          sessionsIndexed: stats.sessionCount,
          turnsIndexed: stats.turnCount,
          durationMs,
        },
      })
      .catch(() => {});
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

    const files = new Set(entries);
    for (const row of db
      .prepare("SELECT source_path FROM sync_watermarks WHERE source_path LIKE '%.jsonl'")
      .all()) {
      const file = String(row.source_path);
      if (files.has(file)) continue;
      const id = historyId(file);
      delTurnsFts.run(id);
      delTurns.run(id);
      db.prepare('DELETE FROM sessions WHERE session_id=?').run(id);
      db.prepare('DELETE FROM sync_watermarks WHERE source_path=?').run(file);
    }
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
      const parsed = parseHistory(fs.readFileSync(fullPath, 'utf8'), historyId(file), mtimeMs);
      if (!parsed) continue;
      const { sessionId, title, branch, createdAt, updatedAt, archived, turns } = parsed;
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
    const notes = new Set(files);
    const del = (file: string) => {
      db.prepare('DELETE FROM memory_notes_fts WHERE path=?').run(file);
      db.prepare('DELETE FROM memory_notes WHERE path=?').run(file);
    };
    for (const row of db.prepare('SELECT path FROM memory_notes').all())
      if (!notes.has(String(row.path))) del(String(row.path));
    for (const file of files) {
      const target = path.join(this.memoryDir, file);
      const stat = fs.lstatSync(target);
      if (!stat.isFile()) {
        del(file);
        continue;
      }
      const old = db
        .prepare('SELECT updated_at,byte_size FROM memory_notes WHERE path=?')
        .get(file);
      if (old?.updated_at === stat.mtimeMs && old.byte_size === stat.size) continue;
      del(file);
      const text = redactCommonSecrets(fs.readFileSync(target, 'utf8')).slice(0, 64000);
      db.prepare('INSERT INTO memory_notes VALUES (?,?,?,?)').run(
        file,
        stat.mtimeMs,
        stat.size,
        text,
      );
      db.prepare('INSERT INTO memory_notes_fts(path,content_text) VALUES (?,?)').run(file, text);
    }
  }
  /** 文本模式保留列表、原文和检索能力，SQL 明确提示不可用。 */
  private fallback() {
    return textHistory(this.sessionsDir);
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
    const limit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 30)));
    if (!this.isAvailable())
      return this.fallback()
        .filter(
          (r) =>
            (options?.includeArchived || !r.archived) &&
            (!options?.branch || r.branch === options.branch),
        )
        .slice(0, limit)
        .map(({ turns, archived, ...s }) => ({
          ...s,
          source: 'native',
          turnCount: turns.length,
          archived: !!archived,
        }));
    this.sync();
    const db = this.ensureDb();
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
    const cap = Math.max(1, Math.min(50, Math.trunc(limit)));
    if (!this.isAvailable()) {
      const hits: IndexedSearchHit[] = [];
      for (const session of this.fallback())
        for (const turn of session.turns) {
          const pos = turn.contentText.toLowerCase().indexOf(query.toLowerCase());
          if (pos >= 0)
            hits.push({
              kind: 'turn',
              sessionId: session.sessionId,
              seq: turn.seq,
              recordId: turn.recordId,
              role: turn.role,
              createdAt: turn.createdAt,
              snippet: turn.contentText.slice(Math.max(0, pos - 80), pos + 100),
              rank: 0,
            });
          if (hits.length === cap) return hits;
        }
      if (fs.existsSync(this.memoryDir))
        for (const file of fs.readdirSync(this.memoryDir)) {
          const target = path.join(this.memoryDir, file);
          if (!file.endsWith('.md') || !fs.lstatSync(target).isFile()) continue;
          const text = redactCommonSecrets(fs.readFileSync(target, 'utf8'));
          const pos = text.toLowerCase().indexOf(query.toLowerCase());
          if (pos >= 0)
            hits.push({
              kind: 'memory_note',
              notePath: file,
              createdAt: fs.statSync(target).mtimeMs,
              snippet: text.slice(Math.max(0, pos - 80), pos + 100),
              rank: 0,
            });
          if (hits.length === cap) break;
        }
      return hits;
    }
    const db = this.ensureDb();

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

    // unicode61 将连续汉字视作一个词，补搜字面子串并按原记录去重。
    if (/\p{Script=Han}/u.test(query) && turnHits.length + noteHits.length < cap) {
      for (const r of db
        .prepare(
          'SELECT session_id,seq,record_id,role,created_at,substr(content_text,max(1,instr(content_text,?)-80),200) AS excerpt FROM turns WHERE instr(content_text,?)>0 ORDER BY id DESC LIMIT ?',
        )
        .all(query, query, cap)) {
        if (!turnHits.some((h) => h.recordId === r.record_id))
          turnHits.push({
            kind: 'turn',
            sessionId: String(r.session_id),
            seq: Number(r.seq),
            recordId: String(r.record_id),
            role: String(r.role),
            createdAt: Number(r.created_at),
            snippet: String(r.excerpt),
            rank: 0,
          });
      }
      for (const r of db
        .prepare(
          'SELECT path,updated_at,substr(content_text,max(1,instr(content_text,?)-80),200) AS excerpt FROM memory_notes WHERE instr(content_text,?)>0 LIMIT ?',
        )
        .all(query, query, cap)) {
        if (!noteHits.some((h) => h.notePath === r.path))
          noteHits.push({
            kind: 'memory_note',
            notePath: String(r.path),
            createdAt: Number(r.updated_at),
            snippet: String(r.excerpt),
            rank: 0,
          });
      }
    }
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
    const start = Math.max(1, Math.trunc(fromSeq));
    const end = Math.max(start, Math.min(start + 100, Math.trunc(toSeq)));
    if (!this.isAvailable()) {
      const turns: IndexedTurnRecord[] = [];
      let size = 0;
      for (const t of this.fallback().find((s) => s.sessionId === sessionId)?.turns ?? []) {
        if (t.seq < start || t.seq > end) continue;
        size += t.contentText.length;
        if (size > 24000) return { turns, truncated: true };
        turns.push({ ...t, sessionId });
      }
      return { turns, truncated: false };
    }
    const rows = this.ensureDb()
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
  async queryReadOnlySql(rawSql: string, signal?: AbortSignal) {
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
    await this.background('sync', [], signal);
    if (!this.isAvailable()) throw new Error('SQLITE_UNAVAILABLE: 请改用 history_search 文本检索');
    try {
      const result = await runSql(this.dbPath, verdict.boundedSql, signal);
      if (result.truncated) await this.sqlAudit('truncated');
      return result;
    } catch (e) {
      await this.sqlAudit('query_interrupted');
      throw e;
    }
  }
  private async sqlAudit(reason: string) {
    await this.eventLogger
      ?.recordAudit({
        level: 'warn',
        domain: 'host.memory.index',
        event: 'memory.sql_blocked',
        sessionId: 'memory',
        fields: { reason },
      })
      .catch(() => {});
  }
}
