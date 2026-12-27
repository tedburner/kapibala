/**
 * @fileoverview v0.1.19 宿主新增模块统一导出桶（Boards、LSP 主动查询与实时诊断、SQLite 闭环记忆检索）。
 */

export * from './boards/index.js';
export {
  LspDiagnosticsStore,
  MAX_LSP_QUERY_FILES,
  createLspQueryTool,
  resolveSymbolColumn,
  retryOnContentModified,
  type CreateLspQueryToolOptions,
  type FileDiagnosticsEntry,
  type LspLocationMatch,
  type LspSemanticProvider,
  type WorkspaceDiagnosticsView,
} from './lsp/index.js';
export {
  ALLOWED_MEMORY_SQL_TABLES,
  MAX_SQL_RESULT_BYTES,
  MAX_SQL_RESULT_ROWS,
  clampSqlRows,
  validateReadOnlyMemorySql,
  type SqlGuardVerdict,
} from './memory/sql-guard.js';
export {
  SqliteMemoryIndex,
  loadBuiltinSqlite,
  type IndexedSearchHit,
  type IndexedSessionSummary,
  type IndexedTurnRecord,
  type SqliteMemoryIndexOptions,
  type SqliteMemoryIndexStats,
} from './memory/sqlite-index.js';
export { createHistoryMemoryTools } from './memory/history-tools.js';
