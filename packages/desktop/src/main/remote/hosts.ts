import { join } from 'node:path';
import { type PendingReceiptStore, createStorageReceiptStore } from '@kiturone/kapibala-client';
import { sha256Hex } from '@kiturone/kapibala-protocol/noise';
import {
  HostRoutesSnapshot,
  isPrivateIpv4,
  isRelayRouteId,
  isRelayUrl,
  isRemoteUrl,
  isTailnetUrl,
} from '@kiturone/kapibala-protocol/remote';
import { PrivateRemoteFile } from './private-file.js';

/** 访问端视角的一台已配对主机；只持有主机公钥，不保存任何主机侧私钥或 Relay 令牌。 */
export interface PairedHost {
  /** 主机静态公钥的 SHA-256 十六进制；作为配对记录、窗口与连接登记的主键。 */
  readonly hostId: string;
  readonly name: string;
  /** 配对时写入的连接地址（`ws://私网地址:端口`、`wss://主机名` 或 Relay 基础地址）。 */
  readonly url: string;
  /** 可选的自部署 Relay 基础地址，用于直连失败时自动回退或纯中继连接。 */
  readonly relayUrl?: string;
  /** 可选的自部署 Relay 路由标识。 */
  readonly relayRouteId?: string;
  /** 多线路路由集合（含持久化递增 revision）。 */
  readonly routes: HostRoutesSnapshot;
  readonly hostStaticKey: Uint8Array;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

interface StoredHost {
  readonly hostId: string;
  readonly name: string;
  readonly url: string;
  readonly relayUrl?: string;
  readonly relayRouteId?: string;
  readonly routes?: HostRoutesSnapshot;
  readonly hostStaticKey: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

interface StoredHosts {
  readonly version: 1 | 2;
  readonly hosts: StoredHost[];
}

const HOSTS_FILE = 'hosts.json';
/** 单机最多保留的配对记录；超出时拒绝新配对而不是淘汰旧记录。 */
const MAX_HOSTS = 16;

/**
 * 出站配对记录存储。
 * 前置约束：只允许写入主机静态公钥与连接地址；设备私钥由身份文件保管，绝不落到这里。
 * 失败边界：文件损坏、权限不当或字段长度非法一律抛 REMOTE_STORAGE_UNAVAILABLE，由设置页展示不可用，
 *   而不是忽略坏记录后继续用「看起来可用」的列表。
 * 设计取舍：写入走临时文件 + 原子替换；`hostId` 由公钥派生而不是用户填写，
 *   这样同名主机或多条地址记录天然归一到同一台主机，不会出现两套授权视图。
 */
export class RemoteHostStore {
  private state: StoredHosts;

  private readonly file: PrivateRemoteFile;

  private readonly stores = new Map<string, PendingReceiptStore>();

  /** 每台已配对主机共用一份受保护的操作号表，独立窗口不依赖临时浏览器分区。 */
  receipts(hostId: string): PendingReceiptStore {
    if (!this.state.hosts.some((h) => h.hostId === hostId) || !/^[a-f0-9]{64}$/.test(hostId))
      throw new Error('FORBIDDEN');
    const existing = this.stores.get(hostId);
    if (existing) return existing;
    const file = new PrivateRemoteFile(
      join(this.homeDirectory, '.kapibala', 'remote', `receipts-${hostId}.json`),
    );
    let raw = file.read() ?? null;
    const save = (value: string) => {
      file.replace(JSON.parse(value));
      raw = value;
    };
    const store = createStorageReceiptStore(
      {
        getItem: () => raw,
        setItem: (_, value) => save(value),
        removeItem: () => save('{}'),
      },
      undefined,
      undefined,
      true,
    );
    this.stores.set(hostId, store);
    return store;
  }

  constructor(private readonly homeDirectory: string) {
    this.file = new PrivateRemoteFile(join(homeDirectory, '.kapibala', 'remote', HOSTS_FILE));
    this.state = this.read();
  }

  /** 全部配对记录，按配对时间排序。 */
  list(): PairedHost[] {
    return [...this.state.hosts]
      .sort((a, b) => a.pairedAt - b.pairedAt)
      .map((host) => this.decode(host));
  }

  /** 按主机公钥指纹读取一条记录。 */
  get(hostId: string): PairedHost | undefined {
    const stored = this.state.hosts.find((host) => host.hostId === hostId);
    return stored ? this.decode(stored) : undefined;
  }

