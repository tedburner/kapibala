import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  type RelayRouteEvent,
  isRelayRouteId,
  isRelayUrl,
  isTailnetUrl,
  normalizeRelayUrl,
} from '@kiturone/kapibala-protocol/remote';
import {
  type RemoteDeviceGrant,
  RemoteGrantsSync,
  type RemoteSharingPatch,
  type RemoteSharingSettings,
} from '../../shared/remote-contracts.js';
import { PrivateRemoteFile } from './private-file.js';
import { RemoteRelaySecretStore } from './relay-secrets.js';

/** 全局共享开关与能力上限；渲染层与主进程共用同一份结构定义。 */
export type SharingSettings = RemoteSharingSettings;

/** 一台已配对设备；`generation` 每次撤销或收窄都会推进，旧连接据此立即失效。 */
export interface PairedDevice {
  readonly deviceKey: string;
  readonly deviceName: string;
  readonly workspaces: string[];
  readonly canSend: boolean;
  readonly canApprove: boolean;
  readonly restrictSend?: boolean;
  readonly restrictApprove?: boolean;
  readonly restrictWorkspaces?: boolean;
  readonly pairedAt: number;
  generation: number;
  lastSeenAt?: number;
}

interface StoredGrants {
  readonly version: 1 | 2;
  readonly routeRevision?: number;
  readonly relayCredentialId?: string;
  readonly sharing: SharingSettings;
  readonly devices: PairedDevice[];
}

const GRANTS_FILE = 'grants.json';
/** 持久授权与 IPC 快照共用同一设备上限，避免写入成功但同步失败。 */
const MAX_PAIRED_DEVICES = 64;

/** 授权快照与设备摘要共用交集规则，全选也不能覆盖单独收窄的设备权限。 */
export function workspaceScope(sharing: SharingSettings, device: PairedDevice) {
  const allWorkspaces = sharing.allWorkspaces && !device.restrictWorkspaces;
  const workspaces = sharing.allWorkspaces
    ? allWorkspaces
      ? []
      : [...device.workspaces]
    : device.workspaces.filter((id) => sharing.workspaces.includes(id));
  return { allWorkspaces, workspaces };
}

/**
 * 持久授权存储。
 * 前置约束：授权真源只在这里；agent-host 只接收派生快照，渲染层只能通过固定 IPC 修改。
 * 失败边界：文件损坏或权限不当一律抛 REMOTE_STORAGE_UNAVAILABLE 并保持共享关闭——
 *   「读不到授权」绝不能退化成「全部放行」。
 * 设计取舍：写入走临时文件 + 原子替换，避免崩溃留下半份授权；每次修改都推进 `revision`，
 *   让 agent-host 能识别乱序或重复推送。
 */
export class RemoteGrantStore {
  private state: StoredGrants;
  private revisionCounter = 0;

  private readonly file: PrivateRemoteFile;
  private readonly secrets: RemoteRelaySecretStore;

  constructor(homeDirectory: string) {
    this.file = new PrivateRemoteFile(join(homeDirectory, '.kapibala', 'remote', GRANTS_FILE));
    this.state = this.read();
    this.secrets = new RemoteRelaySecretStore(homeDirectory);
  }

  /** 只供主进程建隧道使用，令牌和引用均不进入共享快照。 */
  relayToken(): string | undefined {
    return this.secrets.token(this.state.relayCredentialId, this.state.sharing.relayUrl);
  }

  /** 邀请与直连同步使用同一份备用路由，缺少同源凭据时显式撤销旧路径。 */
  relayRoute(): RelayRouteEvent {
    const { relayUrl, relayRouteId } = this.state.sharing;
    return relayUrl && relayRouteId && this.relayToken() ? { relayUrl, relayRouteId } : null;
  }

  /** 已落盘的监听拓扑修订，旧格式首次启动前视为零。 */
  get routeRevision(): number {
    return this.state.routeRevision ?? 0;
  }

  /** 每次监听拓扑改变先持久化单调修订。进程重启或时钟回拨均不能让已撤销的地址重新生效。 */
  advanceRoutes(): void {
    const routeRevision = Math.max(Date.now(), this.routeRevision + 1);
    if (!Number.isSafeInteger(routeRevision)) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    this.write({ ...this.state, routeRevision });
  }

