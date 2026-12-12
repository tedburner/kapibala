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
import { isTailnetUrl } from '@kiturone/kapibala-protocol/remote';
import type {
  RemoteDeviceGrant,
  RemoteGrantsSync,
  RemoteSharingSettings,
} from '../../shared/remote-contracts.js';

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
  readonly pairedAt: number;
  generation: number;
  lastSeenAt?: number;
}

interface StoredGrants {
  readonly version: 1 | 2;
  readonly sharing: SharingSettings;
  readonly devices: PairedDevice[];
}

const GRANTS_FILE = 'grants.json';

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

  constructor(private readonly homeDirectory: string) {
    this.state = this.read();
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
  updateSharing(patch: Partial<SharingSettings>): SharingSettings {
    if (patch.tailnetUrl && !isTailnetUrl(patch.tailnetUrl)) throw new Error('INVALID_REQUEST');
    const next: SharingSettings = {
      ...this.state.sharing,
      ...patch,
      workspaces: patch.workspaces ? [...new Set(patch.workspaces)] : this.state.sharing.workspaces,
    };
    const previous = this.state.sharing;
    const devices = this.state.devices.map((device) => {
      const reduced =
        (!next.enabled && previous.enabled) ||
        (device.canSend && previous.canSend && !next.canSend) ||
        (device.canApprove && previous.canApprove && !next.canApprove) ||
        device.workspaces.some(
          (id) => previous.workspaces.includes(id) && !next.workspaces.includes(id),
        );
      return {
        ...device,
        canSend: next.canSend && !device.restrictSend,
        canApprove: next.canApprove && !device.restrictApprove,
        generation: device.generation + (reduced ? 1 : 0),
      };
    });
    this.write({ ...this.state, sharing: next, devices });
    return this.sharing;
  }

  /** 登记一台新配对设备；已存在时只更新名称与工作区集合。 */
  pairDevice(input: {
    deviceKey: string;
    deviceName: string;
    workspaces: string[];
  }): PairedDevice {
    const existing = this.device(input.deviceKey);
    if (existing) {
      const next: PairedDevice = {
        ...existing,
        deviceName: input.deviceName,
        workspaces: [...new Set(input.workspaces)],
        generation: existing.generation + 1,
      };
      this.replace(next);
      return next;
    }
    // 未单独收窄的设备跟随全局开关，配对本身不授予任何新能力。
    const device: PairedDevice = {
      deviceKey: input.deviceKey,
      deviceName: input.deviceName,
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
    const sharing = this.state.sharing;
    const devices: RemoteDeviceGrant[] = this.state.devices.map((device) => ({
      deviceKey: device.deviceKey,
      deviceName: device.deviceName,
      grantGeneration: device.generation,
      workspaces: device.workspaces.filter((id) => sharing.workspaces.includes(id)),
      canSend: sharing.canSend && device.canSend === true,
      canApprove: sharing.canApprove && device.canApprove === true,
    }));
    return {
      kind: 'grants',
      revision: this.revisionCounter,
      sharingEnabled: sharing.enabled,
      devices: sharing.enabled ? devices : [],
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
    const directory = dirname(this.file);
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const empty: StoredGrants = {
      version: 2,
      sharing: { enabled: false, workspaces: [], canSend: false, canApprove: false },
      devices: [],
    };
    if (!existsSync(this.file)) return empty;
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
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as StoredGrants;
      if (
        (parsed.version !== 1 && parsed.version !== 2) ||
        !parsed.sharing ||
        (parsed.sharing.tailnetUrl !== undefined &&
          (typeof parsed.sharing.tailnetUrl !== 'string' ||
            (parsed.sharing.tailnetUrl !== '' && !isTailnetUrl(parsed.sharing.tailnetUrl)))) ||
        !Array.isArray(parsed.devices)
      )
        throw new Error('REMOTE_STORAGE_UNAVAILABLE');
      return {
        version: 2,
        sharing: {
          ...(parsed.sharing.tailnetUrl ? { tailnetUrl: parsed.sharing.tailnetUrl } : {}),
          enabled: parsed.sharing.enabled === true,
          workspaces: Array.isArray(parsed.sharing.workspaces) ? parsed.sharing.workspaces : [],
          // 旧格式无法区分默认开启与用户显式同意，升级后要求分别授权。
          canSend: parsed.version === 2 && parsed.sharing.canSend === true,
          canApprove: parsed.version === 2 && parsed.sharing.canApprove === true,
        },
        devices: parsed.devices
          .filter(
            (device) =>
              typeof device?.deviceKey === 'string' &&
              typeof device?.deviceName === 'string' &&
              Array.isArray(device?.workspaces),
          )
          .map((device) => ({
            ...device,
            canSend: parsed.version === 2 && device.canSend === true,
            canApprove: parsed.version === 2 && device.canApprove === true,
            restrictSend:
              device.restrictSend === true || (parsed.version === 1 && device.canSend !== true),
            restrictApprove:
              device.restrictApprove === true ||
              (parsed.version === 1 && device.canApprove !== true),
          })),
      };
    } catch {
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }

  /** 先提交磁盘再发布新授权。写失败保留可重试的设备列表，立即发布更高版本的关闭快照。 */
  private write(next: StoredGrants): void {
    this.revisionCounter++;
    const temporary = `${this.file}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
      renameSync(temporary, this.file);
      this.state = next;
    } catch {
      this.state = { ...this.state, sharing: { ...this.state.sharing, enabled: false } };
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }

  private get file(): string {
    return join(this.homeDirectory, '.kapibala', 'remote', GRANTS_FILE);
  }
}
