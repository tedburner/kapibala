import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { base64UrlDecode, base64UrlEncode } from './pairing';

/** 一台已配对主机；只保存连接参数与显示名，不保存任何主机侧私钥。 */
export interface StoredHost {
  readonly hostId: string;
  readonly name: string;
  readonly url: string;
  readonly hostStaticKey: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

const HOSTS_KEY = 'kapibala.hosts.v1';
const DEVICE_KEY = 'kapibala.device.v1';

/**
 * 读取本机设备私钥；不存在时生成并写入系统凭据存储。
 * 前置约束：设备私钥一旦丢失就等价于一台新设备，主机侧需要重新配对；
 *   因此只写入 SecureStore（Keychain / Keystore），不落 AsyncStorage。
 */
export async function loadDeviceSecret(): Promise<Uint8Array> {
  const existing = await SecureStore.getItemAsync(DEVICE_KEY);
  if (existing) return base64UrlDecode(existing);
  const bytes = Crypto.getRandomValues(new Uint8Array(32));
  await SecureStore.setItemAsync(DEVICE_KEY, base64UrlEncode(bytes));
  return bytes;
}

/** 读取全部配对记录；损坏时按空列表处理，避免一次坏数据让 App 无法启动。 */
export async function loadHosts(): Promise<StoredHost[]> {
  const raw = await SecureStore.getItemAsync(HOSTS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as StoredHost[];
    return Array.isArray(parsed) ? parsed.filter(isStoredHost) : [];
  } catch {
    return [];
  }
}

/** 覆盖写入配对记录；同一 hostId 只保留一条。 */
export async function saveHost(next: StoredHost): Promise<StoredHost[]> {
  const hosts = await loadHosts();
  const merged = [next, ...hosts.filter((host) => host.hostId !== next.hostId)];
  await SecureStore.setItemAsync(HOSTS_KEY, JSON.stringify(merged));
  return merged;
}

/** 删除一条配对记录并返回剩余列表。 */
export async function removeHost(hostId: string): Promise<StoredHost[]> {
  const hosts = (await loadHosts()).filter((host) => host.hostId !== hostId);
  await SecureStore.setItemAsync(HOSTS_KEY, JSON.stringify(hosts));
  return hosts;
}

/** 记录一次成功连接时间；写失败只影响列表展示，不阻断连接。 */
export async function touchHost(hostId: string): Promise<void> {
  const hosts = await loadHosts();
  const next = hosts.map((host) =>
    host.hostId === hostId ? { ...host, lastSeenAt: Date.now() } : host,
  );
  await SecureStore.setItemAsync(HOSTS_KEY, JSON.stringify(next)).catch(() => {});
}

function isStoredHost(value: unknown): value is StoredHost {
  const host = value as StoredHost;
  return (
    typeof host?.hostId === 'string' &&
    /^[0-9a-f]{64}$/.test(host.hostId) &&
    typeof host.url === 'string' &&
    typeof host.hostStaticKey === 'string'
  );
}
