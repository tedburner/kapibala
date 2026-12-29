import { z } from 'zod';
/** 远端只能凭现有原生会话订阅读取进度，严禁指定会话路径或传入控制动作。 */
export const RemoteSwarmParams = z.strictObject({ subscriptionId: z.string().min(1).max(256) });
const count = z.number().int().nonnegative();
/** 不透出成员正文、文件、检查点或工具审批信息。 */
export const RemoteSwarmResult = z.strictObject({
  run: z
    .strictObject({
      id: z.string().uuid(),
      revision: count,
      status: z.enum([
        'preview',
        'running',
        'pausing',
        'paused',
        'needs_user',
        'cancelled',
        'ready_for_review',
      ]),
      total: count.max(7),
      done: count.max(7),
      tokens: count,
    })
    .nullable(),
});
/** 每个投影只适用于发起请求的同一订阅。 */
export type RemoteSwarmProgress = z.infer<typeof RemoteSwarmResult>['run'];
