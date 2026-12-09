/** 自动化任务权限模式（严禁静默保存完全访问）。 */
export type WireAutomationMode = 'Approval' | 'Plan' | 'Auto';
/** 自动化任务工作区隔离方式。 */
export type WireAutomationIsolation = 'none' | 'worktree';
/** 自动化调度规则 wire 联合。 */
export type WireAutomationSchedule =
  | { kind: 'manual' }
  | { kind: 'once'; runAt: number }
  | { kind: 'hourly'; minuteOffset: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; weekdays: number[]; hour: number; minute: number }
  | { kind: 'cron'; expression: string };

/** 自动化任务只读投影。 */
export interface WireAutomationTask {
  id: string;
  name: string;
  workspaceRoot: string;
  prompt: string;
  scheduleSummary: string;
  cronExpression?: string;
  enabled: boolean;
  mode: WireAutomationMode;
  isolation: WireAutomationIsolation;
  nextRunAt?: number;
}

/** 自动化运行记录只读投影。 */
export interface WireAutomationRun {
  runId: string;
  taskId: string;
  trigger: 'schedule' | 'manual';
  status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'skipped_overlap'
    | 'missed';
  startedAt: number;
  finishedAt?: number;
  sessionId?: string;
  error?: string;
}

/** OS 沙箱探测结果 wire 投影。 */
export interface WireSandboxStatus {
  available: boolean;
  kind: 'seatbelt' | 'bwrap' | 'windows-mxc' | 'none';
  supportsNetworkIsolation: boolean;
  reason?: string;
}

/** MCP OAuth 授权状态只读投影。 */
export interface WireMcpOAuthStatus {
  state: 'authorized' | 'expiring_soon' | 'needs_auth' | 'issuer_changed';
  issuer?: string;
  expiresAt?: number;
}

/** v0.1.9 新增 RPC 的请求参数；由 `RequestParams` 接口扩展合并。 */
export interface V019RequestParams {
  'sandbox/status': Record<string, never>;
  'automation/list': Record<string, never>;
  'automation/create': {
    name: string;
    workspaceRoot: string;
    cronExpression?: string;
    schedule?: WireAutomationSchedule;
    timezone?: string;
    prompt: string;
    mode?: WireAutomationMode;
    isolation?: WireAutomationIsolation;
    modelProfileId?: string;
    maxTurns?: number;
  };
  'automation/update': {
    id: string;
    enabled?: boolean;
    name?: string;
    prompt?: string;
    mode?: WireAutomationMode;
    isolation?: WireAutomationIsolation;
  };
  'automation/delete': { id: string };
  'automation/runNow': { id: string };
  'automation/history': { taskId?: string };
  'mcp/oauthStatus': { serverKey: string; endpointUrl: string };
  'mcp/oauthLogin': {
    serverKey: string;
    endpointUrl: string;
    clientId?: string;
    callbackPort?: number;
  };
  'mcp/oauthLogout': { serverKey: string; endpointUrl: string };
}