  /** 当前共享设置副本。 */
  get sharing(): SharingSettings {
    return { ...this.state.sharing, workspaces: [...this.state.sharing.workspaces] };
  }

  /** 已配对设备副本，按配对时间排序。 */
  get devices(): PairedDevice[] {
    return [...this.state.devices].sort((a, b) => a.pairedAt - b.pairedAt);
  }

  /** 共享是否对任意设备开放；关闭时远程入口整体不可用。 */
  get enabled(): boolean {
    return this.state.sharing.enabled;
  }

  /** 按设备指纹读取授权。 */
  device(deviceKey: string): PairedDevice | undefined {
    return this.state.devices.find((device) => device.deviceKey === deviceKey);
  }

  /** 更新共享开关与能力上限；显式关闭会同时让所有连接失效。 */
  updateSharing(patch: RemoteSharingPatch): SharingSettings {
    if (patch.tailnetUrl && !isTailnetUrl(patch.tailnetUrl)) throw new Error('INVALID_REQUEST');
    let nextRelayUrl = this.state.sharing.relayUrl;
    if (patch.relayUrl !== undefined) {
      if (patch.relayUrl === '') {
        nextRelayUrl = undefined;
      } else {
        const normalized = normalizeRelayUrl(patch.relayUrl);
        if (!normalized) throw new Error('INVALID_RELAY_URL');
        nextRelayUrl = normalized;
      }
    }
    const changedOrigin = nextRelayUrl !== this.state.sharing.relayUrl;
    const token = patch.relayToken?.trim();
    if (changedOrigin && nextRelayUrl && !token) throw new Error('RELAY_TOKEN_REQUIRED');
    if (token && !nextRelayUrl) throw new Error('INVALID_RELAY_URL');
    let nextRelayRouteId = this.state.sharing.relayRouteId;
    if (!nextRelayUrl) nextRelayRouteId = undefined;
    else if (changedOrigin || patch.resetRelayRoute || !nextRelayRouteId)
      nextRelayRouteId = randomBytes(16).toString('hex');
    const nextTailnetUrl =
      patch.tailnetUrl === undefined
        ? this.state.sharing.tailnetUrl
        : patch.tailnetUrl || undefined;
    const next: SharingSettings = {
      allWorkspaces: patch.allWorkspaces ?? this.state.sharing.allWorkspaces,
      enabled: patch.enabled ?? this.state.sharing.enabled,
      canSend: patch.canSend ?? this.state.sharing.canSend,
      canApprove: patch.canApprove ?? this.state.sharing.canApprove,
      workspaces: patch.workspaces ? [...new Set(patch.workspaces)] : this.state.sharing.workspaces,
      ...(nextTailnetUrl ? { tailnetUrl: nextTailnetUrl } : {}),
      ...(nextTailnetUrl &&
      (patch.allowLanAlongsideTailnet ?? this.state.sharing.allowLanAlongsideTailnet) === true
        ? { allowLanAlongsideTailnet: true }
        : {}),
      ...(nextRelayUrl ? { relayUrl: nextRelayUrl } : {}),
      ...(nextRelayRouteId ? { relayRouteId: nextRelayRouteId } : {}),
    };
    const previous = this.state.sharing;
    const devices = this.state.devices.map((device) => {
      const reduced =
        (previous.allWorkspaces && !next.allWorkspaces) ||
        (!next.enabled && previous.enabled) ||
        (device.canSend && previous.canSend && !next.canSend) ||
        (device.canApprove && previous.canApprove && !next.canApprove) ||
        (!next.allWorkspaces &&
          device.workspaces.some(
            (id) => previous.workspaces.includes(id) && !next.workspaces.includes(id),
          ));
      return {
        ...device,
        // 未单独收窄工作区的设备跟随全局共享工作区，避免先配对后勾选工作区时永久为空。
        workspaces: device.restrictWorkspaces ? device.workspaces : [...next.workspaces],
        canSend: next.canSend && !device.restrictSend,
        canApprove: next.canApprove && !device.restrictApprove,
        generation: device.generation + (reduced ? 1 : 0),
      };
    });
    const commit = (relayCredentialId?: string) =>
      this.write({ ...this.state, sharing: next, devices, relayCredentialId });
    if (changedOrigin || token !== undefined) {
      this.secrets.replace(this.state.relayCredentialId, nextRelayUrl, token ?? '', commit);
    } else commit(this.state.relayCredentialId);
    return this.sharing;
  }

