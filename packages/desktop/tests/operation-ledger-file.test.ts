import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

// 用哑实现替换 node:sqlite：它对任何文件都不报错，等价于 unix VFS 把 1 字节文件当作空库的行为。
// 这样损坏判定只能来自账本打开前的文件头校验，在 Windows 上也能锁住这条跨平台回归。
const sqlite = vi.hoisted(() => ({ opened: 0 }));
vi.mock('node:sqlite', () => ({
  DatabaseSync: class {
    constructor() {
      sqlite.opened++;
    }
    exec() {}
    prepare() {
      return { run() {}, all: () => [] };
    }
    close() {}
  },
}));

const { OperationLedger } = await import('../src/daemon/operation-ledger.js');

const tempDirs: string[] = [];
function ledgerFile(content: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-ledger-header-test-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'operations.sqlite');
  fs.writeFileSync(file, content);
  return file;
}
const input = {
  subject: 'device',
  workspaceId: 'ws',
  sessionId: 's',
  epoch: 1,
  method: 'message.send',
  params: { text: 'test' },
  operationId: 'op',
};

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

it('非 SQLite 文件在触达 SQLite 之前即被拒绝，原文件原样保留', () => {
  for (const content of [
    Buffer.from('{'),
    Buffer.from('SQLite format 3'),
    Buffer.alloc(4096, 0x2e),
  ]) {
    const file = ledgerFile(content);
    const ledger = new OperationLedger({ persistFile: file });
    expect(() => ledger.register(input)).toThrow('REMOTE_STORAGE_UNAVAILABLE');
    expect(fs.readFileSync(file)).toEqual(content);
  }
  expect(sqlite.opened).toBe(0);
});

it('空文件、Unix 单字节探测符与带完整魔数头的文件才会交给 SQLite 打开', () => {
  for (const content of [
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(4096 - 16)]),
  ]) {
    const before = sqlite.opened;
    const ledger = new OperationLedger({ persistFile: ledgerFile(content) });
    expect(ledger.register(input).duplicate).toBe(false);
    expect(sqlite.opened).toBe(before + 1);
  }
});
