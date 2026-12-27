import { z } from 'zod';
import { RemoteExternalSnapshot } from './methods.js';
import { RemoteMessage } from './view.js';
const id = z.string().min(1).max(256);
/** 订阅身份由信封携带。消息顺序与真实差分水位支持合并更新及缺帧恢复。 */
export const RemoteExternalDelta = RemoteExternalSnapshot.omit({
  messages: true,
  subscriptionId: true,
})
  .extend({
    baseSequence: z.number().int().nonnegative(),
    messageOrder: z.array(id).max(512),
    upsertedMessages: z.array(RemoteMessage).max(512),
    removedMessageIds: z.array(id).max(512),
  })
  .strict();
/** 数据面载荷由主进程校验后进入页面。 */
export type RemoteExternalDelta = z.infer<typeof RemoteExternalDelta>;