  /**
   * 预检配对候选，暂不落盘；同一主机重复配对时更新名称与地址并保留原配对时间。
   * 失败边界：达到上限时抛 REMOTE_HOST_LIMIT，调用方在设置页提示先移除不再使用的主机。
   */
  prepare(input: {
    name: string;
    url: string;
    routes?: HostRoutesSnapshot;
    relayUrl?: string;
    relayRouteId?: string;
    hostStaticKey: Uint8Array;
    at?: number;
  }): PairedHost {
    if (input.hostStaticKey.length !== 32) throw new Error('REMOTE_HOST_KEY_INVALID');
    const hostId = sha256Hex(input.hostStaticKey);
    const existing = this.state.hosts.find((host) => host.hostId === hostId);
    if (!existing && this.state.hosts.length >= MAX_HOSTS) throw new Error('REMOTE_HOST_LIMIT');
    const pairedAt = existing?.pairedAt ?? input.at ?? Date.now();
    const routes = input.routes
      ? HostRoutesSnapshot.parse(input.routes)
      : deriveRoutesFromLegacy(input.url, input.relayUrl, input.relayRouteId, pairedAt);
    return {
      hostId,
      name: sanitizeName(input.name),
      url: input.url,
      ...(input.relayUrl && input.relayRouteId
        ? { relayUrl: input.relayUrl, relayRouteId: input.relayRouteId }
        : {}),
      routes,
      hostStaticKey: input.hostStaticKey,
      pairedAt,
      lastSeenAt: existing?.lastSeenAt ?? null,
    };
  }

  /** 仅在握手授权后写入；重配失败保留原地址，首次成功直接记录连接时间。 */
  upsert(
    input: Pick<PairedHost, 'name' | 'url' | 'relayUrl' | 'relayRouteId' | 'hostStaticKey'> & {
      routes?: HostRoutesSnapshot;
      at?: number;
      lastSeenAt?: number;
    },
  ): PairedHost {
    const host = this.prepare(input);
    const { hostId } = host;
    const existing = this.get(hostId);
    const record: StoredHost = {
      ...host,
      hostStaticKey: Buffer.from(host.hostStaticKey).toString('base64url'),
      lastSeenAt: input.lastSeenAt ?? host.lastSeenAt,
    };
    this.write({
      version: 2,
      hosts: existing
        ? this.state.hosts.map((host) => (host.hostId === hostId ? record : host))
        : [...this.state.hosts, record],
    });
    return this.decode(record);
  }

  /**
   * 仅当已认证主机通过 Noise 通道下发合法且 `revision` 严格递增的路由快照时更新；
   * 缺失项表示对应线路已撤销，绝不修改 `hostStaticKey`。
   */
  updateRoutes(hostId: string, nextRoutes: HostRoutesSnapshot): PairedHost | null {
    const parsed = HostRoutesSnapshot.safeParse(nextRoutes);
    if (!parsed.success) return null;
    const existing = this.state.hosts.find((host) => host.hostId === hostId);
    if (!existing) return null;
    const currentRoutes =
      existing.routes ??
      deriveRoutesFromLegacy(
        existing.url,
        existing.relayUrl,
        existing.relayRouteId,
        existing.pairedAt,
      );
    if (parsed.data.revision <= currentRoutes.revision) return null;

    const primaryUrl =
      parsed.data.lan?.url ?? parsed.data.tailscale?.url ?? parsed.data.relay?.url ?? '';
    const updated: StoredHost = {
      ...existing,
      url: primaryUrl,
      ...(parsed.data.relay
        ? { relayUrl: parsed.data.relay.url, relayRouteId: parsed.data.relay.routeId }
        : { relayUrl: undefined, relayRouteId: undefined }),
      routes: parsed.data,
    };
    this.write({
      version: 2,
      hosts: this.state.hosts.map((host) => (host.hostId === hostId ? updated : host)),
    });
    return this.decode(updated);
  }

  /** 记录一次认证成功；只推进最近活跃时间，不影响配对本身。 */
  touch(hostId: string, at = Date.now()): void {
    const existing = this.state.hosts.find((host) => host.hostId === hostId);
    if (!existing) return;
    this.write({
      version: 2,
      hosts: this.state.hosts.map((host) =>
        host.hostId === hostId ? { ...host, lastSeenAt: at } : host,
      ),
    });
  }

  /** 删除一条配对记录；返回是否真的删掉了。 */
  remove(hostId: string): boolean {
    const next = this.state.hosts.filter((host) => host.hostId !== hostId);
    if (next.length === this.state.hosts.length) return false;
    this.receipts(hostId).clear?.();
    this.stores.delete(hostId);
    this.write({ version: 2, hosts: next });
    return true;
  }

  private decode(host: StoredHost): PairedHost {
    const routes =
      host.routes ??
      deriveRoutesFromLegacy(host.url, host.relayUrl, host.relayRouteId, host.pairedAt);
    return {
      hostId: host.hostId,
      name: host.name,
      url: host.url,
      ...(host.relayUrl && host.relayRouteId
        ? { relayUrl: host.relayUrl, relayRouteId: host.relayRouteId }
        : {}),
      routes,
      hostStaticKey: new Uint8Array(Buffer.from(host.hostStaticKey, 'base64url')),
      pairedAt: host.pairedAt,
      lastSeenAt: host.lastSeenAt,
    };
  }

