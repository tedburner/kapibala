import os from 'node:os';
import { probeOsSandbox } from '@kiturone/kapibala';
import type {
  AutomationRunRecord,
  AutomationTask,
  HostObservabilityHub,
} from '@kiturone/kapibala-host/internal';
import {
  McpOAuthCredentialStore,
  buildOAuthAuthorizeUrl,
  classifyOAuthLoginErrorCode,
  createSecureMcpFetch,
  discoverMcpOAuth,
  exchangeOAuthCode,
  generatePkceAndState,
  parseCronExpression,
  registerOAuthClient,
  startLoopbackCallbackServer,
  startSharedCronService,
} from '@kiturone/kapibala-host/internal';
import type { JsonValue, WireRequest } from '@kiturone/kapibala-host/protocol';

/** 本切片负责的 wire 方法；由 `server.ts` 分组后统一委派，避免主分发器继续膨胀。 */
export type V019LocalRequest = Extract<
  WireRequest,
  {
    method:
      | 'sandbox/status'
      | 'automation/list'
      | 'automation/create'
      | 'automation/update'
      | 'automation/delete'
      | 'automation/runNow'
      | 'automation/history'
      | 'mcp/oauthStatus'
      | 'mcp/oauthLogin'
      | 'mcp/oauthLogout';
  }
>;

/** 切片执行所需的宿主能力；全部由 `LocalHostServer` 注入，便于隔离测试。 */
export interface V019LocalRpcContext {
  readonly homeDir?: string;
  readonly observability: HostObservabilityHub;
  /** 客户端未在 initialize 中声明对应能力时抛出 FORBIDDEN。 */
  requireCapability(capability: string): void;
  /** 校验绝对路径并核查项目信任态，返回规范化物理项目根路径。 */
  resolveTrustedWorkspace(workspaceRoot: string): { readonly root: string };
  /** 启动环回回调监听前预检并发上限，避免超限时泄漏监听端口。 */
  assertOAuthCallbackCapacity?(): void;
  /** 登记活跃 OAuth 环回回调服务，返回幂等注销句柄；停机时统一关闭。 */
  trackOAuthCallback?(callback: { close(): void }): () => void;
}

