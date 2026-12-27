import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHistoryMemoryTools } from '../src/host/memory/history-tools.js';
import { validateReadOnlyMemorySql } from '../src/host/memory/sql-guard.js';
import { SqliteMemoryIndex } from '../src/host/memory/sqlite-index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.19 M4: SQLite + FTS5 闭环记忆检索与四重只读安全锁', () => {
  it('sql-guard 放行合法 SELECT/WITH，硬拦截写语句、多语句、PRAGMA、ATTACH 与未授权表', () => {
    expect(
      validateReadOnlyMemorySql('SELECT session_id, turn_count FROM sessions LIMIT 5').ok,
    ).toBe(true);
    expect(
      validateReadOnlyMemorySql(
        'WITH recent AS (SELECT session_id FROM sessions) SELECT * FROM recent',
      ).ok,
    ).toBe(true);
    expect(validateReadOnlyMemorySql('DELETE FROM sessions').ok).toBe(false);
    expect(validateReadOnlyMemorySql('SELECT * FROM sessions; DROP TABLE turns').ok).toBe(false);
    expect(validateReadOnlyMemorySql('PRAGMA table_info(sessions)').ok).toBe(false);
    expect(validateReadOnlyMemorySql("ATTACH DATABASE '/tmp/x.db' AS x").ok).toBe(false);
    expect(validateReadOnlyMemorySql('SELECT * FROM sync_watermarks').ok).toBe(false);
    // P1 安全加固回归：拦截引号/方括号包裹、逗号隐式连接、CROSS JOIN 与三表笛卡尔积
    expect(validateReadOnlyMemorySql('SELECT * FROM "sync_watermarks"').ok).toBe(false);
    expect(validateReadOnlyMemorySql('SELECT * FROM [sync_watermarks]').ok).toBe(false);
    expect(validateReadOnlyMemorySql('SELECT * FROM `sync_watermarks`').ok).toBe(false);
    expect(validateReadOnlyMemorySql('SELECT * FROM sessions, sync_watermarks').ok).toBe(false);
    expect(validateReadOnlyMemorySql('SELECT * FROM turns CROSS JOIN sessions').ok).toBe(false);
    expect(validateReadOnlyMemorySql('SELECT * FROM turns a, turns b, turns c').ok).toBe(false);
  });

  it('增量同步不可变 JSONL 与 MEMORY.md、脱敏入库、BM25 检索、原样读窗口与只读 SQL 查询', async () => {
    const home = makeTempDir('kpbl-mem-home-');
    const ws = makeTempDir('kpbl-mem-ws-');
    const audit = vi.fn(async () => {});

    const index = new SqliteMemoryIndex({
      homeDirectory: home,
      workspaceRoot: ws,
      eventLogger: { record: async () => {}, recordAudit: audit },
    });

    // 写入模拟不可变会话 JSONL（含故意混入的敏感密钥）与 MEMORY.md
    fs.mkdirSync(index.sessionsDir, { recursive: true });
    fs.mkdirSync(index.memoryDir, { recursive: true });
    const sessionFile = path.join(index.sessionsDir, 'sess-001.jsonl');
    const fakeSecret = ['sk', '1234567890abcdefghij123456'].join('-');
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        title: '修复登录超时问题',
        gitBranch: 'fix/login-timeout',
        createdAt: 1000,
      }),
      JSON.stringify({
        id: 'r1',
        role: 'user',
        createdAt: 1001,
        content: [
          {
            type: 'text',
            text: `把 Blue Bottle 咖啡偏好记一下，token ${fakeSecret}`,
          },
        ],
      }),
      JSON.stringify({
        id: 'r2',
        role: 'assistant',
        createdAt: 1002,
        content: [{ type: 'text', text: '已调整 timeout 为 30s 并验证通过。' }],
      }),
    ];
    fs.writeFileSync(sessionFile, `${lines.join('\n')}\n`, 'utf8');
    fs.writeFileSync(
      path.join(index.memoryDir, 'MEMORY.md'),
      '# 项目偏好\n默认数据库表为 items_g2，价格列为 prc_v2。\n',
      'utf8',
    );

    const tools = createHistoryMemoryTools(index);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = { signal: new AbortController().signal, rootDir: ws };

    const listed = (await byName.get('history_list')!.execute({}, ctx)) as {
      sessions: Array<{ sessionId: string; title: string; turnCount: number }>;
    };
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]?.turnCount).toBe(2);

    const hits = (await byName.get('history_search')!.execute({ query: 'Blue Bottle' }, ctx)) as {
      hits: Array<{ kind: string; sessionId?: string; snippet: string }>;
    };
    expect(hits.hits.length).toBeGreaterThan(0);
    expect(hits.hits[0]?.sessionId).toBe('sess-001');
    // 确认入库已脱敏，不含原始 sk- 密钥
    expect(hits.hits[0]?.snippet).not.toContain(fakeSecret);

    const noteHits = (await byName.get('history_search')!.execute({ query: 'prc_v2' }, ctx)) as {
      hits: Array<{ kind: string; notePath?: string }>;
    };
    expect(noteHits.hits.some((h) => h.kind === 'memory_note' && h.notePath === 'MEMORY.md')).toBe(
      true,
    );

    const window = (await byName
      .get('history_read')!
      .execute({ sessionId: 'sess-001', fromSeq: 1, toSeq: 2 }, ctx)) as {
      turns: Array<{ seq: number; contentText: string }>;
    };
    expect(window.turns).toHaveLength(2);
    expect(window.turns[0]?.contentText).not.toContain(fakeSecret);

    if (!index.isAvailable()) {
      expect(byName.has('history_query')).toBe(false);
      return;
    }
    const sqlRes = (await byName
      .get('history_query')!
      .execute(
        { sql: 'SELECT role, COUNT(*) AS cnt FROM turns GROUP BY role ORDER BY role' },
        ctx,
      )) as { rows: Array<{ role: string; cnt: number }> };
    expect(sqlRes.rows).toEqual([
      { role: 'assistant', cnt: 1 },
      { role: 'user', cnt: 1 },
    ]);

    await expect(
      byName.get('history_query')!.execute({ sql: 'DROP TABLE turns' }, ctx),
    ).rejects.toThrow('MEMORY_SQL_BLOCKED');
    expect(audit).toHaveBeenCalled();

    // 重建索引不丢数据
    const rebuilt = index.rebuild();
    expect(rebuilt.sessionCount).toBe(1);
    expect(rebuilt.turnCount).toBe(2);
    expect(rebuilt.noteCount).toBe(1);
    index.close();
  });
});

