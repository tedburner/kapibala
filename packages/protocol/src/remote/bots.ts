import { z } from 'zod';

const count = z.number().int().nonnegative();

/** 远端只读 Bot 摘要；仅聚合当前设备已授权项目的脱敏计数与标题，绝不透出正文、路径或未授权项目信息。 */
export const RemoteBotSummary = z.strictObject({
  botId: z.string().min(1).max(256),
  name: z.string().min(1).max(128),
  status: z.enum(['active', 'paused', 'archived']),
  activeRuns: count,
  pendingInboxCount: count,
  pendingProposalCount: count,
  recentTitles: z.array(z.string().max(160)).max(10),
});
export type RemoteBotSummary = z.infer<typeof RemoteBotSummary>;

/** 列出当前设备在已授权项目范围内可见的 Bot 只读摘要。 */
export const RemoteBotsListParams = z.strictObject({});
export const RemoteBotsListResult = z.strictObject({
  bots: z.array(RemoteBotSummary).max(128),
});
export type RemoteBotsListResult = z.infer<typeof RemoteBotsListResult>;

/** 读取单个已授权 Bot 的只读摘要；未授权或不存在一律拒绝。 */
export const RemoteBotsGetSummaryParams = z.strictObject({
  botId: z.string().min(1).max(256),
});
export const RemoteBotsGetSummaryResult = z.strictObject({
  bot: RemoteBotSummary,
});
export type RemoteBotsGetSummaryResult = z.infer<typeof RemoteBotsGetSummaryResult>;

/** 脱敏失效通知：仅提示访问端重新拉取可见摘要，不携带私有内容或项目列表。 */
export const RemoteBotsChangedEvent = z.strictObject({
  revision: count.optional(),
});
export type RemoteBotsChangedEvent = z.infer<typeof RemoteBotsChangedEvent>;