  /** 登记一台新配对设备；已存在时只更新名称与工作区集合。 */
  pairDevice(input: {
    deviceKey: string;
    deviceName: string;
    workspaces: string[];
  }): PairedDevice {
    const deviceName = input.deviceName.trim();
    if (!deviceName) throw new Error('INVALID_REQUEST');
    const existing = this.device(input.deviceKey);
    if (existing) {
      const next: PairedDevice = {
        ...existing,
        deviceName,
        workspaces: [...new Set(input.workspaces)],
        generation: existing.generation + 1,
      };
      this.replace(next);
      return next;
    }
    if (this.state.devices.length >= MAX_PAIRED_DEVICES) throw new Error('DEVICE_LIMIT_REACHED');
    // 未单独收窄的设备跟随全局开关，配对本身不授予任何新能力。
    const device: PairedDevice = {
      deviceKey: input.deviceKey,
      deviceName,
      workspaces: [...new Set(input.workspaces)],
      canSend: this.state.sharing.canSend,
      canApprove: this.state.sharing.canApprove,
      pairedAt: Date.now(),
      generation: 1,
    };
    this.write({ ...this.state, devices: [...this.state.devices, device] });
    return device;
  }

  /** 撤销一台设备；推进代际使已建立连接立即失效。 */
  revoke(deviceKey: string): boolean {
    const device = this.device(deviceKey);
    if (!device) return false;
    this.write({
      ...this.state,
      devices: this.state.devices.filter((item) => item.deviceKey !== deviceKey),
    });
    return true;
  }

  /** 收窄或扩大某台设备的能力；代际随之推进。 */
  updateDevice(
    deviceKey: string,
    patch: Partial<Pick<PairedDevice, 'deviceName' | 'workspaces' | 'canSend' | 'canApprove'>>,
  ): PairedDevice | undefined {
    const device = this.device(deviceKey);
    if (!device) return undefined;
    const next: PairedDevice = {
      ...device,
      ...patch,
      ...(patch.canSend !== undefined ? { restrictSend: !patch.canSend } : {}),
      ...(patch.canApprove !== undefined ? { restrictApprove: !patch.canApprove } : {}),
      ...(patch.workspaces !== undefined ? { restrictWorkspaces: true } : {}),
      workspaces: patch.workspaces ? [...new Set(patch.workspaces)] : device.workspaces,
      generation: device.generation + 1,
    };
    this.replace(next);
    return next;
  }

  /** 记录一次成功连接；只更新最近活跃时间，不推进代际。 */
  touch(deviceKey: string): void {
    const device = this.device(deviceKey);
    if (!device) return;
    this.replace({ ...device, lastSeenAt: Date.now() });
  }

  /** 派生 agent-host 需要的授权快照；工作区与能力都按全局上限收窄。 */
  snapshot(): RemoteGrantsSync {
    return this.snapshotFor(this.state, this.revisionCounter);
  }

  private snapshotFor(
    state: StoredGrants,
    revision: number,
    forceEnabled = false,
  ): RemoteGrantsSync {
    const sharing = state.sharing;
    const devices: RemoteDeviceGrant[] = state.devices.map((device) => ({
      deviceKey: device.deviceKey,
      deviceName: device.deviceName,
      grantGeneration: device.generation,
      ...workspaceScope(sharing, device),
      canSend: sharing.canSend && device.canSend === true,
      canApprove: sharing.canApprove && device.canApprove === true,
    }));
    return {
      kind: 'grants',
      revision,
      sharingEnabled: forceEnabled || sharing.enabled,
      devices: forceEnabled || sharing.enabled ? devices : [],
    };
  }

  private replace(device: PairedDevice): void {
    this.write({
      ...this.state,
      devices: this.state.devices.map((item) =>
        item.deviceKey === device.deviceKey ? device : item,
      ),
    });
  }

