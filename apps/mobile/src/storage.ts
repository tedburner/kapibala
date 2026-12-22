import { HostRoutesSnapshot } from '@kiturone/kapibala-protocol/remote';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import {
  type PendingReceiptStore,
  createStorageReceiptStore,
} from '../../../packages/client/src/receipts';
import { base64UrlDecode, base64UrlEncode } from './pairing';

/** 一台已配对主机；只保存连接参数、多线路路由与显示名，不保存任何主机侧私钥。 */
export interface StoredHost {
  readonly hostId: string;
  readonly name: string;
  readonly url: string;
  readonly routes?: HostRoutesSnapshot;
  readonly hostStaticKey: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

const receipts = new Map<string, PendingReceiptStore>();

/** 每台主机只在系统安全存储保存未确认操作号，空表写入与发送保持同步，避免异步清理覆盖下一次操作。 */
export function mobileReceipts(hostId: string) {
  let store = receipts.get(hostId);
  if (!store) {
    store = createStorageReceiptStore(
      {
        getItem: (key) => SecureStore.getItem(key),
        setItem: (key, value) => SecureStore.setItem(key, value),
        removeItem: (key) => SecureStore.setItem(key, '{}'),
      },
      `kapibala.receipts.${hostId}`,
      undefined,
      true,
    );
    receipts.set(hostId, store);
  }
  return store;
}

const HOSTS_KEY = 'kapibala.hosts.v1';
const LEGACY_DEVICE_KEY = 'kapibala.device.v1';
const DEVICE_KEY = 'kapibala.device.v2';

const HOST_INDEX = 'kapibala.hosts.v2';
const hostKey = (id: string) => `${HOST_INDEX}.${id}`;
let initializing: Promise<Uint8Array> | undefined;

/** 首次并发访问共用一次初始化，结束后释放私钥引用；失败允许重试。 */
export function loadDeviceSecret(): Promise<Uint8Array> {
  initializing ??= readDeviceSecret().finally(() => {
    initializing = undefined;
  });
  return initializing;
}

/**
 * iOS 更新同名条目只改值，必须换键才能应用仅本机策略。
 * 维护原有配对身份，确认新条目可读后才删除旧条目，中断后可继续迁移。
 */
async function readDeviceSecret(): Promise<Uint8Array> {
  const current = await SecureStore.getItemAsync(DEVICE_KEY);
  const legacy = await SecureStore.getItemAsync(LEGACY_DEVICE_KEY);
  const stored = current ?? legacy;
  const bytes =
    stored === null ? Crypto.getRandomValues(new Uint8Array(32)) : base64UrlDecode(stored);
  if (bytes.length !== 32) throw new Error('DEVICE_STORAGE_INVALID');
  if (current === null) {
    const encoded = base64UrlEncode(bytes);
    await SecureStore.setItemAsync(DEVICE_KEY, encoded, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    if ((await SecureStore.getItemAsync(DEVICE_KEY)) !== encoded)
      throw new Error('DEVICE_STORAGE_INVALID');
  }
  if (legacy !== null) await SecureStore.deleteItemAsync(LEGACY_DEVICE_KEY);
  return bytes;
}

/** 串行更新索引和主机记录；旧格式只在所有记录写入后切换，异常时旧列表仍然可读。 */
let writes: Promise<void> = Promise.resolve();
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const next = writes.then(task);
  writes = next.then(
    () => {},
    () => {},
  );
  return next;
}

/** 主机分键存放，索引只保留标识。读失败时拒绝覆盖旧数据，避免瞬时故障被当成空列表。 */
async function readHosts(): Promise<StoredHost[]> {
  const index = await SecureStore.getItemAsync(HOST_INDEX);
  if (index !== null) {
    const ids: unknown = JSON.parse(index);
    if (
      !Array.isArray(ids) ||
      !ids.every((id) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))
    )
      throw new Error('HOST_STORAGE_INVALID');
    return Promise.all(
      ids.map(async (id) => {
        const raw = await SecureStore.getItemAsync(hostKey(id));
        const host: unknown = raw && JSON.parse(raw);
        if (!isStoredHost(host) || host.hostId !== id) throw new Error('HOST_STORAGE_INVALID');
        return host;
      }),
    );
  }
  const raw = await SecureStore.getItemAsync(HOSTS_KEY);
  if (!raw) return [];
  const hosts: unknown = JSON.parse(raw);
  if (!Array.isArray(hosts) || !hosts.every(isStoredHost)) throw new Error('HOST_STORAGE_INVALID');
  for (const host of hosts)
    await SecureStore.setItemAsync(hostKey(host.hostId), JSON.stringify(host));
  await writeIndex(hosts);
  await SecureStore.deleteItemAsync(HOSTS_KEY).catch(() => {});
  return hosts;
}

