import { object } from './object-schema.js';
import type { SessionControl } from './types.js';
type Write = SessionControl & { revision: number; operationId: string };
type Control = Write & { runId: string };
type View = {
  runId: string;
  revision: number;
  lastSeq: number;
  status: string;
  goal: string;
  reason: string;
  tokens: number;
  tasks: {
    id: string;
    member: string;
    phase: string;
    generation: number;
    dependsOn: string[];
    brief: string;
  }[];
};
/** 本地协议的控制代际与蜂群版本分别校验。旧连接不能重放控制命令。 */
export interface SwarmRequests {
  'swarm/get': SessionControl;
  'swarm/watch': SessionControl & { revision: number };
  'swarm/plan': Write & { goal: string; template: 'research' | 'review' };
  'swarm/start': Control;
  'swarm/pause': Control;
  'swarm/resume': Control;
  'swarm/cancel': Control;
  'swarm/retry': Control & { member: string };
  'swarm/post': Control & { member: string; text: string };
  'swarm/posts': SessionControl & { runId: string; after: number; limit: number };
  'swarm/list': SessionControl & { offset: number };
  'swarm/artifacts': SessionControl & { runId: string };
}
/** 所有快照均为展示投影，消息与产物独立读取。 */
export interface SwarmResults {
  'swarm/get': View;
  'swarm/watch': View;
  'swarm/plan': View;
  'swarm/start': View;
  'swarm/pause': View;
  'swarm/resume': View;
  'swarm/cancel': View;
  'swarm/retry': View;
  'swarm/post': View;
  'swarm/posts': {
    items: { seq: number; from: string; to: string; kind: string; text: string }[];
    more: boolean;
  };
  'swarm/list': { items: { runId: string; goal: string; status: string }[] };
  'swarm/artifacts': { items: { member: string; generation: number; digest: string }[] };
}
const id = { type: 'string', minLength: 1, maxLength: 256 } as const;
const text = { type: 'string', minLength: 1, maxLength: 2000 } as const;
const body = { type: 'string', maxLength: 16000 } as const;
const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const scope = { sessionId: id, streamEpoch: id, controlEpoch: id };
const write = { ...scope, revision: count, operationId: id };
const control = { ...write, runId: id };
const view = object({
  runId: body,
  revision: count,
  lastSeq: count,
  status: id,
  goal: body,
  reason: body,
  tokens: count,
  tasks: {
    type: 'array',
    maxItems: 7,
    items: object({
      id,
      member: id,
      phase: id,
      generation: count,
      dependsOn: { type: 'array', maxItems: 6, items: id },
      brief: text,
    }),
  },
});
/** 可写执行仍需独立确认，不接收分支授权、脚本或任意工作目录。 */
export const swarmRequests = {
  'swarm/get': object(scope),
  'swarm/watch': object({ ...scope, revision: count }),
  'swarm/plan': object({
    ...write,
    goal: text,
    template: { type: 'string', enum: ['research', 'review'] },
  }),
  'swarm/start': object(control),
  'swarm/pause': object(control),
  'swarm/resume': object(control),
  'swarm/cancel': object(control),
  'swarm/retry': object({ ...control, member: id }),
  'swarm/post': object({ ...control, member: id, text }),
  'swarm/posts': object({
    ...scope,
    runId: id,
    after: count,
    limit: { ...count, minimum: 1, maximum: 32 },
  }),
  'swarm/list': object({ ...scope, offset: count }),
  'swarm/artifacts': object({ ...scope, runId: id }),
} as const;
/** 每页限制为 32 条，避免补读超出帧预算。 */
export const swarmResults = {
  'swarm/get': view,
  'swarm/watch': view,
  'swarm/plan': view,
  'swarm/start': view,
  'swarm/pause': view,
  'swarm/resume': view,
  'swarm/cancel': view,
  'swarm/retry': view,
  'swarm/post': view,
  'swarm/posts': object({
    items: {
      type: 'array',
      maxItems: 32,
      items: object({ seq: count, from: id, to: id, kind: id, text: body }),
    },
    more: { type: 'boolean' },
  }),
  'swarm/list': object({
    items: { type: 'array', maxItems: 20, items: object({ runId: id, goal: body, status: id }) },
  }),
  'swarm/artifacts': object({
    items: {
      type: 'array',
      maxItems: 128,
      items: object({ member: id, generation: count, digest: id }),
    },
  }),
} as const;
/** 每个方法固定一个结果形状，便于校验协议快照。 */
export const swarmSelectors = {
  'swarm/get': () => 'swarm/get' as const,
  'swarm/watch': () => 'swarm/watch' as const,
  'swarm/plan': () => 'swarm/plan' as const,
  'swarm/start': () => 'swarm/start' as const,
  'swarm/pause': () => 'swarm/pause' as const,
  'swarm/resume': () => 'swarm/resume' as const,
  'swarm/cancel': () => 'swarm/cancel' as const,
  'swarm/retry': () => 'swarm/retry' as const,
  'swarm/post': () => 'swarm/post' as const,
  'swarm/posts': () => 'swarm/posts' as const,
  'swarm/list': () => 'swarm/list' as const,
  'swarm/artifacts': () => 'swarm/artifacts' as const,
} as const;
