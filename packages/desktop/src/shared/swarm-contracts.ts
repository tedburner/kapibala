import { z } from 'zod';

const key = z.string().min(1).max(256);
const id = z.string().uuid();
const member = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const action = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('revise'),
    id,
    member,
    brief: z.string().trim().min(1).max(2000),
  }),
  z.strictObject({
    kind: z.literal('card'),
    cardId: key,
    expected: id.nullable(),
    template: z.enum(['research', 'review']),
  }),
  z.strictObject({
    kind: z.literal('reworkCard'),
    cardId: key,
    feedback: z.string().max(4000),
    expected: id.nullable(),
    template: z.enum(['research', 'review']).optional(),
  }),
  z.strictObject({ kind: z.literal('history'), offset: z.number().int().nonnegative().safe() }),
  z.strictObject({
    kind: z.literal('restore'),
    expected: id,
    id,
    digest,
    confirmed: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('budget'),
    id,
    tokens: z.number().int().positive(),
    currency: z.enum(['CNY', 'USD']).optional(),
    amount: z.number().positive().optional(),
  }),
  z.strictObject({
    kind: z.literal('auto'),
    expected: id.nullable(),
    goal: z.string().trim().min(1).max(2000),
    files: z.array(z.string().trim().min(1).max(240)).max(3),
  }),
  z.strictObject({ kind: z.literal('startWritable'), id, confirmBranches: z.literal(true) }),
  z.strictObject({
    kind: z.literal('verify'),
    id,
    digest,
    engine: z.enum(['node', 'vitest']),
    files: z.array(z.string().min(1).max(240)).min(1).max(12),
    repair: z.boolean(),
  }),
  z.strictObject({ kind: z.enum(['apply', 'undo']), id, digest, confirmed: z.literal(true) }),
  z.strictObject({ kind: z.literal('get') }),
  z.strictObject({
    kind: z.literal('plan'),
    expected: id.nullable(),
    template: z.enum(['research', 'review']),
    goal: z.string().trim().min(1).max(2000),
  }),
  z.strictObject({ kind: z.enum(['start', 'pause', 'resume', 'stop', 'diff', 'sync']), id }),
  z.strictObject({ kind: z.literal('retry'), id, member }),
  z.strictObject({ kind: z.literal('post'), id, member, text: z.string().trim().min(1).max(2000) }),
]);
/** 本地工作台按打开的会话及分支寻址，控制操作还须携带原运行 ID。 */
export const swarmRequest = z.strictObject({
  workspaceId: key,
  sessionId: key,
  branchId: key,
  action,
});

const count = z.number().int().nonnegative();
const task = z.strictObject({
  id: member,
  member,
  childSessionId: key.optional(),
  agent: key.optional(),
  model: key.optional(),
  role: z.enum(['worker', 'verifier', 'stage_reviewer']),
  brief: z.string().max(2000),
  phase: z.enum(['pending', 'active', 'parked', 'submitted', 'failed']),
  dependsOn: z.array(member).max(6),
  retries: count,
  waitingFor: member.optional(),
  result: z.string().max(16000).optional(),
  file: z.string().max(240).optional(),
});
const post = z.strictObject({
  seq: count,
  from: member,
  to: member,
  kind: key,
  text: z.string().max(1600),
  clipped: z.boolean(),
});
const check = z.strictObject({
  status: key,
  command: z.string().max(3100),
  digest: key,
  exitCode: z.number().int().nullable().optional(),
  elapsedMs: count.optional(),
  total: count.optional(),
  passed: count.optional(),
  cases: z
    .array(
      z.strictObject({
        file: z.string().max(240),
        status: key,
        outputDigest: digest,
        total: count.optional(),
        passed: count.optional(),
      }),
    )
    .max(12)
    .optional(),
});
/** 桌面只接收展示字段，禁止下发进程、检查点目录和权限句柄。 */
export const swarmResponse = z.strictObject({
  run: z
    .strictObject({
      id,
      goal: z.string().max(8000),
      template: z.enum(['research', 'review', 'parallel']),
      status: z.enum([
        'preview',
        'running',
        'paused',
        'pausing',
        'needs_user',
        'cancelled',
        'ready_for_review',
      ]),
      reason: key.optional(),
      tokens: count,
      parallel: count,
      cardId: key.optional(),
      syncPending: z.boolean(),
      tasks: z.array(task).max(7),
      posts: z.array(post).max(32),
      totalPosts: count,
      check: check.optional(),
      application: key.optional(),
      base: key.optional(),
      budget: z
        .strictObject({
          tokens: count,
          maxTokens: count,
          micros: count,
          maxMicros: count.optional(),
          currency: z.enum(['CNY', 'USD']).optional(),
          blocked: key.optional(),
        })
        .optional(),
      previewDigest: digest.optional(),
      applicationDigest: digest.optional(),
      checkpoint: id.optional(),
      artifacts: z
        .array(z.strictObject({ member, id: key, generation: count, digest: key }))
        .max(7),
    })
    .nullable(),
  history: z
    .array(
      z.strictObject({
        id,
        goal: z.string().max(500),
        status: key,
        summary: z.string().max(2000).optional(),
        application: key.optional(),
        checkpoint: id.optional(),
        digest: digest.optional(),
      }),
    )
    .max(20)
    .optional(),
  diff: z
    .strictObject({
      parts: z
        .array(z.strictObject({ member, path: key, patch: z.string().max(48000) }))
        .min(1)
        .max(3),
      digest,
    })
    .optional(),
});
/** 仅供本地面板从经校验的返回值读取状态。 */
export type SwarmView = NonNullable<z.infer<typeof swarmResponse>['run']>;
/** 桌面操作以白名单分派，原始文本不作为斜杠指令执行。 */
export type SwarmAction = z.infer<typeof action>;
