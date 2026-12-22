import { beforeEach, expect, it, vi } from 'vitest';
import {
  loadDeviceSecret,
  loadHosts,
  mobileReceipts,
  removeHost,
  saveHost,
  updateHostRoutes,
} from '../src/storage';

const { items, put } = vi.hoisted(() => {
  const items = new Map<string, string>();
  return {
    items,
    put: vi.fn(async (key: string, value: string) => {
      items.set(key, value);
    }),
  };
});
vi.mock('expo-crypto', () => ({
  getRandomValues: (bytes: Uint8Array) => crypto.getRandomValues(bytes),
}));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItemAsync: async (key: string) => items.get(key) ?? null,
  setItemAsync: put,
  getItem: (key: string) => items.get(key) ?? null,
  setItem: (key: string, value: string) => items.set(key, value),
  deleteItemAsync: async (key: string) => items.delete(key),
}));
// 移动端依赖独立安装，根工作区的测试环境里直接复用协议包纯函数实现。
vi.mock('@kiturone/kapibala-protocol', () => import('../../../packages/protocol/src/bytes.js'));
vi.mock('@kiturone/kapibala-protocol/noise', () => ({}));
vi.mock(
  '@kiturone/kapibala-protocol/remote',
  () => import('../../../packages/protocol/src/remote/timeline.js'),
);

beforeEach(() => {
  items.clear();
  put.mockClear();
});

it('首次并发初始化只生成一个设备身份，写入失败后可以重新初始化', async () => {
  put.mockRejectedValueOnce(new Error('unavailable'));
  await expect(loadDeviceSecret()).rejects.toThrow('unavailable');
  const [a, b] = await Promise.all([loadDeviceSecret(), loadDeviceSecret()]);
  expect(a).toEqual(b);
  expect(put).toHaveBeenCalledTimes(2);
  expect(put).toHaveBeenLastCalledWith('kapibala.device.v2', expect.any(String), {
    keychainAccessible: 6,
  });
  expect(await loadDeviceSecret()).toEqual(a);
});

it('迁移设备身份使用新条目，写入失败保留旧密钥，重试后仍是同一身份', async () => {
  const original = 'A'.repeat(43);
  items.set('kapibala.device.v1', original);
  put.mockResolvedValueOnce(undefined);
  await expect(loadDeviceSecret()).rejects.toThrow('DEVICE_STORAGE_INVALID');
  expect(items.get('kapibala.device.v1')).toBe(original);
  expect(await loadDeviceSecret()).toEqual(new Uint8Array(32));
  expect(items.get('kapibala.device.v2')).toBe(original);
  expect(items.has('kapibala.device.v1')).toBe(false);
});

it('旧主机列表在索引提交后才迁移完成，并发新增和移除不互相覆盖', async () => {
  const host = {
    name: 'one',
    hostId: 'a'.repeat(64),
    url: 'ws://10.0.0.1:47831/kapibala',
    hostStaticKey: 'key',
    pairedAt: 1,
    lastSeenAt: 2,
  };
  items.set('kapibala.hosts.v1', JSON.stringify([host]));
  put.mockRejectedValueOnce(new Error('write'));
  await expect(loadHosts()).rejects.toThrow('write');
  expect(items.has('kapibala.hosts.v1')).toBe(true);
  expect(await loadHosts()).toEqual([host]);
  expect(items.has('kapibala.hosts.v1')).toBe(false);
  const added = { ...host, hostId: 'b'.repeat(64) };
  await Promise.all([saveHost(added), removeHost(host.hostId)]);
  expect(await loadHosts()).toEqual([added]);
});

it('已认证主机撤下所有线路后重启仍不恢复旧地址，迟到修订也不能覆盖', async () => {
  const host = {
    name: 'one',
    hostId: 'a'.repeat(64),
    url: 'ws://10.0.0.1:47831/kapibala',
    hostStaticKey: 'key',
    pairedAt: 1,
    lastSeenAt: 2,
  };
  await saveHost(host);
  await updateHostRoutes(host.hostId, { revision: 3 });
  await updateHostRoutes(host.hostId, { revision: 2, lan: { url: host.url, updatedAt: 2 } });
  expect(await loadHosts()).toEqual([{ ...host, url: '', routes: { revision: 3 } }]);
});

it('回执只保存操作号，按主机隔离并在移除配对后清除', async () => {
  const a = mobileReceipts('abc');
  a.set('conversation', 'id-1');
  expect(mobileReceipts('other').has('conversation')).toBe(false);
  expect(items.get('kapibala.receipts.abc')).toContain('id-1');
  await removeHost('abc');
  expect(mobileReceipts('abc').has('conversation')).toBe(false);
});
