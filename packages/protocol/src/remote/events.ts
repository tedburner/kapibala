import { z } from 'zod';
import { isRelayRouteId, isRelayUrl } from './address.js';

/** 认证后的直连通道可更新备用路由，空值撤销旧路径，未知字段或不完整地址一律拒绝。 */
export const RelayRouteEvent = z
  .object({
    relayUrl: z.string().refine(isRelayUrl),
    relayRouteId: z.string().refine(isRelayRouteId),
  })
  .strict()
  .nullable();
/** 仅用于访问端主进程持久化，不向会话窗口转发。 */
export type RelayRouteEvent = z.infer<typeof RelayRouteEvent>;

/**
 * 主机推送的事件方法名。
 * 前置约束：事件只由主机发出，访问端不得用同名方法反向请求；业务请求一律走 `REMOTE_METHODS`。
 * 设计取舍：连接级事件（服务换代、工作区摘要、模型目录）不带订阅标识，会话增量一定带订阅标识，
 * 两者在协议层用同一套 `emit` 承载，由名字区分归属，避免为「有没有订阅」再发明一种帧。
 */
export const REMOTE_EVENTS = Object.freeze({
  /** 直连授权后的备用中继路由（保留用于单线路兼容更新）。 */
  relayRoute: 'relay.route',
  /** 已认证主机推送的完整多线路路由快照（带持久化递增 revision）。 */
  routesUpdated: 'routes.updated',
  /** 统一增量 Timeline 推送；订阅级，覆盖 `(prevSeq, seq]`。 */
  timelineDelta: 'timeline.delta',
  /** v2 默认完整快照，协商 external_delta 后才使用差分。 */
  externalSnapshotChanged: 'external.snapshotChanged',
  externalDelta: 'external.delta',
  /** 背压恢复后的追页通知；订阅级，单次暂停只发送一次。 */
  timelineResyncRequired: 'timeline.resyncRequired',
  /** 换代或投影失效通知；订阅级，收到后重建基线。 */
  timelineInvalidated: 'timeline.invalidated',
  /** 会话展示增量；订阅级，带 `sessionEpoch` 与单调水位。 */
  sessionEvent: 'session.event',
  /** 一条新的待审批；订阅级。 */
  approvalRequested: 'approval.requested',
  /** 审批已结算或过期；订阅级。 */
  approvalClosed: 'approval.closed',
  /** 订阅失效（水位无法衔接、队列溢出、历史替换）；订阅级，收到后必须重新附着。 */
  sessionInvalidated: 'session.invalidated',
  /** 运行收据变化；订阅级。 */
  runChanged: 'run.changed',
  /** 模型目录修订号变化；连接级，`workspaceId` 维度。 */
  modelChanged: 'model.changed',
  /** 连接级目录变化不携带工作区标识，访问端重新请求授权范围内的列表。 */
  workspaceListChanged: 'workspace.listChanged',
  /** 工作区摘要变化；连接级，不依赖是否附着了会话。 */
  workspaceSummaryChanged: 'workspace.summaryChanged',
  /** Bot 只读摘要失效通知；连接级，仅提示刷新，不携带私有正文。 */
  botsChanged: 'bots.changed',
  /** Team 只读摘要失效通知；连接级，仅提示刷新，不携带正文或项目列表。 */
  teamsChanged: 'teams.changed',
  /** 服务换代；连接级，收到后必须重新认证。 */
  serviceInvalidated: 'service.invalidated',
} as const);

export type RemoteEventName = (typeof REMOTE_EVENTS)[keyof typeof REMOTE_EVENTS];
