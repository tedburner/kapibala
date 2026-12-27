import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runSql } from '../src/host/memory/sql-runner.js';
import { loadBuiltinSqlite } from '../src/host/memory/sqlite-schema.js';

// 在真实解释器加载 SQLite 前模拟慢启动。执行、管道、计时和取消都交给生产实现。
vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  return {
    ...child,
    execFile: (file: string, args: string[], ...rest: unknown[]) => {
      const flag = args.indexOf('-e');
      if (flag < 0) throw new Error('expected inline SQL runner');
      const delayed = [...args];
      delayed[flag + 1] =
        `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,700);${args[flag + 1]}`;
      return Reflect.apply(child.execFile, child, [file, delayed, ...rest]);
    },
  };
});

it.runIf(Boolean(loadBuiltinSqlite()))('慢启动不挤占 SQL 执行预算，启动期间仍能取消', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-query-'));
  const file = path.join(dir, 'sample.sqlite');
  try {
    const db = new (loadBuiltinSqlite()!.DatabaseSync)(file);
    try {
      db.exec('CREATE TABLE sessions(id TEXT)');
    } finally {
      db.close();
    }
    await expect(runSql(file, 'SELECT count(*) AS n FROM sessions')).resolves.toEqual({
      rows: [{ n: 0 }],
      truncated: false,
    });
    const controller = new AbortController();
    const pending = runSql(file, 'SELECT count(*) AS n FROM sessions', controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('ABORTED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
