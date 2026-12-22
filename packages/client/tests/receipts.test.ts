import { describe, expect, it } from 'vitest';
import { createStorageReceiptStore, writeWithReceipt } from '../src/receipts.js';

function createFakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
  };
}

describe('M3 · PendingReceiptStore 跨重启持久化与 TTL 淘汰', () => {
  it('断线丢回执并模拟重启后，新实例优先调用 operation.get 核对而不重复发送', async () => {
    const storage = createFakeStorage();
    const store1 = createStorageReceiptStore(storage, 'kpbl.test.receipts', 60_000);

    let sendCalls = 0;
    await expect(
      writeWithReceipt(
        store1,
        'host-1:s1:prompt',
        'external.prompt',
        { subscriptionId: 'sub-1', text: 'hello' },
        () => 'op-001',
        async (method) => {
          if (method === 'external.prompt') sendCalls += 1;
          throw new Error('NETWORK_LOST');
        },
      ),
    ).rejects.toThrow('NETWORK_LOST');
    expect(sendCalls).toBe(1);

    // 模拟进程重启：重新创建 store 读取同一持久化存储
    const store2 = createStorageReceiptStore(storage, 'kpbl.test.receipts', 60_000);
    expect(store2.get('host-1:s1:prompt')).toBe('op-001');

    let queriedOpId = '';
    const recovered = await writeWithReceipt(
      store2,
      'host-1:s1:prompt',
      'external.prompt',
      { subscriptionId: 'sub-2', text: 'hello' },
      () => 'op-002',
      async (method, params) => {
        if (method === 'operation.get') {
          queriedOpId = (params as { operationId: string }).operationId;
          return { status: 'accepted' };
        }
        sendCalls += 1;
        return {};
      },
    );

    expect(recovered.recovered).toBe(true);
    expect(queriedOpId).toBe('op-001');
    expect(sendCalls).toBe(1);
    expect(store2.get('host-1:s1:prompt')).toBeUndefined();
  });

  it('超过 TTL 的过期回执自动淘汰', () => {
    const storage = createFakeStorage();
    const store = createStorageReceiptStore(storage, 'kpbl.test.ttl', 1000);
    storage.setItem(
      'kpbl.test.ttl',
      JSON.stringify({ old: { operationId: 'op-old', createdAt: Date.now() - 5000 } }),
    );
    expect(store.get('old')).toBeUndefined();
  });

  it('防御原型属性碰撞、空 operationId、未来时钟异常偏移与损坏 JSON', () => {
    const storage = createFakeStorage();
    const store = createStorageReceiptStore(storage, 'kpbl.test.hardening', 60_000);

    expect(store.has('toString')).toBe(false);
    expect(store.has('constructor')).toBe(false);
    expect(store.get('__proto__')).toBeUndefined();

    storage.setItem(
      'kpbl.test.hardening',
      JSON.stringify({
        __proto__: { operationId: 'polluted', createdAt: Date.now() },
        emptyOp: { operationId: '', createdAt: Date.now() },
        futureOp: { operationId: 'op-future', createdAt: Date.now() + 60 * 60 * 1000 },
        validOp: { operationId: 'op-valid', createdAt: Date.now() },
      }),
    );
    expect(store.has('operationId')).toBe(false);
    expect(store.get('emptyOp')).toBeUndefined();
    expect(store.get('futureOp')).toBeUndefined();
    expect(store.get('validOp')).toBe('op-valid');

    storage.setItem('kpbl.test.hardening', '{broken-json');
    expect(store.get('validOp')).toBeUndefined();
  });
});

it('存储配额耗尽后继续核对内存中的操作号', async () => {
  const storage = createFakeStorage();
  const store = createStorageReceiptStore({
    ...storage,
    setItem: () => {
      throw new Error('quota');
    },
  });
  const methods: string[] = [];
  const send = () =>
    writeWithReceipt(
      store,
      'key',
      'external.prompt',
      { subscriptionId: 'sub' },
      () => 'op',
      async (method) => {
        methods.push(method);
        if (method === 'external.prompt') throw new Error('NETWORK_LOST');
        return { status: 'accepted' };
      },
    );
  await expect(send()).rejects.toThrow('NETWORK_LOST');
  await expect(send()).resolves.toEqual({ recovered: true });
  expect(methods).toEqual(['external.prompt', 'operation.get']);
  expect(store.has('key')).toBe(false);
});

it('配置为强制持久化时写入失败不发起业务请求', async () => {
  const storage = {
    ...createFakeStorage(),
    setItem: () => {
      throw new Error('quota');
    },
  };
  const store = createStorageReceiptStore(storage, 'test', undefined, true);
  let sent = false;
  await expect(
    writeWithReceipt(
      store,
      'key',
      'external.prompt',
      { subscriptionId: 'sub' },
      () => 'op',
      async () => {
        sent = true;
      },
    ),
  ).rejects.toThrow('REMOTE_STORAGE_UNAVAILABLE');
  expect(sent).toBe(false);
});
