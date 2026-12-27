/**
 * @fileoverview `history_query` 只读 SQL 词法与结构守卫。
 *
 * 设计取舍：
 * - 与独立 `readOnly: true` + `PRAGMA query_only = ON` 连接形成纵深双层防线；
 * - 拒绝多语句、写操作、`ATTACH`/`PRAGMA`/`load_extension` 与白名单外系统表访问（含双引号/方括号/反引号包裹及逗号隐式连接）；
 * - 限制单条查询表引用总数 ≤ 2 防止多表笛卡尔积卡死主线程，并强制顶层有界输出（最多 100 行、32 KiB UTF-8）。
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
/** 单条查询允许引用的物理表上限（防止三表笛卡尔积 DoS）。 */
const MAX_TABLE_REFERENCES = 2;

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|drop|alter|create|replace|pragma|attach|detach|vacuum|reindex|trigger|load_extension|sqlite_master|sqlite_schema|sqlite_temp_master)\b/i;

/** SQL 守卫校验结果。 */
export type SqlGuardVerdict =
  | { readonly ok: true; readonly normalizedSql: string; readonly boundedSql: string }
  | { readonly ok: false; readonly reason: string };

/** 剥离 SQL 行注释与块注释。 */
function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
}

/** 仅剥离单引号字符串字面量（保留双引号/方括号/反引号标识符以便表名白名单校验）。 */
function stripSingleQuotedLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

/** 去掉 SQL 标识符外层引号（`"t"` / `` `t` `` / `[t]`），返回小写表名。 */
function unquoteIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return trimmed.slice(1, -1).toLowerCase();
  }
  return trimmed.toLowerCase();
}

/** 提取 FROM / JOIN 子句（含逗号隐式连接）引用的全部表标识符。 */
function extractReferencedTables(skeleton: string): string[] {
  const tables: string[] = [];
  const ident = `(?:(?:"[^"]+")|(?:\`[^\`]+\`)|(?:\\[[^\\]]+\\])|(?:[a-zA-Z_][a-zA-Z0-9_]*))`;
  // 1. 显式 JOIN 后的表名（跳过子查询 `JOIN (`）
  const joinRe = new RegExp(`\\bjoin\\s+(${ident})(?!\\s*\\()`, 'gi');
  for (const m of skeleton.matchAll(joinRe)) {
    if (m[1]) tables.push(unquoteIdentifier(m[1]));
  }
  // 2. FROM 子句（支持逗号隐式连接：`FROM a AS x, b AS y`），直到下一个 SQL 子句关键字或右括号
  const fromRe =
    /\bfrom\s+([\s\S]+?)(?=\b(?:where|group|order|limit|having|union|intersect|except|join|inner|left|right|cross|natural|on)\b|\)|$)/gi;
  const firstIdentRe = new RegExp(`^(${ident})(?!\\s*\\()`, 'i');
  for (const m of skeleton.matchAll(fromRe)) {
    const clause = m[1]?.trim();
    if (!clause || clause.startsWith('(')) continue;
    for (const part of clause.split(',')) {
      const target = firstIdentRe.exec(part.trim());
      if (target?.[1]) tables.push(unquoteIdentifier(target[1]));
    }
  }
  return tables;
}

/**
 * 校验只读 SQL 是否满足安全白名单约束，并包裹顶层 `LIMIT` 防止引擎层扫描过多行。
 * 失败时返回结构化 `reason` 供调用方审计 `memory.sql_blocked`。
 */
export function validateReadOnlyMemorySql(rawSql: string): SqlGuardVerdict {
  const trimmed = stripSqlComments(rawSql);
  if (!trimmed) return { ok: false, reason: 'empty_sql' };
  if (trimmed.length > 4_000) return { ok: false, reason: 'sql_too_long' };

  const withoutTrailingSemicolon = trimmed.replace(/;\s*$/, '').trim();
  const skeleton = stripSingleQuotedLiterals(withoutTrailingSemicolon);
  if (skeleton.includes(';')) {
    return { ok: false, reason: 'multi_statement_forbidden' };
  }
  if (!/^(select|with)\b/i.test(skeleton)) {
    return { ok: false, reason: 'select_only_required' };
  }
  if (FORBIDDEN_KEYWORDS.test(skeleton)) {
    return { ok: false, reason: 'forbidden_keyword' };
  }
  if (/\bcross\s+join\b/i.test(skeleton)) {
    return { ok: false, reason: 'cross_join_forbidden' };
  }

  const cteNames = new Set<string>();
  for (const match of skeleton.matchAll(/\b(?:with|,)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+as\s*\(/gi)) {
    if (match[1]) cteNames.add(match[1].toLowerCase());
  }
  const referencedTables = extractReferencedTables(skeleton);
  let physicalTableCount = 0;
  for (const table of referencedTables) {
    if (cteNames.has(table)) continue;
    if (!ALLOWED_MEMORY_SQL_TABLES.has(table)) {
      return { ok: false, reason: `table_not_allowed:${table}` };
    }
    physicalTableCount++;
  }
  if (physicalTableCount > MAX_TABLE_REFERENCES) {
    return { ok: false, reason: 'too_many_tables' };
  }

  const boundedSql = `SELECT * FROM (${withoutTrailingSemicolon}) LIMIT ${MAX_SQL_RESULT_ROWS + 1}`;
  return { ok: true, normalizedSql: withoutTrailingSemicolon, boundedSql };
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
