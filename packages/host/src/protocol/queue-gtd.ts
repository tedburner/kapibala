import { object } from './object-schema.js';
import type { SessionControl } from './types.js';
/** 会话纠偏须具备控制权，分诊仅写入本地时间戳。 */
export interface QueueRequests {
  'run/steer': SessionControl & { runId: string; messageId: string; input: string };
  'gtd/stateGet': Record<string, never>;
  'gtd/statePatch': {
    sessionId: string;
    settledAt?: number | null;
    viewedAt?: number | null;
    snoozeUntil?: number | null;
  };
}
/** 返回消费回执和服务端确认的稀疏分诊水位。 */
export interface QueueResults {
  'run/steer': { accepted: boolean };
  'gtd/stateGet': { version: 1; sessions: Record<string, GtdWatermark> };
  'gtd/statePatch': { entry: GtdWatermark | null };
}
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const bool = { type: 'boolean' } as const;
type GtdWatermark = { settledAt?: number; viewedAt?: number; snoozeUntil?: number };
const gtdWatermark = object({ settledAt: integer, viewedAt: integer, snoozeUntil: integer }, [
  'settledAt',
  'viewedAt',
  'snoozeUntil',
]);

/** 响应校验独立于桌面 IPC，无需引入 Electron 或 Zod。 */
export const queueResults = {
  'run/steer': object({ accepted: bool }),
  'gtd/stateGet': object({
    version: { type: 'integer', enum: [1] },
    sessions: { type: 'object', additionalProperties: gtdWatermark },
  }),
  'gtd/statePatch': object({ entry: { anyOf: [gtdWatermark, { type: 'null' }] } }),
} as const;
/** 固定响应模式，无需根据入参选择分支。 */
export const queueSelectors = {
  'run/steer': () => 'run/steer' as const,
  'gtd/stateGet': () => 'gtd/stateGet' as const,
  'gtd/statePatch': () => 'gtd/statePatch' as const,
} as const;
