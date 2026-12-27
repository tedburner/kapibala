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