/** 把调度规则转成人类可读摘要；wire 投影只暴露摘要，不回传内部字段。 */
function summarizeAutomationSchedule(s: AutomationTask['schedule']): string {
  if (s.kind === 'cron') return s.expression;
  if (s.kind === 'hourly') return `每小时第 ${s.minuteOffset} 分`;
  if (s.kind === 'daily')
    return `每日 ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
  if (s.kind === 'weekly') return `每周 ${s.weekdays.join(',')}`;
  if (s.kind === 'once') return `单次 ${new Date(s.runAt).toLocaleString()}`;
  return '仅手动';
}

/** 自动化任务 wire 投影；与桌面 `automation.*` 契约保持字段一致。 */
function projectAutomationTask(task: AutomationTask): {
  id: string;
  name: string;
  workspaceRoot: string;
  prompt: string;
  scheduleSummary: string;
  cronExpression?: string;
  enabled: boolean;
  mode: AutomationTask['mode'];
  isolation: AutomationTask['isolation'];
  nextRunAt?: number;
} {
  return {
    id: task.id,
    name: task.name,
    workspaceRoot: task.workspaceRoot,
    prompt: task.prompt,
    scheduleSummary: summarizeAutomationSchedule(task.schedule),
    ...(task.schedule.kind === 'cron' ? { cronExpression: task.schedule.expression } : {}),
    enabled: task.enabled,
    mode: task.mode,
    isolation: task.isolation,
    ...(task.nextRunAt !== undefined ? { nextRunAt: task.nextRunAt } : {}),
  };
}

/** 自动化运行记录 wire 投影。 */
function projectAutomationRun(run: AutomationRunRecord): {
  runId: string;
  taskId: string;
  trigger: AutomationRunRecord['trigger'];
  status: AutomationRunRecord['status'];
  startedAt: number;
  finishedAt?: number;
  sessionId?: string;
  error?: string;
} {
  return {
    runId: run.runId,
    taskId: run.taskId,
    trigger: run.trigger,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
  };
}

/**
 * 执行 v0.1.9 新增的 CLI local-host 切片 RPC。
 *
 * 前置约束：调用方已完成协议参数校验与能力声明检查；自动化与 OAuth 都按 home 复用
 * 进程级共享实例，避免多连接重复 tick 或重复建立回调监听。
 * 失败边界：参数冲突抛 `INVALID_PARAMS`，能力缺失抛 `FORBIDDEN`，其余异常原样上抛。
 */
export async function handleV019LocalRpc(
  request: V019LocalRequest,
  context: V019LocalRpcContext,
): Promise<JsonValue> {
  const home = context.homeDir ?? os.homedir();
  const automation = () =>
    startSharedCronService({
      homeDirectory: home,
      logger: context.observability.forDomain('host.automation', 'local-host'),
    });
  const oauthStore = () => new McpOAuthCredentialStore({ homeDirectory: home });

  switch (request.method) {
    case 'sandbox/status': {
      context.requireCapability('os-sandbox');
      return (await probeOsSandbox()) as unknown as JsonValue;
    }
    case 'automation/list': {
      context.requireCapability('automations');
      return { tasks: automation().listTasks().map(projectAutomationTask) } as JsonValue;
    }
    case 'automation/create': {
      context.requireCapability('automations');
      const p = request.params;
      const { root } = context.resolveTrustedWorkspace(p.workspaceRoot);
      const schedule =
        p.schedule ??
        (p.cronExpression ? { kind: 'cron' as const, expression: p.cronExpression } : undefined);
      if (!schedule) throw new Error('INVALID_PARAMS');
      if (schedule.kind === 'cron') parseCronExpression(schedule.expression);
      const task = automation().createTask({
        name: p.name,
        workspaceRoot: root,
        prompt: p.prompt,
        schedule,
        ...(p.mode ? { mode: p.mode } : {}),
        ...(p.isolation ? { isolation: p.isolation } : {}),
        ...(p.timezone ? { timezone: p.timezone } : {}),
        ...(p.modelProfileId ? { modelProfileId: p.modelProfileId } : {}),
        ...(p.maxTurns !== undefined ? { maxTurns: p.maxTurns } : {}),
      });
      return { task: projectAutomationTask(task) } as JsonValue;
    }
    case 'automation/update': {
      context.requireCapability('automations');
      const p = request.params;
      const task = automation().updateTask(p.id, {
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
        ...(p.mode !== undefined ? { mode: p.mode } : {}),
        ...(p.isolation !== undefined ? { isolation: p.isolation } : {}),
      });
      return { task: projectAutomationTask(task) } as JsonValue;
    }
    case 'automation/delete': {
      context.requireCapability('automations');
      return { deleted: automation().deleteTask(request.params.id) };
    }
    case 'automation/runNow': {
      context.requireCapability('automations');
      const res = await automation().runNow(request.params.id);
      return {
        status: res.status,
        ...(res.run ? { run: projectAutomationRun(res.run) } : {}),
      } as JsonValue;
    }
    case 'automation/history': {
      context.requireCapability('automations');
      return {
        runs: automation().listRuns(request.params.taskId).map(projectAutomationRun),
      } as JsonValue;
    }
    case 'mcp/oauthStatus': {
      context.requireCapability('mcp-oauth');
      const cred = oauthStore().read(request.params.serverKey, request.params.endpointUrl);
      if (cred.status !== 'ok') return { state: 'needs_auth' } as JsonValue;
      const expiringSoon =
        cred.tokens.expiresAt !== undefined && cred.tokens.expiresAt - Date.now() <= 60_000;
      return {
        state: expiringSoon ? 'expiring_soon' : 'authorized',
        issuer: cred.issuer,
        ...(cred.tokens.expiresAt !== undefined ? { expiresAt: cred.tokens.expiresAt } : {}),
      } as JsonValue;
    }
    case 'mcp/oauthLogin': {
      context.requireCapability('mcp-oauth');
      context.assertOAuthCallbackCapacity?.();
      const p = request.params;
      const discovery = await discoverMcpOAuth({
        mcpEndpointUrl: p.endpointUrl,
        staticConfig: {
          ...(p.clientId ? { clientId: p.clientId } : {}),
          ...(p.callbackPort ? { callbackPort: p.callbackPort } : {}),
        },
        fetchImpl: createSecureMcpFetch(),
      });
      context.assertOAuthCallbackCapacity?.();
      const { codeVerifier, codeChallenge, state } = generatePkceAndState();
      const callback = await startLoopbackCallbackServer({
        expectedState: state,
        ...(p.callbackPort ? { callbackPort: p.callbackPort } : {}),
      });
      let releaseCallback: (() => void) | undefined;
      let effectiveClientId: string;
      let clientSecret: string | undefined;
      let authorizeUrl: string;
      try {
        releaseCallback = context.trackOAuthCallback?.(callback);
        const registration =
          !p.clientId && discovery.registrationEndpoint
            ? await registerOAuthClient({
                registrationEndpoint: discovery.registrationEndpoint,
                redirectUri: callback.redirectUri,
                scopes: discovery.scopes,
                fetchImpl: createSecureMcpFetch(),
              })
            : undefined;
        effectiveClientId = p.clientId ?? registration?.clientId ?? 'kapibala-cli';
        clientSecret = p.clientId ? undefined : registration?.clientSecret;
        authorizeUrl = buildOAuthAuthorizeUrl({
          discovery,
          clientId: effectiveClientId,
          redirectUri: callback.redirectUri,
          codeChallenge,
          state,
        });
      } catch (error) {
        releaseCallback?.();
        callback.close();
        throw error;
      }
      const store = oauthStore();
      const oauthLogger = context.observability.forDomain('host.mcp-oauth', 'local-host');
      void callback
        .waitForCode()
        .then(async ({ code }) => {
          const tokens = await exchangeOAuthCode({
            discovery,
            clientId: effectiveClientId,
            ...(clientSecret ? { clientSecret } : {}),
            redirectUri: callback.redirectUri,
            code,
            codeVerifier,
            fetchImpl: createSecureMcpFetch(),
          });
          store.save(
            p.serverKey,
            p.endpointUrl,
            { issuer: discovery.issuer, tokens },
            { allowOverwriteDesktop: true },
          );
          await oauthLogger
            .recordAudit({
              level: 'info',
              domain: 'host.mcp-oauth',
              event: 'mcp.oauth.authorized',
              sessionId: 'local-host',
              fields: { mcpServer: p.serverKey, oauthGrantType: 'authorization_code' },
            })
            .catch(() => {});
        })
        .catch((err) => {
          void oauthLogger
            .record({
              level: 'warn',
              domain: 'host.mcp-oauth',
              event: 'mcp.oauth.login_failed',
              sessionId: 'local-host',
              fields: { mcpServer: p.serverKey, errorCode: classifyOAuthLoginErrorCode(err) },
            })
            .catch(() => {});
        })
        .finally(() => {
          releaseCallback?.();
          callback.close();
        });
      return {
        authorizeUrl,
        issuer: discovery.issuer,
        state: 'needs_auth',
      } as JsonValue;
    }
    case 'mcp/oauthLogout': {
      context.requireCapability('mcp-oauth');
      const removed = oauthStore().delete(request.params.serverKey, request.params.endpointUrl);
      if (removed) {
        await context.observability
          .forDomain('host.mcp-oauth', 'local-host')
          .recordAudit({
            level: 'info',
            domain: 'host.mcp-oauth',
            event: 'mcp.oauth.revoked',
            sessionId: 'local-host',
            fields: { mcpServer: request.params.serverKey },
          })
          .catch(() => {});
      }
      return { removed };
    }
  }
}
