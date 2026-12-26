/**
 * @fileoverview GTD 多代理分诊独立稀疏账本（`~/.kapibala/gtd-ledger.json`）。
 *
 * 设计取舍（借鉴 PiDeck `GtdLedger`）：
 * - 仅持久化人类分诊意图时间戳（`settledAt` / `viewedAt` / `snoozeUntil`），不存桶名、不改写任何原生会话 JSONL；
 * - 加载时逐条消毒非有限/非正时间戳，写入走同目录临时文件 + 原子 `rename`，条数上限 5,000 按最旧水位淘汰。
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';

/** 单账本最大保留会话水位条目数。 */
export const MAX_GTD_LEDGER_ENTRIES = 5_000;

/** 单个会话的 GTD 稀疏水位条目。 */
export interface HostGtdLedgerEntry {
  readonly settledAt?: number;
  readonly viewedAt?: number;
  readonly snoozeUntil?: number;
}

/** 落盘的 GTD 稀疏账本快照。 */
export interface HostGtdLedgerSnapshot {
  readonly version: 1;
  readonly sessions: Readonly<Record<string, HostGtdLedgerEntry>>;
}

/** 单会话局部更新载荷（传 `null` 表示清除对应字段）。 */
export interface HostGtdLedgerPatch {
  readonly settledAt?: number | null;
  readonly viewedAt?: number | null;
  readonly snoozeUntil?: number | null;
}

function toValidTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function sanitizeEntry(raw: unknown): HostGtdLedgerEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const settledAt = toValidTimestamp(obj.settledAt);
  const viewedAt = toValidTimestamp(obj.viewedAt);
  const snoozeUntil = toValidTimestamp(obj.snoozeUntil);
  if (settledAt === undefined && viewedAt === undefined && snoozeUntil === undefined) {
    return undefined;
  }
  return {
    ...(settledAt !== undefined ? { settledAt } : {}),
    ...(viewedAt !== undefined ? { viewedAt } : {}),
    ...(snoozeUntil !== undefined ? { snoozeUntil } : {}),
  };
}

function latestTimestampOf(entry: HostGtdLedgerEntry): number {
  return Math.max(entry.settledAt ?? 0, entry.viewedAt ?? 0, entry.snoozeUntil ?? 0);
}

/**
 * 宿主级 GTD 稀疏账本服务：提供原子读写、字段消毒与容量上限淘汰。
 */
export class GtdLedgerService {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private readonly logger?: EventLogger;

  constructor(options?: {
    readonly homeDir?: string;
    readonly maxEntries?: number;
    readonly logger?: EventLogger;
  }) {
    const homeDir = options?.homeDir ?? os.homedir();
    this.filePath = path.join(homeDir, '.kapibala', 'gtd-ledger.json');
    this.maxEntries = Math.max(10, options?.maxEntries ?? MAX_GTD_LEDGER_ENTRIES);
    this.logger = options?.logger;
  }

  /** 读取并消毒当前 GTD 账本；文件不存在或损坏时安全回退空账本。 */
  getState(): HostGtdLedgerSnapshot {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { version: 1, sessions: {} };
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as {
        readonly sessions?: Record<string, unknown>;
      };
      const sessions: Record<string, HostGtdLedgerEntry> = {};
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.sessions &&
        typeof parsed.sessions === 'object'
      ) {
        for (const [sessionId, raw] of Object.entries(parsed.sessions)) {
          if (!sessionId.trim()) continue;
          const clean = sanitizeEntry(raw);
          if (clean) sessions[sessionId] = clean;
        }
      }
      return { version: 1, sessions };
    } catch {
      return { version: 1, sessions: {} };
    }
  }

  /**
   * 原子更新单个会话的水位线字段并返回最新条目；所有字段均被清除时删除该会话键。
   */
  patchSession(sessionId: string, patch: HostGtdLedgerPatch): HostGtdLedgerEntry | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const current = this.getState();
    const nextSessions: Record<string, HostGtdLedgerEntry> = { ...current.sessions };
    const prev = nextSessions[id] ?? {};

    const nextSettled =
      patch.settledAt === null
        ? undefined
        : patch.settledAt !== undefined
          ? toValidTimestamp(patch.settledAt)
          : prev.settledAt;
    const nextViewed =
      patch.viewedAt === null
        ? undefined
        : patch.viewedAt !== undefined
          ? toValidTimestamp(patch.viewedAt)
          : prev.viewedAt;
    const nextSnooze =
      patch.snoozeUntil === null
        ? undefined
        : patch.snoozeUntil !== undefined
          ? toValidTimestamp(patch.snoozeUntil)
          : prev.snoozeUntil;

    const merged = sanitizeEntry({
      settledAt: nextSettled,
      viewedAt: nextViewed,
      snoozeUntil: nextSnooze,
    });
    if (merged) {
      nextSessions[id] = merged;
    } else {
      delete nextSessions[id];
    }

    const keys = Object.keys(nextSessions);
    if (keys.length > this.maxEntries) {
      keys.sort(
        (a, b) => latestTimestampOf(nextSessions[a]!) - latestTimestampOf(nextSessions[b]!),
      );
      const excess = keys.length - this.maxEntries;
      for (let i = 0; i < excess; i += 1) {
        delete nextSessions[keys[i]!];
      }
    }

    this.writeAtomic({ version: 1, sessions: nextSessions });
    void this.logger
      ?.recordAudit({
        level: 'info',
        domain: 'host.gtd',
        event: 'gtd.session_updated',
        sessionId: id,
        fields: {
          action:
            patch.settledAt !== undefined
              ? patch.settledAt === null
                ? 'undo'
                : 'settle'
              : patch.snoozeUntil !== undefined
                ? 'snooze'
                : 'view',
        },
      })
      .catch(() => {});
    return merged;
  }

  private writeAtomic(snapshot: HostGtdLedgerSnapshot): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      dir,
      `.gtd-ledger.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }
}
