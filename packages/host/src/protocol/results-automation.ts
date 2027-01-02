import type { WireSchema } from './schema.js';
import type {
  WireAutomationRun,
  WireAutomationTask,
  WireMcpOAuthStatus,
  WireSandboxStatus,
} from './types-automation.js';

const text = { type: 'string' } as const;
const id = { type: 'string', minLength: 1, maxLength: 256 } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const bool = { type: 'boolean' } as const;
const array = <const S extends WireSchema>(items: S) => ({
  type: 'array' as const,
  items,
});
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

/** 自动化任务与运行记录的只读 wire 形状。 */
const automationTaskSchema = object(
  {
    id,
    name: text,
    workspaceRoot: text,
    prompt: text,
    scheduleSummary: text,
    cronExpression: text,
    enabled: bool,
    mode: { type: 'string', enum: ['Approval', 'Plan', 'Auto'] },
    isolation: { type: 'string', enum: ['none', 'worktree'] },
    nextRunAt: integer,
  },
  ['cronExpression', 'nextRunAt'],
);
const automationRunSchema = object(
  {
    runId: id,
    taskId: id,
    trigger: { type: 'string', enum: ['schedule', 'manual'] },
    status: {
      type: 'string',
      enum: [
        'queued',
        'running',
        'completed',
        'failed',
        'interrupted',
        'skipped_overlap',
        'missed',
      ],
    },
    startedAt: integer,
    finishedAt: integer,
    sessionId: id,
    error: text,
  },
  ['finishedAt', 'sessionId', 'error'],
);

/** v0.1.9 新增方法的成功结果类型；由 `RequestResults` 接口扩展合并。 */
export interface V019RequestResults {
  'sandbox/status': WireSandboxStatus;
  'automation/list': { tasks: WireAutomationTask[] };
  'automation/create': { task: WireAutomationTask };
  'automation/update': { task: WireAutomationTask };
  'automation/delete': { deleted: boolean };
  'automation/runNow': {
    status: 'started' | 'duplicate' | 'worktree_limit';
    run?: WireAutomationRun;
  };
  'automation/history': { runs: WireAutomationRun[] };
  'mcp/oauthStatus': WireMcpOAuthStatus;
  'mcp/oauthLogin': {
    authorizeUrl: string;
    issuer: string;
    state: 'authorized' | 'needs_auth';
  };
  'mcp/oauthLogout': { removed: boolean };
}

/** v0.1.9 结果 schema 切片；合并进 `RESULT_SCHEMAS` 保持单一校验入口。 */
export const V019_RESULT_SCHEMAS = {
  'sandbox/status': object(
    {
      available: bool,
      kind: { type: 'string', enum: ['seatbelt', 'bwrap', 'windows-mxc', 'none'] },
      supportsNetworkIsolation: bool,
      reason: text,
    },
    ['reason'],
  ),
  'automation/list': object({ tasks: array(automationTaskSchema) }),
  'automation/create': object({ task: automationTaskSchema }),
  'automation/update': object({ task: automationTaskSchema }),
  'automation/delete': object({ deleted: bool }),
  'automation/runNow': object(
    {
      status: { type: 'string', enum: ['started', 'duplicate', 'worktree_limit'] },
      run: automationRunSchema,
    },
    ['run'],
  ),
  'automation/history': object({ runs: array(automationRunSchema) }),
  'mcp/oauthStatus': object(
    {
      state: {
        type: 'string',
        enum: ['authorized', 'expiring_soon', 'needs_auth', 'issuer_changed'],
      },
      issuer: text,
      expiresAt: integer,
    },
    ['issuer', 'expiresAt'],
  ),
  'mcp/oauthLogin': object({
    authorizeUrl: text,
    issuer: text,
    state: { type: 'string', enum: ['authorized', 'needs_auth'] },
  }),
  'mcp/oauthLogout': object({ removed: bool }),
} as const satisfies Record<string, WireSchema>;

const fixed =
  <const K extends keyof typeof V019_RESULT_SCHEMAS>(key: K) =>
  (_params: unknown) =>
    key;

/** 新方法均无变体，选择器恒指向同名结果键。 */
export const V019_RESULT_SELECTORS = {
  'sandbox/status': fixed('sandbox/status'),
  'automation/list': fixed('automation/list'),
  'automation/create': fixed('automation/create'),
  'automation/update': fixed('automation/update'),
  'automation/delete': fixed('automation/delete'),
  'automation/runNow': fixed('automation/runNow'),
  'automation/history': fixed('automation/history'),
  'mcp/oauthStatus': fixed('mcp/oauthStatus'),
  'mcp/oauthLogin': fixed('mcp/oauthLogin'),
  'mcp/oauthLogout': fixed('mcp/oauthLogout'),
} as const satisfies Record<string, (params: unknown) => keyof typeof V019_RESULT_SCHEMAS>;
