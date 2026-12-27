/**
 * @fileoverview SQLite 派生记忆索引库的建表 DDL、`node:sqlite` 运行时探测与脱敏文本提取辅助函数。
 */

import { createRequire } from 'node:module';
import { redactCommonSecrets } from '../redaction.js';

/** `node:sqlite` 最小语句接口。 */
export interface NodeSqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

/** `node:sqlite` 最小数据库连接接口。 */
export interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

/** `node:sqlite` 运行时模块形态。 */
export interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDatabase;
}

const require = createRequire(import.meta.url);
let cachedSqliteModule: NodeSqliteModule | null | undefined;

/** 运行时探测内置 `node:sqlite` 是否可用（Electron 45 / Node 22+ 返回模块，Node 20 返回 null）。 */
export function loadBuiltinSqlite(): NodeSqliteModule | null {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = require('node:sqlite') as NodeSqliteModule;
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

/** 派生 SQLite 索引库的完整建表与 FTS5 虚拟表 DDL。 */
export const MEMORY_INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync_watermarks (
  source_path TEXT PRIMARY KEY,
  mtime_ms INTEGER NOT NULL,
  byte_size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  branch TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  turn_count INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  record_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  tool_names TEXT NOT NULL,
  content_text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  content_text,
  tool_names,
  content='turns',
  content_rowid='id',
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS memory_notes (
  path TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  content_text TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts USING fts5(
  path,
  content_text,
  tokenize='unicode61'
);
`;

/** 从 JSONL 原始消息记录提取纯文本与工具名，入库前强制经脱敏器清洗。 */
export function extractTurnText(record: Record<string, unknown>): {
  text: string;
  toolNames: string;
} {
  const parts: string[] = [];
  const tools: string[] = [];
  const content = record.content;
  if (typeof content === 'string') {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'tool_use' && typeof b.name === 'string') tools.push(b.name);
      else if (b.type === 'tool_result' && typeof b.content === 'string') {
        parts.push(b.content.slice(0, 2000));
      }
    }
  }
  if (typeof record.text === 'string') parts.push(record.text);
  const raw = parts.join('\n').trim();
  const redacted = redactCommonSecrets(raw).slice(0, 16_000);
  return { text: redacted, toolNames: [...new Set(tools)].join(',') };
}

/** 将自由搜索词规范化为安全 FTS5 MATCH 表达式，避免特殊符号触发语法异常。 */
export function toSafeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^():-]/g, '').trim())
    .filter(Boolean)
    .slice(0, 12);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' ');
}
