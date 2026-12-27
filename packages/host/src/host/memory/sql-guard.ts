/**
 * @fileoverview `history_query` 只读 SQL 词法与结构守卫。
 *
 * 设计取舍：
 * - 与独立 `readOnly: true` + `PRAGMA query_only = ON` 连接形成纵深双层防线；
 * - 拒绝多语句、写操作、`ATTACH`/`PRAGMA`/`load_extension` 与白名单外系统表访问；
 * - 强制有界结果裁剪（最多 100 行、32 KiB UTF-8），防止大表查询撑爆模型上下文。
 */

/** 允许在 `history_query` 中查询的只读派生表/虚拟表白名单。 */
export const ALLOWED_MEMORY_SQL_TABLES: ReadonlySet<string> = new Set([
  'sessions',
  'turns',
  'turns_fts',
  'memory_notes',
  'memory_notes_fts',
]);

/** 单次只读 SQL 返回最大行数。 */
export const MAX_SQL_RESULT_ROWS = 100;
/** 单次只读 SQL 返回最大 UTF-8 字节数（32 KiB）。 */
export const MAX_SQL_RESULT_BYTES = 32 * 1024;

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|drop|alter|create|replace|pragma|attach|detach|vacuum|reindex|trigger|load_extension|sqlite_master|sqlite_schema|sqlite_temp_master)\b/i;

/** SQL 守卫校验结果。 */
export type SqlGuardVerdict =
  | { readonly ok: true; readonly normalizedSql: string }
  | { readonly ok: false; readonly reason: string };

/** 剥离 SQL 行注释与块注释，同时保留单引号字符串内的字面量结构以便检测多语句。 */
function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
}

/** 去除单引号/双引号字面量后的骨架，用于检测分号多语句与禁用关键字。 */
function stripStringLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''").replace(/"(?:""|[^"])*"/g, '""');
}

/**
 * 校验只读 SQL 是否满足安全白名单约束。
 * 失败时返回结构化 `reason` 供调用方审计 `memory.sql_blocked`。
 */
export function validateReadOnlyMemorySql(rawSql: string): SqlGuardVerdict {
  const trimmed = stripSqlComments(rawSql);
  if (!trimmed) return { ok: false, reason: 'empty_sql' };
  if (trimmed.length > 4_000) return { ok: false, reason: 'sql_too_long' };

  // 允许末尾单个可选分号，禁止任何中间分号构成多语句。
  const withoutTrailingSemicolon = trimmed.replace(/;\s*$/, '').trim();
  const skeleton = stripStringLiterals(withoutTrailingSemicolon);
  if (skeleton.includes(';')) {
    return { ok: false, reason: 'multi_statement_forbidden' };
  }
  if (!/^(select|with)\b/i.test(skeleton)) {
    return { ok: false, reason: 'select_only_required' };
  }
  if (FORBIDDEN_KEYWORDS.test(skeleton)) {
    return { ok: false, reason: 'forbidden_keyword' };
  }

  // 检查 FROM / JOIN 后的物理表引用（CTE 名称豁免）。
  const cteNames = new Set<string>();
  for (const match of skeleton.matchAll(/\b(?:with|,)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+as\s*\(/gi)) {
    if (match[1]) cteNames.add(match[1].toLowerCase());
  }
  for (const match of skeleton.matchAll(/\b(?:from|join)\s+([a-zA-Z_][a-zA-Z0-9_]*)/gi)) {
    const table = match[1]?.toLowerCase();
    if (!table) continue;
    if (cteNames.has(table)) continue;
    if (!ALLOWED_MEMORY_SQL_TABLES.has(table)) {
      return { ok: false, reason: `table_not_allowed:${table}` };
    }
  }

  return { ok: true, normalizedSql: withoutTrailingSemicolon };
}

/** 将查询结果裁剪到行数与字节上限内，返回可安全回传模型的结构化结果。 */
export function clampSqlRows(rows: readonly Record<string, unknown>[]): {
  readonly rows: Record<string, unknown>[];
  readonly truncated: boolean;
} {
  const limited = rows.slice(0, MAX_SQL_RESULT_ROWS);
  let truncated = rows.length > MAX_SQL_RESULT_ROWS;
  const accepted: Record<string, unknown>[] = [];
  let bytes = 2;
  for (const row of limited) {
    const serialized = JSON.stringify(row);
    const rowBytes = Buffer.byteLength(serialized, 'utf8') + 1;
    if (bytes + rowBytes > MAX_SQL_RESULT_BYTES) {
      truncated = true;
      break;
    }
    accepted.push(row);
    bytes += rowBytes;
  }
  return { rows: accepted, truncated };
}
