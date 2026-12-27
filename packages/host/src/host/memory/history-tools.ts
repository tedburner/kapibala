/**
 * @fileoverview 基于 Bitter Lesson 范式的四个闭环只读历史与记忆检索工具。
 *
 * 全部归类 `fs:read` 只读权限，在 Auto 与 Plan Mode 下均可直接放行。
 */

import { type Tool, ToolError, defineTool } from '@kiturone/kapibala';
import type { SqliteMemoryIndex } from './sqlite-index.js';

/** 为指定项目的 `SqliteMemoryIndex` 创建 4 个只读闭环检索工具。 */
export function createHistoryMemoryTools(index: SqliteMemoryIndex): Tool[] {
  const historyList = defineTool({
    name: 'history_list',
    description:
      'List past sessions in this project with session IDs, titles, git branches, timestamps, and turn counts.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum sessions to return (1-100, default 30).' },
        branch: { type: 'string', description: 'Optional git branch filter.' },
        includeArchived: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:read'], dangerous: false },
    async execute(input, context) {
      return {
        sessions: await index.background(
          'listSessions',
          [
            {
              limit: typeof input.limit === 'number' ? input.limit : undefined,
              branch: typeof input.branch === 'string' ? input.branch : undefined,
              includeArchived: input.includeArchived === true,
            },
          ],
          context.signal,
        ),
      };
    },
  });

  const historySearch = defineTool({
    name: 'history_search',
    description:
      'Search (FTS5 when available, otherwise literal text) across past session turns and project memory notes, returning ranked snippets with session IDs and sequence numbers.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to search.' },
        limit: { type: 'number', description: 'Maximum hits (1-50, default 15).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:read'], dangerous: false },
    async execute(input, context) {
      const query = typeof input.query === 'string' ? input.query.trim() : '';
      if (!query) throw new ToolError('history_search requires a non-empty query.');
      return {
        hits: await index.background(
          'search',
          [query, typeof input.limit === 'number' ? input.limit : 15],
          context.signal,
        ),
      };
    },
  });

  const historyRead = defineTool({
    name: 'history_read',
    description:
      'Read a verbatim bounded window of turns (fromSeq..toSeq) from a specific past session to inspect exact historical context.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        fromSeq: { type: 'number', description: '1-indexed starting turn sequence (default 1).' },
        toSeq: { type: 'number', description: '1-indexed ending turn sequence (default 20).' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:read'], dangerous: false },
    async execute(input, context) {
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      if (!sessionId) throw new ToolError('history_read requires sessionId.');
      return index.background(
        'readTurns',
        [
          sessionId,
          typeof input.fromSeq === 'number' ? input.fromSeq : 1,
          typeof input.toSeq === 'number' ? input.toSeq : 20,
        ],
        context.signal,
      );
    },
  });

  const historyQuery = defineTool({
    name: 'history_query',
    description:
      'Run a read-only SELECT SQL query over derived history tables (sessions, turns, turns_fts, memory_notes, memory_notes_fts). Capped at 100 rows / 32 KiB.',
    parameters: {
      type: 'object',
      properties: {
        sql: {
          type: 'string',
          description: 'Single read-only SELECT or WITH ... SELECT statement.',
        },
      },
      required: ['sql'],
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:read'], dangerous: false },
    async execute(input, context) {
      const sql = typeof input.sql === 'string' ? input.sql : '';
      return index.queryReadOnlySql(sql, context.signal);
    },
  });

  return [historyList, historySearch, historyRead, ...(index.isAvailable() ? [historyQuery] : [])];
}
