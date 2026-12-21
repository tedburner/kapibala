import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TimelineItem } from '@kiturone/kapibala-protocol/remote';

/** 单会话持久化恢复记录。 */
export interface PersistedTimelineSession {
  readonly sessionId: string;
  readonly epoch: number;
  readonly headSeq: number;
  readonly baseSeq: number;
  readonly evicted: boolean;
  readonly lastAccessAt: number;
  readonly items: TimelineItem[];
  readonly itemBytes: number[];
  readonly approxBytes: number;
}

/**
 * 基于 `node:sqlite` WAL 的 Timeline 底层事务持久化封装。
 *
 * 设计取舍：独立封装 SQLite 建表、单事务增量提交、淘汰与恢复逻辑，
 *   让 `TimelineStore` 专注于内存 O(1) 索引与确定性分页，同时保持单文件体积紧凑。
 */
export class TimelineSqlitePersistence {
  private db: DatabaseSync | null = null;

  constructor(persistDir: string) {
    fs.mkdirSync(persistDir, { recursive: true });
    const db = new DatabaseSync(path.join(persistDir, 'timeline.sqlite'));
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS timeline_sessions (
        session_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        head_seq INTEGER NOT NULL,
        base_seq INTEGER NOT NULL,
        evicted INTEGER NOT NULL DEFAULT 0,
        last_access_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS timeline_items (
        session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
    `);
    this.db = db;
  }

  /** 关闭底层 SQLite 连接，释放文件句柄。 */
  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // 忽略重复关闭
    }
    this.db = null;
  }

  /** 在单个 `BEGIN IMMEDIATE` 事务中写入增量行、删除已淘汰旧行并同步冷会话淘汰状态。 */
  commitBatch(input: {
    readonly sessionId: string;
    readonly epoch: number;
    readonly headSeq: number;
    readonly baseSeq: number;
    readonly epochReset: boolean;
    readonly evicted: boolean;
    readonly evictCount: number;
    readonly now: number;
    readonly items: readonly TimelineItem[];
    readonly itemJson: readonly string[];
    readonly itemBytes: readonly number[];
    readonly victims: ReadonlyArray<{
      readonly sessionId: string;
      readonly epoch: number;
      readonly headSeq: number;
      readonly lastAccessAt: number;
    }>;
  }): void {
    const db = this.db;
    if (!db) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (input.epochReset) {
        db.prepare('DELETE FROM timeline_items WHERE session_id = ?').run(input.sessionId);
      }
      const insertItem = db.prepare(
        'INSERT OR REPLACE INTO timeline_items (session_id, epoch, seq, bytes, json) VALUES (?, ?, ?, ?, ?)',
      );
      for (let i = 0; i < input.items.length; i++) {
        const item = input.items[i]!;
        if (item.seq <= input.baseSeq) continue;
        insertItem.run(
          input.sessionId,
          input.epoch,
          item.seq,
          input.itemBytes[i]!,
          input.itemJson[i]!,
        );
      }
      if (input.evictCount > 0 && !input.epochReset) {
        db.prepare('DELETE FROM timeline_items WHERE session_id = ? AND seq <= ?').run(
          input.sessionId,
          input.baseSeq,
        );
      }
      this.upsertSession(
        input.sessionId,
        input.epoch,
        input.headSeq,
        input.baseSeq,
        input.evicted,
        input.now,
      );
      for (const victim of input.victims) {
        db.prepare('DELETE FROM timeline_items WHERE session_id = ?').run(victim.sessionId);
        this.upsertSession(
          victim.sessionId,
          victim.epoch,
          victim.headSeq,
          victim.headSeq,
          true,
          victim.lastAccessAt,
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 忽略回滚二次异常
      }
      throw err;
    }
  }

  /** 换代时在单事务内清空旧代条目并写入新代基线。 */
  bumpEpoch(sessionId: string, nextEpoch: number, now: number): void {
    const db = this.db;
    if (!db) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM timeline_items WHERE session_id = ?').run(sessionId);
      this.upsertSession(sessionId, nextEpoch, 0, 0, false, now);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 忽略回滚二次异常
      }
      throw err;
    }
  }

  /** 启动时按会话顺序恢复所有未损坏的持久化基线与增量。 */
  loadAll(fallbackNow: number): PersistedTimelineSession[] {
    const db = this.db;
    if (!db) return [];
    const sessionRows = db
      .prepare(
        'SELECT session_id, epoch, head_seq, base_seq, evicted, last_access_at FROM timeline_sessions',
      )
      .all() as Array<{
      session_id: string;
      epoch: number;
      head_seq: number;
      base_seq: number;
      evicted: number;
      last_access_at: number;
    }>;
    const selectItems = db.prepare(
      'SELECT bytes, json FROM timeline_items WHERE session_id = ? AND epoch = ? ORDER BY seq ASC',
    );
    const out: PersistedTimelineSession[] = [];
    for (const row of sessionRows) {
      try {
        const rawItems = selectItems.all(row.session_id, row.epoch) as Array<{
          bytes: number;
          json: string;
        }>;
        const items: TimelineItem[] = [];
        const itemBytes: number[] = [];
        let approxBytes = 0;
        for (const r of rawItems) {
          items.push(JSON.parse(r.json) as TimelineItem);
          itemBytes.push(r.bytes);
          approxBytes += r.bytes;
        }
        out.push({
          sessionId: row.session_id,
          epoch: row.epoch,
          headSeq: row.head_seq,
          baseSeq: row.base_seq,
          evicted: row.evicted === 1 || (row.head_seq > 0 && items.length === 0),
          items,
          itemBytes,
          approxBytes,
          lastAccessAt: row.last_access_at || fallbackNow,
        });
      } catch {
        // 损坏单会话记录不阻断其他会话恢复
      }
    }
    return out;
  }

  private upsertSession(
    sessionId: string,
    epoch: number,
    headSeq: number,
    baseSeq: number,
    evicted: boolean,
    lastAccessAt: number,
  ): void {
    this.db
      ?.prepare(
        `INSERT INTO timeline_sessions (session_id, epoch, head_seq, base_seq, evicted, last_access_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           epoch = excluded.epoch,
           head_seq = excluded.head_seq,
           base_seq = excluded.base_seq,
           evicted = excluded.evicted,
           last_access_at = excluded.last_access_at`,
      )
      .run(sessionId, epoch, headSeq, baseSeq, evicted ? 1 : 0, lastAccessAt);
  }
}
