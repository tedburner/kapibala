import type { RemoteTransport } from '../../shared/remote-contracts.js';
import type { LoadedHistory } from './history.js';
import type { RemoteCallContext } from './host-endpoint.js';

/** 一个已附着会话的远程订阅；与本地 `slot.view` 完全独立，互不覆盖。 */
export interface Subscription {
  readonly id: string;
  readonly connectionId: string;
  readonly deviceKey: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly conversationId: string;
  readonly transport: RemoteTransport;
  readonly history: LoadedHistory;
  title: string;
  sessionEpoch: number;
  seq: number;
  /** 当前数据源槽位；缺省表示只从落盘历史读取。 */
  slotId?: string;
  stopWatch: () => void;
  unsubscribeEvents?: () => void;
  /** 是否还能继续追加增量；槽位释放后转为只读历史视图。 */
  live: boolean;
}

/** 订阅和槽位都可能因断线而更换，回执仅在同设备、同宿主与同历史代际内可重查。 */
export function operationScope(ctx: RemoteCallContext, sub: Subscription, id: string): string {
  return JSON.stringify([
    ctx.generation.hostInstanceId,
    ctx.generation.controlEpoch,
    sub.deviceKey,
    sub.workspaceId,
    sub.conversationId,
    sub.history.epoch,
    sub.sessionEpoch,
    id,
  ]);
}