  private read(): StoredGrants {
    const raw = this.file.read();
    const empty: StoredGrants = {
      version: 2,
      sharing: {
        enabled: false,
        allWorkspaces: false,
        workspaces: [],
        canSend: false,
        canApprove: false,
      },
      devices: [],
    };
    if (raw === undefined) return empty;
    try {
      const parsed = JSON.parse(raw) as StoredGrants;
      if (
        (parsed.version !== 1 && parsed.version !== 2) ||
        (parsed.routeRevision !== undefined &&
          (!Number.isSafeInteger(parsed.routeRevision) || parsed.routeRevision < 0)) ||
        !parsed.sharing ||
        (parsed.sharing.tailnetUrl !== undefined &&
          (typeof parsed.sharing.tailnetUrl !== 'string' ||
            (parsed.sharing.tailnetUrl !== '' && !isTailnetUrl(parsed.sharing.tailnetUrl)))) ||
        (parsed.sharing.relayUrl !== undefined &&
          (typeof parsed.sharing.relayUrl !== 'string' ||
            (parsed.sharing.relayUrl !== '' && !isRelayUrl(parsed.sharing.relayUrl)))) ||
        (parsed.sharing.relayRouteId !== undefined &&
          (typeof parsed.sharing.relayRouteId !== 'string' ||
            (parsed.sharing.relayRouteId !== '' &&
              !isRelayRouteId(parsed.sharing.relayRouteId)))) ||
        !Array.isArray(parsed.devices) ||
        parsed.devices.length > MAX_PAIRED_DEVICES ||
        parsed.devices.some(
          (device) =>
            typeof device?.deviceKey !== 'string' ||
            !/^[0-9a-f]{64}$/.test(device.deviceKey) ||
            !Number.isSafeInteger(device.generation) ||
            device.generation < 0 ||
            typeof device.deviceName !== 'string' ||
            device.deviceName.length === 0 ||
            device.deviceName.length > 120 ||
            !Array.isArray(device.workspaces) ||
            device.workspaces.some((id) => typeof id !== 'string'),
        )
      )
        throw new Error('REMOTE_STORAGE_UNAVAILABLE');
      return {
        version: 2,
        routeRevision: parsed.routeRevision,
        relayCredentialId: parsed.relayCredentialId,
        sharing: {
          ...(parsed.sharing.tailnetUrl && parsed.sharing.allowLanAlongsideTailnet === true
            ? { allowLanAlongsideTailnet: true }
            : {}),
          ...(parsed.sharing.tailnetUrl ? { tailnetUrl: parsed.sharing.tailnetUrl } : {}),
          ...(parsed.sharing.relayUrl
            ? { relayUrl: normalizeRelayUrl(parsed.sharing.relayUrl)! }
            : {}),
          ...(parsed.sharing.relayRouteId ? { relayRouteId: parsed.sharing.relayRouteId } : {}),
          enabled: parsed.sharing.enabled === true,
          allWorkspaces: parsed.sharing.allWorkspaces === true,
          workspaces: Array.isArray(parsed.sharing.workspaces) ? parsed.sharing.workspaces : [],
          // 旧格式无法区分默认开启与用户显式同意，升级后要求分别授权。
          canSend: parsed.version === 2 && parsed.sharing.canSend === true,
          canApprove: parsed.version === 2 && parsed.sharing.canApprove === true,
        },
        devices: parsed.devices.map((device) => ({
          ...device,
          canSend: parsed.version === 2 && device.canSend === true,
          canApprove: parsed.version === 2 && device.canApprove === true,
          restrictSend:
            device.restrictSend === true || (parsed.version === 1 && device.canSend !== true),
          restrictApprove:
            device.restrictApprove === true || (parsed.version === 1 && device.canApprove !== true),
        })),
      };
    } catch {
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }

  /**
   * 先校验完整候选授权快照，再提交磁盘并发布新授权。
   * 失败边界：候选快照不满足 IPC 契约时在写盘前拒绝，不推进修订号也不影响现有连接；
   *   磁盘写入失败时保留可重试的设备列表，立即发布更高版本的关闭快照。
   */
  private write(next: StoredGrants): void {
    if (next.devices.length > MAX_PAIRED_DEVICES) throw new Error('DEVICE_LIMIT_REACHED');
    const candidate = this.snapshotFor(next, this.revisionCounter + 1, true);
    if (!RemoteGrantsSync.safeParse(candidate).success) throw new Error('INVALID_REQUEST');
    this.revisionCounter++;
    try {
      this.file.replace(next);
      this.state = next;
    } catch {
      this.state = { ...this.state, sharing: { ...this.state.sharing, enabled: false } };
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }
}
