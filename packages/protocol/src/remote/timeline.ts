import { z } from 'zod';
import { isPrivateIpv4, isRelayRouteId, isRelayUrl, isTailnetUrl } from './address.js';

const id = z.string().min(1).max(256);
const subscriptionId = z.uuid();
const nonNegInt = z.number().int().nonnegative();

/** 单条 Timeline 增量项类别。 */
export const TIMELINE_ITEM_KINDS = [
  'user_message',
  'assistant_delta',
  'thinking_delta',
  'tool_call',
  'approval_changed',
  'question_changed',
  'turn_settled',
  'system_notice',
] as const;
export type TimelineItemKind = (typeof TIMELINE_ITEM_KINDS)[number];

/**
 * 单条 Timeline 增量记录。
 *
 * 前置约束：
 * - `seq` 为提交水位，同会话同代严格单调；`itemIndex` 区分同一次提交投影出的多项，保证客户端幂等去重；
 * - 文本与工具负载必须在提交/投影边界完成长度裁剪与脱敏，禁止将未裁剪大串或超限 data URL 写入网络帧。
 */
export const TimelineItem = z
  .object({
    sessionId: id,
    epoch: nonNegInt,
    seq: nonNegInt,
    itemIndex: nonNegInt.default(0),
    turnId: id,
    kind: z.enum(TIMELINE_ITEM_KINDS),
    messageId: id.optional(),
    blockId: id.optional(),
    toolCallId: id.optional(),
    /** 文本片段（用于 `user_message` / `assistant_delta` / `thinking_delta` / `system_notice`）。 */
    text: z.string().optional(),
    /** 截断标记：当正文因预算上限被裁切时置为 true。 */
    truncated: z.boolean().optional(),
    /** 结构化负载（工具状态、审批卡片、提问状态或回合结算摘要）。 */
    payload: z.record(z.string(), z.unknown()).optional(),
    /** 工具调用终态标记：终态后迟到的非终态更新必须被忽略。 */
    terminal: z.boolean().optional(),
    createdAt: nonNegInt,
  })
  .strict();
export type TimelineItem = z.infer<typeof TimelineItem>;

/** `timeline.subscribe` 请求参数；`readonly` 模式供切回候选连接预热追赶使用。 */
export const TimelineSubscribeParams = z
  .object({
    sessionId: id,
    workspaceId: id.optional(),
    mode: z.enum(['live', 'readonly']).optional(),
  })
  .strict();
export type TimelineSubscribeParams = z.infer<typeof TimelineSubscribeParams>;

/** `timeline.subscribe` 响应：在服务端串行边界固定当前代际、投影标识与头水位。 */
export const TimelineSubscribeResult = z
  .object({
    subscriptionId,
    sessionId: id,
    epoch: nonNegInt,
    projectionId: id,
    headSeq: nonNegInt,
  })
  .strict();
export type TimelineSubscribeResult = z.infer<typeof TimelineSubscribeResult>;

/** `timeline.unsubscribe` 请求与响应。 */
export const TimelineUnsubscribeParams = z.object({ subscriptionId }).strict();
export type TimelineUnsubscribeParams = z.infer<typeof TimelineUnsubscribeParams>;
export const TimelineUnsubscribeResult = z.object({ unsubscribed: z.boolean() }).strict();
export type TimelineUnsubscribeResult = z.infer<typeof TimelineUnsubscribeResult>;

/**
 * `timeline.fetch` 请求参数。
 * 前置约束：增量恢复必须同时提供 `epoch`、`projectionId` 与 `afterSeq`，禁止仅凭数字游标跨代读取。
 */
export const TimelineFetchParams = z
  .object({
    subscriptionId,
    sessionId: id,
    epoch: nonNegInt.optional(),
    projectionId: id.optional(),
    afterSeq: nonNegInt.optional(),
    pageToken: z.string().min(1).max(512).optional(),
    limit: z.number().int().positive().max(40).optional(),
  })
  .strict();
export type TimelineFetchParams = z.infer<typeof TimelineFetchParams>;

/** `timeline.fetch` 响应：`delta` 按覆盖水位推进，`reset` 供客户端暂存权威基线并原子替换。 */
export const TimelineFetchResult = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('delta'),
      epoch: nonNegInt,
      projectionId: id,
      headSeq: nonNegInt,
      prevSeq: nonNegInt,
      throughSeq: nonNegInt,
      items: z.array(TimelineItem).max(40),
      hasMore: z.boolean(),
      nextPageToken: z.string().min(1).max(512).optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('reset'),
      reason: z.enum([
        'initial',
        'epoch_mismatch',
        'cursor_expired',
        'cursor_ahead',
        'projection_changed',
      ]),
      epoch: nonNegInt,
      projectionId: id,
      headSeq: nonNegInt,
      items: z.array(TimelineItem).max(40),
      hasMore: z.boolean(),
      nextPageToken: z.string().min(1).max(512).optional(),
    })
    .strict(),
]);
export type TimelineFetchResult = z.infer<typeof TimelineFetchResult>;

/** `timeline.resume` 请求与响应：客户端追页完成后将订阅从 `catchingUp` 切回 `live`。 */
export const TimelineResumeParams = z
  .object({
    subscriptionId,
    epoch: nonNegInt,
    throughSeq: nonNegInt,
  })
  .strict();
