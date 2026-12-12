import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256Hex } from '@kiturone/kapibala-protocol/noise';

/** 访问端视角的一台已配对主机；只持有主机公钥，不保存任何主机侧私钥。 */
export interface PairedHost {
  /** 主机静态公钥的 SHA-256 十六进制；作为配对记录、窗口与连接登记的主键。 */
  readonly hostId: string;
  readonly name: string;
  /** 配对时写入的连接地址（`ws://私网地址:端口` 或 `wss://主机名`）。 */
  readonly url: string;
  readonly hostStaticKey: Uint8Array;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

interface StoredHost {
  readonly hostId: string;
  readonly name: string;
  readonly url: string;
  readonly hostStaticKey: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

interface StoredHosts {
  readonly version: 1;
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

  constructor(private readonly homeDirectory: string) {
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
   * 写入一条配对记录；同一主机重复配对时更新名称与地址并保留原配对时间。
   * 失败边界：达到上限时抛 REMOTE_HOST_LIMIT，调用方在设置页提示先移除不再使用的主机。
   */
  upsert(input: {
    name: string;
    url: string;
    hostStaticKey: Uint8Array;
    at?: number;
  }): PairedHost {
    if (input.hostStaticKey.length !== 32) throw new Error('REMOTE_HOST_KEY_INVALID');
    const hostId = sha256Hex(input.hostStaticKey);
    const existing = this.state.hosts.find((host) => host.hostId === hostId);
    if (!existing && this.state.hosts.length >= MAX_HOSTS) throw new Error('REMOTE_HOST_LIMIT');
    const record: StoredHost = {
      hostId,
      name: sanitizeName(input.name),
      url: input.url,
      hostStaticKey: Buffer.from(input.hostStaticKey).toString('base64url'),
      pairedAt: existing?.pairedAt ?? input.at ?? Date.now(),
      lastSeenAt: existing?.lastSeenAt ?? null,
    };
    this.state = {
      version: 1,
      hosts: existing
        ? this.state.hosts.map((host) => (host.hostId === hostId ? record : host))
        : [...this.state.hosts, record],
    };
    this.write();
    return this.decode(record);
  }

  /** 记录一次认证成功；只推进最近活跃时间，不影响配对本身。 */
  touch(hostId: string, at = Date.now()): void {
    const existing = this.state.hosts.find((host) => host.hostId === hostId);
    if (!existing) return;
    this.state = {
      version: 1,
      hosts: this.state.hosts.map((host) =>
        host.hostId === hostId ? { ...host, lastSeenAt: at } : host,
      ),
    };
    this.write();
  }

  /** 删除一条配对记录；返回是否真的删掉了。 */
  remove(hostId: string): boolean {
    const next = this.state.hosts.filter((host) => host.hostId !== hostId);
    if (next.length === this.state.hosts.length) return false;
    this.state = { version: 1, hosts: next };
    this.write();
    return true;
  }

  private decode(host: StoredHost): PairedHost {
    return {
      hostId: host.hostId,
      name: host.name,
      url: host.url,
      hostStaticKey: new Uint8Array(Buffer.from(host.hostStaticKey, 'base64url')),
      pairedAt: host.pairedAt,
      lastSeenAt: host.lastSeenAt,
    };
  }

  private read(): StoredHosts {
    const directory = dirname(this.file);
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!existsSync(this.file)) return { version: 1, hosts: [] };
    if (process.platform !== 'win32') {
      const mode = statSync(this.file).mode & 0o777;
      if (mode !== 0o600 && mode !== 0o400) {
        try {
          chmodSync(this.file, 0o600);
        } catch {
          throw new Error('REMOTE_STORAGE_UNAVAILABLE');
        }
      }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as StoredHosts;
      if (parsed.version !== 1 || !Array.isArray(parsed.hosts))
        throw new Error('REMOTE_STORAGE_UNAVAILABLE');
      return {
        version: 1,
        hosts: parsed.hosts.filter(
          (host) =>
            typeof host?.hostId === 'string' &&
            /^[0-9a-f]{64}$/.test(host.hostId) &&
            typeof host.url === 'string' &&
            typeof host.hostStaticKey === 'string' &&
            typeof host.pairedAt === 'number',
        ),
      };
    } catch {
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }

  private write(): void {
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  private get file(): string {
    return join(this.homeDirectory, '.kapibala', 'remote', HOSTS_FILE);
  }
}

/** 主机名只用于展示；去掉换行并截断，避免把超长文本带进窗口标题。 */
function sanitizeName(name: string): string {
  const trimmed = name.replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : 'Kapibala';
}