it('真实 SessionManager 信封、归档、中文子串、重建与物理删除保持一致', async () => {
  const { SessionManager } = await import('@kiturone/kapibala');
  const opts = { homeDirectory: makeTempDir('mem-home-'), workspaceRoot: makeTempDir('mem-ws-') };
  const manager = new SessionManager(opts);
  const h = await manager.create({ gitBranch: 'feature' });
  const index = new SqliteMemoryIndex(opts);
  const other = new SqliteMemoryIndex(opts);
  try {
    await h.store.append({ role: 'user', content: [{ type: 'text', text: '用户喜欢蓝瓶咖啡' }] });
    const rec = (await h.store.loadState()).records.find((r) => r.type === 'message')!;
    expect(index.listSessions()[0]).toMatchObject({
      sessionId: h.conversationId,
      branch: 'feature',
      turnCount: 1,
    });
    expect(index.search('咖啡')[0]?.recordId).toBe(rec.recordId);
    await h.store.setArchiveState(true);
    expect(index.listSessions()).toEqual([]);
    if (other.isAvailable()) expect(other.rebuild().turnCount).toBe(1);
    expect(index.readTurns(h.conversationId).turns[0]?.recordId).toBe(rec.recordId);
    await h.release();
    await manager.deleteSession(h.conversationId);
    expect(index.listSessions({ includeArchived: true })).toEqual([]);
    expect(other.search('咖啡')).toEqual([]);
    expect(index.readTurns(h.conversationId).turns).toEqual([]);
  } finally {
    index.close();
    other.close();
    await manager.close();
  }
});

it('缺少 SQLite 时保留文本查阅，停止注册 SQL 工具', async () => {
  const index = new SqliteMemoryIndex({
    homeDirectory: makeTempDir('kp-home-'),
    workspaceRoot: makeTempDir('kp-root-'),
  });
  vi.spyOn(index, 'isAvailable').mockReturnValue(false);
  fs.mkdirSync(index.sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(index.sessionsDir, '123_id.jsonl'),
    JSON.stringify({
      type: 'message',
      payload: { role: 'user', content: '喜欢咖啡' },
      recordId: 'r',
    }),
  );
  const tools = createHistoryMemoryTools(index);
  expect(tools.map((t) => t.name)).toEqual(['history_list', 'history_search', 'history_read']);
  expect(
    await tools[1]!.execute(
      { query: '咖啡' },
      { rootDir: index.sessionsDir, signal: new AbortController().signal },
    ),
  ).toMatchObject({ hits: [{ recordId: 'r', sessionId: 'id' }] });
});
it('隔离执行 SQL，聚合超过预算时中断进程，宿主仍可查询', async () => {
  const index = new SqliteMemoryIndex({
    homeDirectory: makeTempDir('kp-home-'),
    workspaceRoot: makeTempDir('kp-root-'),
  });
  if (!index.isAvailable()) return;
  try {
    const { runSql } = await import('../src/host/memory/sql-runner.js');
    index.sync();
    await expect(
      runSql(
        index.dbPath,
        'WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<100000000) SELECT sum(n) FROM numbers',
      ),
    ).rejects.toThrow('MEMORY_SQL_TIMEOUT');
    expect(await index.queryReadOnlySql('SELECT count(*) AS n FROM sessions')).toMatchObject({
      rows: [{ n: 0 }],
    });
  } finally {
    index.close();
  }
});