const HOST_STORE_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function writeIndex(hosts: StoredHost[]) {
  return SecureStore.setItemAsync(
    HOST_INDEX,
    JSON.stringify(hosts.map((host) => host.hostId)),
    HOST_STORE_OPTS,
  );
}

/** 与更新共用串行队列，避免首次格式迁移与配对同时覆盖索引。 */
export function loadHosts(): Promise<StoredHost[]> {
  return serialize(readHosts);
}

/** 配对完成才登记新主机，先提交记录再发布索引；重连更新时保留更高 revision 的路由，杜绝并发降级。 */
export function saveHost(next: StoredHost): Promise<StoredHost[]> {
  return serialize(async () => {
    const hosts = await readHosts();
    const existing = hosts.find((host) => host.hostId === next.hostId);
    const mergedRecord: StoredHost =
      existing?.routes && (!next.routes || existing.routes.revision > next.routes.revision)
        ? { ...next, url: existing.url, routes: existing.routes }
        : next;
    await SecureStore.setItemAsync(
      hostKey(mergedRecord.hostId),
      JSON.stringify(mergedRecord),
      HOST_STORE_OPTS,
    );
    if (existing)
      return hosts.map((host) => (host.hostId === mergedRecord.hostId ? mergedRecord : host));
    const merged = [mergedRecord, ...hosts];
    await writeIndex(merged);
    return merged;
  });
}

/** 仅接受来自当前已验证主机且 `revision` 严格递增的多线路路由更新，绝不替换主机公钥。 */
export function updateHostRoutes(
  hostId: string,
  nextRoutes: HostRoutesSnapshot,
): Promise<StoredHost[]> {
  return serialize(async () => {
    const parsed = HostRoutesSnapshot.safeParse(nextRoutes);
    const hosts = await readHosts();
    if (!parsed.success) return hosts;
    const existing = hosts.find((h) => h.hostId === hostId);
    if (!existing) return hosts;
    const currentRev = existing.routes?.revision ?? -1;
    if (parsed.data.revision <= currentRev) return hosts;

    const primaryUrl =
      parsed.data.lan?.url ?? parsed.data.tailscale?.url ?? parsed.data.relay?.url ?? '';
    const updated: StoredHost = {
      ...existing,
      url: primaryUrl,
      routes: parsed.data,
    };
    const encoded = JSON.stringify(updated);
    await SecureStore.setItemAsync(hostKey(hostId), encoded, HOST_STORE_OPTS);
    // 写入后回读核对，防写入中断导致路由丢失
    if ((await SecureStore.getItemAsync(hostKey(hostId))) !== encoded) {
      throw new Error('HOST_STORAGE_INVALID');
    }
    return hosts.map((h) => (h.hostId === hostId ? updated : h));
  });
}

/** 先从索引移除，即使某条记录损坏也允许强制摘除损坏条目，避免存储彻底锁死。 */
export function removeHost(hostId: string): Promise<StoredHost[]> {
  return serialize(async () => {
    receipts.delete(hostId);
    await SecureStore.deleteItemAsync(`kapibala.receipts.${hostId}`);
    try {
      const hosts = (await readHosts()).filter((host) => host.hostId !== hostId);
      await writeIndex(hosts);
      await SecureStore.deleteItemAsync(hostKey(hostId)).catch(() => {});
      return hosts;
    } catch {
      const index = await SecureStore.getItemAsync(HOST_INDEX);
      const ids: unknown = index ? JSON.parse(index) : [];
      if (Array.isArray(ids)) {
        const nextIds = ids.filter((id): id is string => typeof id === 'string' && id !== hostId);
        await SecureStore.setItemAsync(HOST_INDEX, JSON.stringify(nextIds));
      }
      await SecureStore.deleteItemAsync(hostKey(hostId)).catch(() => {});
      return readHosts().catch(() => []);
    }
  });
}

function isStoredHost(value: unknown): value is StoredHost {
  const host = value as StoredHost;
  return (
    typeof host?.hostId === 'string' &&
    /^[0-9a-f]{64}$/.test(host.hostId) &&
    typeof host.url === 'string' &&
    (host.routes === undefined || HostRoutesSnapshot.safeParse(host.routes).success) &&
    typeof host.hostStaticKey === 'string'
  );
}