export type TimelineResumeParams = z.infer<typeof TimelineResumeParams>;

export const TimelineResumeResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('live'), headSeq: nonNegInt }).strict(),
  z.object({ status: z.literal('behind'), latestSeq: nonNegInt }).strict(),
  z
    .object({
      status: z.literal('reset'),
      epoch: nonNegInt,
      projectionId: id,
      headSeq: nonNegInt,
    })
    .strict(),
]);
export type TimelineResumeResult = z.infer<typeof TimelineResumeResult>;

/** `timeline.history` 向前翻页请求与响应，独立于实时恢复游标。 */
export const TimelineHistoryParams = z
  .object({
    sessionId: id,
    epoch: nonNegInt,
    projectionId: id,
    before: z.string().min(1).max(512).optional(),
    limit: z.number().int().positive().max(40).optional(),
  })
  .strict();
export type TimelineHistoryParams = z.infer<typeof TimelineHistoryParams>;

export const TimelineHistoryResult = z
  .object({
    epoch: nonNegInt,
    projectionId: id,
    items: z.array(TimelineItem).max(40),
    hasMore: z.boolean(),
    nextBefore: z.string().min(1).max(512).optional(),
  })
  .strict();
export type TimelineHistoryResult = z.infer<typeof TimelineHistoryResult>;

/** `timeline.delta` 推送事件：完整覆盖 `(prevSeq, seq]`，空投影也推进覆盖水位。 */
export const TimelineDeltaEvent = z
  .object({
    sessionId: id,
    epoch: nonNegInt,
    prevSeq: nonNegInt,
    seq: nonNegInt,
    items: z.array(TimelineItem).max(40),
  })
  .strict();
export type TimelineDeltaEvent = z.infer<typeof TimelineDeltaEvent>;

/** `timeline.resyncRequired` 推送事件：背压恢复后通知客户端追页至 `latestSeq`。 */
export const TimelineResyncRequiredEvent = z
  .object({
    sessionId: id,
    epoch: nonNegInt,
    latestSeq: nonNegInt,
  })
  .strict();
export type TimelineResyncRequiredEvent = z.infer<typeof TimelineResyncRequiredEvent>;

/** `timeline.invalidated` 推送事件：换代或投影变更时立即作废旧订阅并要求重建基线。 */
export const TimelineInvalidatedEvent = z
  .object({
    sessionId: id,
    epoch: nonNegInt,
    projectionId: id,
    reason: z.enum(['epoch_changed', 'projection_changed', 'grant_narrowed', 'session_closed']),
  })
  .strict();
export type TimelineInvalidatedEvent = z.infer<typeof TimelineInvalidatedEvent>;

/** 校验 LAN 地址（`ws://私网IPv4:端口/kapibala`）。 */
const LanUrlSchema = z.string().refine((value) => {
  const match = /^ws:\/\/([0-9.]+):([1-9]\d{0,4})\/kapibala$/.exec(value);
  return Boolean(match && isPrivateIpv4(match[1]!) && Number(match[2]) <= 65535);
});

/** 单条直连线路记录。 */
export const DirectRouteEntry = z
  .object({
    url: z.string().min(1).max(280),
    updatedAt: nonNegInt,
  })
  .strict();
export type DirectRouteEntry = z.infer<typeof DirectRouteEntry>;

/** LAN 线路记录。 */
export const LanRouteEntry = z
  .object({
    url: LanUrlSchema,
    updatedAt: nonNegInt,
  })
  .strict();
export type LanRouteEntry = z.infer<typeof LanRouteEntry>;

/** Tailscale 线路记录。 */
export const TailscaleRouteEntry = z
  .object({
    url: z.string().refine(isTailnetUrl),
    updatedAt: nonNegInt,
  })
  .strict();
export type TailscaleRouteEntry = z.infer<typeof TailscaleRouteEntry>;

/** Relay 线路记录。 */
export const RelayRouteEntry = z
  .object({
    url: z.string().refine(isRelayUrl),
    routeId: z.string().refine(isRelayRouteId),
    updatedAt: nonNegInt,
  })
  .strict();
export type RelayRouteEntry = z.infer<typeof RelayRouteEntry>;

/**
 * 主机完整路由快照；由已认证主机通过 Noise 加密通道下发，缺失项表示对应线路已撤销。
 * 前置约束：客户端只接受 `revision` 严格递增且来自当前已验证主机的更新。
 */
export const HostRoutesSnapshot = z
  .object({
    revision: nonNegInt,
    lan: LanRouteEntry.optional(),
    tailscale: TailscaleRouteEntry.optional(),
    relay: RelayRouteEntry.optional(),
  })
  .strict();
export type HostRoutesSnapshot = z.infer<typeof HostRoutesSnapshot>;

/** `remote.capabilities` 请求与响应：用于同大版本内的能力特性声明。 */
export const RemoteCapabilitiesParams = z.object({}).strict();
export const RemoteCapabilitiesResult = z
  .object({
    version: z.literal(2),
    hostInstanceId: id.optional(),
    controlEpoch: nonNegInt.optional(),
    features: z.array(z.string().min(1).max(64)).max(64),
    methods: z.array(z.string().min(3).max(64)).max(128),
  })
  .strict();
export type RemoteCapabilitiesResult = z.infer<typeof RemoteCapabilitiesResult>;