  private read(): StoredHosts {
    const raw = this.file.read();
    if (raw === undefined) return { version: 2, hosts: [] };
    try {
      const parsed = JSON.parse(raw) as StoredHosts;
      if (
        (parsed.version !== 1 && parsed.version !== 2) ||
        !Array.isArray(parsed.hosts) ||
        parsed.hosts.length > MAX_HOSTS
      )
        throw new Error('REMOTE_STORAGE_UNAVAILABLE');
      const seen = new Set<string>();
      const hosts: StoredHost[] = [];
      for (const host of parsed.hosts) {
        if (!isValidStoredHost(host) || seen.has(host.hostId))
          throw new Error('REMOTE_STORAGE_UNAVAILABLE');
        seen.add(host.hostId);
        const routes =
          host.routes ??
          deriveRoutesFromLegacy(host.url, host.relayUrl, host.relayRouteId, host.pairedAt);
        hosts.push({ ...host, routes });
      }
      return { version: 2, hosts };
    } catch {
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }

  /** 原子替换失败时保留旧视图，让用户可以安全重试。 */
  private write(next: StoredHosts): void {
    this.file.replace(next);
    this.state = next;
  }
}

/** 校验落盘连接地址：允许标准远程地址、Relay 基础地址或本机回环调试地址。 */
function isValidStoredUrl(value: string): boolean {
  if (isRemoteUrl(value) || isRelayUrl(value)) return true;
  const loopback = /^ws:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/kapibala$/.exec(value);
  return loopback !== null && Number(loopback[1]) <= 65535;
}

/** 严格校验落盘配对记录；任一字段缺失、类型错误、密钥长度非法或地址越界均视为存储损坏。 */
function isValidStoredHost(host: unknown): host is StoredHost {
  if (!host || typeof host !== 'object') return false;
  const candidate = host as Record<string, unknown>;
  if (
    typeof candidate.hostId !== 'string' ||
    !/^[0-9a-f]{64}$/.test(candidate.hostId) ||
    typeof candidate.name !== 'string' ||
    candidate.name.length > 120 ||
    typeof candidate.url !== 'string' ||
    (candidate.routes !== undefined && !HostRoutesSnapshot.safeParse(candidate.routes).success) ||
    (!isValidStoredUrl(candidate.url) &&
      !(candidate.url === '' && candidate.routes && Object.keys(candidate.routes).length === 1)) ||
    typeof candidate.hostStaticKey !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(candidate.hostStaticKey) ||
    typeof candidate.pairedAt !== 'number' ||
    !Number.isFinite(candidate.pairedAt) ||
    (candidate.lastSeenAt !== null &&
      (typeof candidate.lastSeenAt !== 'number' || !Number.isFinite(candidate.lastSeenAt)))
  ) {
    return false;
  }
  const hasRelayUrl = candidate.relayUrl !== undefined;
  const hasRelayRouteId = candidate.relayRouteId !== undefined;
  if (hasRelayUrl !== hasRelayRouteId) return false;
  if (
    hasRelayUrl &&
    (typeof candidate.relayUrl !== 'string' ||
      !isRelayUrl(candidate.relayUrl) ||
      typeof candidate.relayRouteId !== 'string' ||
      !isRelayRouteId(candidate.relayRouteId))
  ) {
    return false;
  }
  const keyBytes = new Uint8Array(Buffer.from(candidate.hostStaticKey, 'base64url'));
  return keyBytes.length === 32 && sha256Hex(keyBytes) === candidate.hostId;
}

/** 从旧版单 `url` + 可选 Relay 字段无损派生 v2 `HostRoutesSnapshot`。 */
function deriveRoutesFromLegacy(
  url: string,
  relayUrl: string | undefined,
  relayRouteId: string | undefined,
  updatedAt: number,
): HostRoutesSnapshot {
  const lanMatch = /^ws:\/\/([0-9.]+):([1-9]\d{0,4})\/kapibala$/.exec(url);
  const lan =
    lanMatch && isPrivateIpv4(lanMatch[1]!) && Number(lanMatch[2]) <= 65535
      ? { url, updatedAt }
      : undefined;
  const tailscale = isTailnetUrl(url) ? { url, updatedAt } : undefined;
  const relay =
    relayUrl && relayRouteId && isRelayUrl(relayUrl) && isRelayRouteId(relayRouteId)
      ? { url: relayUrl, routeId: relayRouteId, updatedAt }
      : undefined;
  return {
    revision: 0,
    ...(lan ? { lan } : {}),
    ...(tailscale ? { tailscale } : {}),
    ...(relay ? { relay } : {}),
  };
}

/** 主机名只用于展示；去掉换行并截断，避免把超长文本带进窗口标题。 */
function sanitizeName(name: string): string {
  const trimmed = name.replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : 'Kapibala';
}
