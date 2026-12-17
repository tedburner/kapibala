import type { RemoteDeviceGrant, RemoteGrantsSync } from '../../shared/remote-contracts.js';
import type { RemoteBindResult, RemoteConnectionBind } from '../../shared/remote-contracts.js';
import type { ControlIdentity } from '../../shared/wire-peer.js';
import type { Workspaces } from '../workspaces.js';
import type { RemoteAuthorizer } from './host-endpoint.js';

/**
 * agent-host 侧的设备授权镜像。
 * 前置约束：授权真源在主进程（持久文件与配对状态机），本类只保存主进程推送的最新快照；
 *   任何远端都不得通过业务请求扩大自己的授权范围。
 * 失败边界：共享关闭或设备未登记时一律拒绝；撤销与收窄都靠递增 `grantGeneration` 让旧代请求立即失效。
 * 设计取舍：快照整份替换而不是逐条合并——收窄权限必须能在一帧里表达「这个设备现在只剩这些工作区」，
 *   合并语义会让「先加后删」与「只删」不可区分。
 */
export class RemoteGrantStore implements RemoteAuthorizer {
  private revision = -1;
  private sharingEnabled = false;
  private devices = new Map<string, RemoteDeviceGrant>();

  /** 当前授权快照的修订号；未收到任何快照时为 -1。 */
  get currentRevision(): number {
    return this.revision;
  }

  /** 共享是否开启；关闭时远程入口整体不可用，本机功能不受影响。 */
  get sharing(): boolean {
    return this.sharingEnabled;
  }

  /**
   * 应用一份新快照。
   * 前置约束：修订号必须严格递增；重复或回退的快照被忽略，避免乱序推送把旧授权写回去。
   * 设计取舍：允许修订号跨代重置（宿主重启后主进程重新计数），但同一进程内只认递增。
   */
  apply(snapshot: RemoteGrantsSync): Set<string> {
    // 最近活跃时间和其他设备的配对也会推进修订号，只通知目录确实改变的设备。
    const changed = new Set<string>();
    if (snapshot.revision <= this.revision) return changed;
    for (const next of snapshot.devices) {
      const previous = this.devices.get(next.deviceKey);
      if (
        previous &&
        (previous.allWorkspaces !== next.allWorkspaces ||
          previous.workspaces.length !== next.workspaces.length ||
          next.workspaces.some((id) => !previous.workspaces.includes(id)))
      )
        changed.add(next.deviceKey);
    }
    this.revision = snapshot.revision;
    this.sharingEnabled = snapshot.sharingEnabled;
    this.devices = new Map(snapshot.devices.map((device) => [device.deviceKey, device]));
    return changed;
  }

  /** 按设备公钥指纹读取授权；未登记或已撤销返回 undefined。 */
  device(deviceKey: string): RemoteDeviceGrant | undefined {
    return this.devices.get(deviceKey);
  }

  /** 范围判定只检查授权快照，全选仍需由宿主复核物理根和信任。 */
  private inScope(deviceKey: string, workspaceId: string): boolean {
    const device = this.devices.get(deviceKey);
    return (
      this.sharingEnabled &&
      !!device &&
      (device.allWorkspaces === true || device.workspaces.includes(workspaceId))
    );
  }

  /** 直接请求和摘要通知共用实时检查，禁止猜测未登记或未信任项目的标识来访问。 */
  allowsWorkspace(deviceKey: string, workspaceId: string, spaces: Workspaces): boolean {
    return this.inScope(deviceKey, workspaceId) && spaces.isShareable(workspaceId);
  }

  /** list 已复核物理根和信任，批量投影只传 ID 与显示名，不重复读取配置文件。 */
  listWorkspaces(deviceKey: string, spaces: Workspaces) {
    return {
      workspaces: spaces
        .list()
        .filter((workspace) => workspace.trusted && this.inScope(deviceKey, workspace.id))
        .map(({ id, name }) => ({ id, name })),
    };
  }

  /**
   * 设备是否可以发起运行；观察能力不受此限制。
   * 前置约束：共享总开关在此显式判定，不依赖主进程在关闭时推送空设备快照的时序，避免快照延迟或异常时放行。
   */
  allowsSend(deviceKey: string): boolean {
    return this.sharingEnabled && this.devices.get(deviceKey)?.canSend === true;
  }

  /** 设备是否可以结算审批；关闭后只能在本机处理。与 `allowsSend` 同样显式检查共享总开关。 */
  allowsApprove(deviceKey: string): boolean {
    return this.sharingEnabled && this.devices.get(deviceKey)?.canApprove === true;
  }

  /**
   * 传输层认证后的业务准入判定。
   * 前置约束：只信任传入连接的身份材料，声明内容与授权结论无关。
   * 失败边界：共享关闭、设备未登记、授权代际未知都返回固定拒绝码，不区分「存在但被撤销」与「从未存在」。
   */
  authorize(bind: RemoteConnectionBind, _generation: ControlIdentity): Promise<RemoteBindResult> {
    if (!this.sharingEnabled)
      return Promise.resolve({ status: 'rejected', code: 'REMOTE_DISABLED' } as const);
    const device = this.devices.get(bind.deviceKey);
    if (!device)
      return Promise.resolve({ status: 'rejected', code: 'REMOTE_UNAUTHORIZED' } as const);
    return Promise.resolve({
      status: 'authorized',
      grantGeneration: device.grantGeneration,
    } as const);
  }
}
