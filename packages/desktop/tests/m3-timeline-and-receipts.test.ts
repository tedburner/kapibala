import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_RECEIPT_TTL_MS,
  createMemoryReceiptStore,
  createStorageReceiptStore,
} from '@kiturone/kapibala-client';
import { describe, expect, it, vi } from 'vitest';
import { Preferences } from '../src/main/preferences.js';
import { followTimeline } from '../src/renderer/daemon-client.js';

describe('M3：项目排序持久化、回执重启恢复与 followTimeline 恢复桥', () => {
  it('项目排序模式与手动顺序经 Main Preferences 落盘并在重启后完整恢复', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-pref-sort-'));
    try {
      const first = new Preferences(dir);
      expect(first.read().general.workspaceSort).toBeUndefined();

      const idB = '22222222-2222-4222-8222-222222222222';
      const idA = '11111111-1111-4111-8111-111111111111';
      first.patch({
        general: {
          workspaceSort: {
            mode: 'recent',
            manualOrder: [idB, idA],
          },
        },
      });
      // 模拟应用重启：新建实例从同一 userData 目录读取
      const reopened = new Preferences(dir);
      expect(reopened.read().general.workspaceSort).toEqual({
        mode: 'recent',
        manualOrder: [idB, idA],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PendingReceiptStore 支持跨重启恢复与 24h TTL 自动淘汰', () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
    };
    const store1 = createStorageReceiptStore(storage, 'test.receipts', DEFAULT_RECEIPT_TTL_MS);
    store1.set('host1:conv1:send', 'op-123');
    // 人工注入一条已超过 24h TTL 的旧回执记录
    const raw = JSON.parse(backing.get('test.receipts') ?? '{}') as Record<
      string,
      { operationId: string; createdAt: number }
    >;
    raw['host1:conv2:send'] = {
      operationId: 'op-old',
      createdAt: Date.now() - DEFAULT_RECEIPT_TTL_MS - 1_000,
    };
    backing.set('test.receipts', JSON.stringify(raw));

    // 模拟客户端重启后重建 store：未过期的 op-123 被恢复，已过期的 op-old 被淘汰
    const store2 = createStorageReceiptStore(storage, 'test.receipts', DEFAULT_RECEIPT_TTL_MS);
    expect(store2.get('host1:conv1:send')).toBe('op-123');
    expect(store2.get('host1:conv2:send')).toBeUndefined();

    // 内存实现保持基本读写与删除语义
    const mem = createMemoryReceiptStore();
    mem.set('k', 'op-m');
    expect(mem.has('k')).toBe(true);
    mem.delete('k');
    expect(mem.get('k')).toBeUndefined();
  });

  it('followTimeline 首次进入 live 不误触发冗余 resync，仅在断连追赶恢复后触发一次', () => {
    let listener: ((view: { status: string }) => void) | undefined;
    const unsub = vi.fn();
    const fakeRuntime = {
      subscribeTimeline: vi.fn((_sessionId, handlers) => {
        listener = handlers.onStateChange;
        return unsub;
      }),
    };
    const recover = vi.fn();
    const stop = followTimeline(
      fakeRuntime as unknown as Parameters<typeof followTimeline>[0],
      { sessionId: 's1', workspaceId: 'w1' },
      recover,
    );

    // 首次同步到 live 不应触发 recover
    listener?.({ status: 'syncing' });
    listener?.({ status: 'live' });
    expect(recover).toHaveBeenCalledTimes(0);

    // 断连重同步后再回到 live，触发一次 recover
    listener?.({ status: 'resyncing' });
    listener?.({ status: 'live' });
    expect(recover).toHaveBeenCalledTimes(1);

    stop();
    expect(unsub).toHaveBeenCalledTimes(1);
  });
});
