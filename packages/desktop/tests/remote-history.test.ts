import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalMessage } from '@kiturone/kapibala';
import { createPresentation, reducePresentation } from '@kiturone/kapibala-host/view-model';
import { REMOTE_LIMITS, RemoteMessage } from '@kiturone/kapibala-protocol/remote';
import { describe, expect, it, vi } from 'vitest';
import { clampText } from '../src/agent-host/remote/display-text.js';
import { RemoteHistory, projectCanonical } from '../src/agent-host/remote/history.js';
import { projectEvent, toRemoteMessage } from '../src/agent-host/remote/projection.js';
import { type SnapshotInput, buildSnapshot } from '../src/agent-host/remote/snapshot.js';
import { Workspaces } from '../src/agent-host/workspaces.js';
import { toPresentation } from '../src/renderer/remote/remote-model.js';

/** 分页只读取传入的已加载历史，不触碰工作区管理器。 */
const workspaces = {} as unknown as Workspaces;

function text(index: number): CanonicalMessage {
  return {
    id: `m${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text: `第 ${index} 条消息` }],
  } as CanonicalMessage;
}

function history(count: number, epoch = 'epoch-1') {
  return {
    conversationId: 'c1',
    title: '会话',
    epoch,
    messages: Array.from({ length: count }, (_, index) => text(index)),
  };
}

describe('RemoteHistory', () => {
  it('活跃会话只转换首屏可见消息，游标仍能回翻同一份落盘历史', () => {
    const loaded = history(100);
    const messages = projectCanonical(loaded.messages, String, JSON.stringify(['c1', 'main']));
    const order = messages.map((m) => m.id);
    Object.defineProperty(order, 0, {
      get: () => {
        throw new Error('首屏不应遍历历史前缀');
      },
    });
    const remote = new RemoteHistory(workspaces);
    const redact = vi.fn((s: string) => s);
    const snapshot = buildSnapshot({
      kernel: {
        findSlot: () => ({
          handle: {
            snapshot: () => ({
              messages,
              pendingMessages: [],
              order,
            }),
          },
        }),
      } as unknown as SnapshotInput['kernel'],
      history: remote,
      generation: { hostInstanceId: 'h', controlEpoch: 1 },
      subscription: {
        id: 'sub',
        deviceKey: 'd',
        workspaceId: 'w',
        workspaceName: 'w',
        conversationId: 'c1',
        title: 't',
        sessionEpoch: 1,
        seq: 0,
        slotId: 'slot',
        history: loaded,
      },
      approvals: () => [],
      redact,
    });
    expect(redact).toHaveBeenCalledTimes(40);
    expect(snapshot.messages).toEqual(messages.slice(-40));
    expect(snapshot.order).toEqual(messages.slice(-40).map((m) => m.id));
    expect(remote.page('w', loaded, String, snapshot.historyCursor!, 'd').messages).toEqual(
      messages.slice(20, 60),
    );
  });

  it('首屏取最近 40 条并给出续读游标', () => {
    const remote = new RemoteHistory(workspaces);
    const page = remote.head('w1', history(50), (value) => value);
    expect(page.messages).toHaveLength(40);
    expect(page.messages[0]?.blocks[0]?.text).toBe('第 10 条消息');
    expect(page.messages.at(-1)?.blocks[0]?.text).toBe('第 49 条消息');
    expect(page.truncated).toBe(true);
    expect(page.nextCursor).toBeTruthy();
  });

  it('按游标读到更早的一页，且不重复已返回的消息', () => {
    const remote = new RemoteHistory(workspaces);
    const head = remote.head('w1', history(50), (value) => value);
    const older = remote.page('w1', history(50), (value) => value, head.nextCursor ?? '');
    expect(older.messages.map((message) => JSON.parse(message.id)[2])).toEqual(
      Array.from({ length: 10 }, (_, index) => `m${index}`),
    );
    expect(older.nextCursor).toBeUndefined();
    expect(older.truncated).toBe(false);
  });

  it('持有写锁时可读，普通追加不影响旧游标，换设备或切分支必须重新取页', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-live-history-'));
    const spaces = new Workspaces(home);
    const workspace = spaces.openDefault();
    const id = workspace.id;
    spaces.confirm(id, workspace.trustToken, true);
    const manager = spaces.manager(id);
    const session = await manager.create();
    try {
      expect(new Workspaces(home).openDefault().id).toBe(id);
      const remote = new RemoteHistory(spaces);
      const read = () => remote.load(id, session.conversationId);
      for (let i = 0; i < 42; i++)
        await session.store.append({ ...text(i), timestamp: Date.now() });
      const head = remote.head(id, await read(), (v) => v, 'device-a');
      const cursor = head.nextCursor!;
      await session.store.append({ ...text(42), timestamp: Date.now() });
      const more = await read();
      expect(remote.page(id, more, (v) => v, cursor, 'device-a').messages).toHaveLength(2);
      expect(() => remote.page(id, more, (v) => v, cursor, 'device-b')).toThrow('HISTORY_STALE');
      await session.store.createBranch(
        'alternate',
        (await session.store.readRecords())[1]!.recordId,
      );
      await session.store.selectBranch('alternate');
      const changed = await read();
      expect(() => remote.page(id, changed, (v) => v, cursor, 'device-a')).toThrow('HISTORY_STALE');
    } finally {
      await session.release();
      await manager.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('跨越旧轮换边界仍可分页，达到五分钟或服务换代后失效', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      const remote = new RemoteHistory(workspaces);
      const loaded = history(50);
      const issue = () => remote.head('w', loaded, String, 'device').nextCursor!;
      const read = (cursor: string) => remote.page('w', loaded, String, cursor, 'device');
      now.mockReturnValue(0);
      issue();
      const issued = 49 * 60_000;
      now.mockReturnValue(issued);
      const cursor = issue();
      now.mockReturnValue(issued + REMOTE_LIMITS.cursorTtlMs - 1);
      expect(read(cursor).messages).toHaveLength(10);
      now.mockReturnValue(issued + REMOTE_LIMITS.cursorTtlMs);
      expect(() => read(cursor)).toThrow('HISTORY_STALE');
      const next = issue();
      remote.invalidateCursors();
      expect(() => read(next)).toThrow('HISTORY_STALE');
    } finally {
      now.mockRestore();
    }
  });

  it('消息不足一页时没有游标', () => {
    const remote = new RemoteHistory(workspaces);
    const page = remote.head('w1', history(5), (value) => value);
    expect(page.messages).toHaveLength(5);
    expect(page.nextCursor).toBeUndefined();
  });

  it('篡改游标、换工作区或历史换代都按 HISTORY_STALE 拒绝', () => {
    const remote = new RemoteHistory(workspaces);
    const head = remote.head('w1', history(50), (value) => value);
    const cursor = head.nextCursor ?? '';
    const [body, signature] = cursor.split('.');
    expect(() => remote.page('w1', history(50), (v) => v, `${body}.${signature}x`)).toThrow(
      'HISTORY_STALE',
    );
    expect(() => remote.page('w2', history(50), (v) => v, cursor)).toThrow('HISTORY_STALE');
    expect(() => remote.page('w1', history(50, 'epoch-2'), (v) => v, cursor)).toThrow(
      'HISTORY_STALE',
    );
    expect(() => remote.page('w1', history(50), (v) => v, 'not-a-cursor')).toThrow('HISTORY_STALE');
  });

  it('按字节预算截断时仍从最右端开始取，并保留更早的游标', () => {
    const remote = new RemoteHistory(workspaces);
    const loaded = {
      conversationId: 'c1',
      title: '大消息',
      epoch: 'epoch-1',
      messages: Array.from({ length: 6 }, (_, index) => ({
        id: `big${index}`,
        role: 'user',
        content: [{ type: 'text', text: '长'.repeat(60_000) }],
      })) as CanonicalMessage[],
    };
    const page = remote.head('w1', loaded, (value) => value);
    // 单条消息经 UTF-8 截断后仍接近百 KB，一页只能容纳少数几条。
    expect(page.messages.length).toBeLessThan(6);
    expect(page.messages.length).toBeGreaterThan(0);
    expect(JSON.parse(page.messages.at(-1)!.id)[2]).toBe('big5');
    expect(page.nextCursor).toBeTruthy();
  });

  it.each(['汉字😀', '\n"\\', 'abc'])('跨块累计序列化预算，首条超大消息可附着 %s', (value) => {
    const projected = toRemoteMessage({
      id: 'long',
      state: 'completed',
      persisted: true,
      role: 'assistant',
      blocks: Array.from({ length: 20 }, (_, i) => ({
        id: String(i),
        kind: 'text',
        state: 'completed',
        revision: 1,
        text: value.repeat(16000),
      })),
    });
    expect(RemoteMessage.safeParse(projected).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(
      REMOTE_LIMITS.messageBodyBytes,
    );
    expect(projected.blocks.at(-1)?.text).toContain('已截断');
    expect(projected.blocks.at(-1)?.text).not.toContain('\uFFFD');
    const page = new RemoteHistory(workspaces).head(
      'w',
      history(10),
      String,
      'd',
      Array.from({ length: 10 }, (_, i) => ({ ...projected, id: String(i) })),
    );
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(REMOTE_LIMITS.pageBytes);
    expect(page.messages.at(-1)?.id).toBe('9');
    expect(page.nextCursor).toBeTruthy();
  });

  it('工具只保留状态与名称，入参、路径和原始结果均不外发', () => {
    const projected = projectCanonical(
      [
        {
          id: 'a1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'read_file',
              input: { path: '/tmp/x.ts', internal: 'private-field' },
            },
          ],
        },
        {
          id: 'a2',
          role: 'tool',
          content: [{ type: 'tool_result', toolUseId: 't1', content: '文件内容' }],
        },
        { id: 'u1', role: 'user', content: [{ type: 'text', text: '继续' }] },
      ] as CanonicalMessage[],
      (value) => value,
    );
    expect(projected).toHaveLength(2);
    const tool = projected[0]?.blocks[0];
    expect(tool?.kind).toBe('tool');
    expect(tool?.tool).toMatchObject({
      status: 'succeeded',
      displayName: '读文件',
      verb: '读取',
      input: '',
      invocation: '',
    });
    expect(tool?.tool).not.toHaveProperty('chip');
    expect(JSON.stringify(projected)).not.toMatch(/x\.ts|private-field|文件内容/);
  });

  it('多字节文本按 UTF-8 边界截断，保留完整字符并附带截断标记', () => {
    const clamped = clampText('中文内容'.repeat(50), 64);
    const [prefix] = clamped.split('\n');
    expect(Buffer.byteLength(clamped)).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(clampText('a'.repeat(65), 64))).toBe(64);
    // 30 字节正好是 10 个三字节汉字，截断不得出现半个字符或替换符。
    expect(prefix).toBe('中文内容中文内容中文');
    expect(clamped.includes('\uFFFD')).toBe(false);
    expect(clamped.endsWith('已截断）')).toBe(true);
  });
});

it('准入与展示启动之间附着，真实操作仍能启动、提交别名并结束', () => {
  const identity = { conversationId: 'c1', branchId: 'main', viewEpoch: 1 };
  const initial = createPresentation(identity);
  const snapshot = buildSnapshot({
    kernel: {
      findSlot: () => ({
        handle: { snapshot: () => initial },
        run: { runId: 'run', phase: 'running' },
      }),
    } as unknown as SnapshotInput['kernel'],
    history: new RemoteHistory(workspaces),
    generation: { hostInstanceId: 'host', controlEpoch: 1 },
    subscription: {
      id: 'sub',
      deviceKey: 'd',
      workspaceId: 'w',
      workspaceName: 'w',
      conversationId: 'c1',
      title: 'title',
      sessionEpoch: 1,
      seq: 0,
      slotId: 'slot',
      history: history(0),
    },
    approvals: () => [],
    redact: (text) => text,
  });
  expect(snapshot.operation).toBeUndefined();
  const base = { ...identity, operationId: 'op' };
  const started = reducePresentation(
    { ...toPresentation(snapshot), identity },
    { ...base, sequence: 1, change: { type: 'operation_started' } },
  );
  const committed = projectEvent(
    {
      ...base,
      sequence: 2,
      change: {
        type: 'message_committed',
        aliases: { stable: 'streamed' },
        message: {
          id: 'm',
          role: 'assistant',
          state: 'completed',
          persisted: true,
          blocks: [{ id: 'stable', text: 'ok', kind: 'text', revision: 1, state: 'completed' }],
        },
      },
    },
    (s) => s,
  );
  expect(committed?.change).toMatchObject({ aliases: { stable: 'streamed' } });
  const settled = reducePresentation(started, {
    ...base,
    sequence: 3,
    change: { type: 'operation_settled', result: 'completed' },
  });
  expect(settled.operation).toEqual({ id: 'op', phase: 'idle', result: 'completed' });
});
