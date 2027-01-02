import type { WireSchema } from './schema.js';

const string = { type: 'string', minLength: 1, maxLength: 1_048_576 } as const;
const id = { ...string, maxLength: 256 } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const boolean = { type: 'boolean' } as const;
const object = <
  const P extends Record<string, WireSchema>,
  const O extends readonly (keyof P & string)[] = readonly [],
>(
  properties: P,
  optional?: O,
) => ({
  type: 'object' as const,
  properties,
  required: Object.keys(properties).filter((key) => !optional?.includes(key)) as Exclude<
    keyof P,
    O[number]
  >[],
  additionalProperties: false as const,
});
const empty = object({});
/** 自动化调度规则 wire 联合；各分支字段闭合，跨字段互斥由契约层保证。 */
const automationSchedule = {
  anyOf: [
    object({ kind: { type: 'string', enum: ['manual'] } }),
    object({ kind: { type: 'string', enum: ['once'] }, runAt: integer }),
    object({
      kind: { type: 'string', enum: ['hourly'] },
      minuteOffset: { ...integer, maximum: 59 },
    }),
    object({
      kind: { type: 'string', enum: ['daily'] },
      hour: { ...integer, maximum: 23 },
      minute: { ...integer, maximum: 59 },
    }),
    object({
      kind: { type: 'string', enum: ['weekly'] },
      weekdays: { type: 'array', items: { ...integer, maximum: 6 }, maxItems: 7 },
      hour: { ...integer, maximum: 23 },
      minute: { ...integer, maximum: 59 },
    }),
    object({
      kind: { type: 'string', enum: ['cron'] },
      expression: { type: 'string', minLength: 5, maxLength: 120 },
    }),
  ],
} as const;

/**
 * v0.1.9 请求 schema 切片。
 *
 * 设计取舍：`schema.ts` 已触及存量行数棘轮，新方法参数必须在独立模块声明并合并，
 * 同时保留 `REQUEST_SCHEMAS` 的单一运行校验入口。
 */
export const V019_REQUEST_SCHEMAS = {
  'sandbox/status': empty,
  'automation/list': empty,
  'automation/create': object(
    {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      workspaceRoot: string,
      cronExpression: { type: 'string', minLength: 5, maxLength: 120 },
      schedule: automationSchedule,
      timezone: { type: 'string', minLength: 1, maxLength: 64 },
      prompt: { type: 'string', minLength: 1, maxLength: 16_000 },
      mode: { type: 'string', enum: ['Approval', 'Plan', 'Auto'] },
      isolation: { type: 'string', enum: ['none', 'worktree'] },
      modelProfileId: { type: 'string', minLength: 1, maxLength: 200 },
      maxTurns: { type: 'integer', minimum: 1, maximum: 500 },
    },
    ['cronExpression', 'schedule', 'timezone', 'mode', 'isolation', 'modelProfileId', 'maxTurns'],
  ),
  'automation/update': object(
    {
      id,
      enabled: boolean,
      name: { type: 'string', minLength: 1, maxLength: 120 },
      prompt: { type: 'string', minLength: 1, maxLength: 16_000 },
      mode: { type: 'string', enum: ['Approval', 'Plan', 'Auto'] },
      isolation: { type: 'string', enum: ['none', 'worktree'] },
    },
    ['enabled', 'name', 'prompt', 'mode', 'isolation'],
  ),
  'automation/delete': object({ id }),
  'automation/runNow': object({ id }),
  'automation/history': object({ taskId: id }, ['taskId']),
  'mcp/oauthStatus': object({ serverKey: id, endpointUrl: string }),
  'mcp/oauthLogin': object(
    {
      serverKey: id,
      endpointUrl: string,
      clientId: id,
      callbackPort: { type: 'integer', minimum: 1, maximum: 65_535 },
    },
    ['clientId', 'callbackPort'],
  ),
  'mcp/oauthLogout': object({ serverKey: id, endpointUrl: string }),
} as const satisfies Record<string, WireSchema>;
