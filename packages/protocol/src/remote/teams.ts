import { z } from 'zod';

const count = z.number().int().nonnegative();

/** 远端只读 Team 摘要；所有计数均先按设备授权项目逐项过滤再聚合，绝不泄露未授权项目或群聊正文。 */
export const RemoteTeamSummary = z.strictObject({
  teamId: z.string().min(1).max(256),
  name: z.string().min(1).max(128),
  status: z.enum(['active', 'paused', 'archived']),
  memberCount: count,
  visibleThreadCount: count,
  pendingProposalCount: count,
  defaultFormation: z.enum(['parallel', 'relay', 'compete', 'staged_review']),
  defaultChatDispatchMode: z.enum(['lead_only', 'triage']),
});
export type RemoteTeamSummary = z.infer<typeof RemoteTeamSummary>;

/** 列出当前设备已授权项目范围内可见的 Team 只读摘要。 */
export const RemoteTeamsListParams = z.strictObject({});
export const RemoteTeamsListResult = z.strictObject({
  teams: z.array(RemoteTeamSummary).max(128),
});
export type RemoteTeamsListResult = z.infer<typeof RemoteTeamsListResult>;

/** 读取单个已授权 Team 的只读摘要；未授权或不存在一律拒绝。 */
export const RemoteTeamsGetSummaryParams = z.strictObject({
  teamId: z.string().min(1).max(256),
});
export const RemoteTeamsGetSummaryResult = z.strictObject({
  team: RemoteTeamSummary,
});
export type RemoteTeamsGetSummaryResult = z.infer<typeof RemoteTeamsGetSummaryResult>;

/** 脱敏失效通知：仅提示访问端重新拉取可见 Team 摘要，不携带正文或项目列表。 */
export const RemoteTeamsChangedEvent = z.strictObject({
  revision: count.optional(),
});
export type RemoteTeamsChangedEvent = z.infer<typeof RemoteTeamsChangedEvent>;
