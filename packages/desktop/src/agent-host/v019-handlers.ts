import { probeOsSandbox } from '@kiturone/kapibala';
import {
  type AutomationRunRecord,
  type AutomationTask,
  type HostObservabilityHub,
  McpOAuthCredentialStore,
  buildOAuthAuthorizeUrl,
  discoverMcpOAuth,
  exchangeOAuthCode,
  generatePkceAndState,
  parseCronExpression,
  startLoopbackCallbackServer,
  startSharedCronService,
} from '@kiturone/kapibala-host/internal';
import type { z } from 'zod';
import { V019_PARAMS } from '../shared/contracts-v019.js';

function projectRun(run: AutomationRunRecord) {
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

function summarizeSchedule(task: AutomationTask): string {
  const s = task.schedule;
  if (s.kind === 'cron') return s.expression;
  if (s.kind === 'hourly') return `每小时第 ${s.minuteOffset} 分`;
  if (s.kind === 'daily')
    return `每日 ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
  if (s.kind === 'weekly') return `每周 ${s.weekdays.join(',')}`;
  if (s.kind === 'once') return `单次 ${new Date(s.runAt).toLocaleString()}`;
  return '仅手动';
}

function projectTask(task: AutomationTask) {
  return {
    id: task.id,
    name: task.name,
    workspaceRoot: task.workspaceRoot,
    prompt: task.prompt,
    scheduleSummary: summarizeSchedule(task),
    ...(task.schedule.kind === 'cron' ? { cronExpression: task.schedule.expression } : {}),
    enabled: task.enabled,
    mode: task.mode,
    isolation: task.isolation,
    ...(task.nextRunAt !== undefined ? { nextRunAt: task.nextRunAt } : {}),
  };
}

/**
 * 处理 v0.1.9 新增的桌面宿主 RPC（`sandbox.status`、`automation.*`、`mcp.oauth*`）。
 * 返回 `undefined` 表示非本切片负责的方法，由外层抛出 `FORBIDDEN`。
 */
export async function handleV019DesktopRpc(
  method: string,
  params: unknown,
  context: {
    readonly homeDir: string;
    readonly observability: HostObservabilityHub;
  },
): Promise<{ readonly handled: true; readonly result: unknown } | { readonly handled: false }> {
  const cron = startSharedCronService({
    homeDirectory: context.homeDir,
    logger: context.observability.forDomain('host.automation', 'desktop-host'),
  });
  const oauthStore = new McpOAuthCredentialStore({ homeDirectory: context.homeDir });

  switch (method) {
    case 'sandbox.status': {
      V019_PARAMS['sandbox.status'].parse(params);
      const probe = await probeOsSandbox();
      return { handled: true, result: probe };
    }
    case 'automation.list': {
      V019_PARAMS['automation.list'].parse(params);
      return { handled: true, result: { tasks: cron.listTasks().map(projectTask) } };
    }
    case 'automation.create': {
      const p: z.infer<(typeof V019_PARAMS)['automation.create']> =
        V019_PARAMS['automation.create'].parse(params);
      parseCronExpression(p.cronExpression);
      const task = cron.createTask({
        name: p.name,
        workspaceRoot: p.workspaceRoot,
        prompt: p.prompt,
        schedule: { kind: 'cron', expression: p.cronExpression },
        mode: p.mode,
        isolation: p.isolation,
      });
      return { handled: true, result: { task: projectTask(task) } };
    }
    case 'automation.update': {
      const p = V019_PARAMS['automation.update'].parse(params);
      const task = cron.updateTask(p.id, {
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
        ...(p.mode !== undefined ? { mode: p.mode } : {}),
        ...(p.isolation !== undefined ? { isolation: p.isolation } : {}),
      });
      return { handled: true, result: { task: projectTask(task) } };
    }
    case 'automation.delete': {
      const p = V019_PARAMS['automation.delete'].parse(params);
      return { handled: true, result: { deleted: cron.deleteTask(p.id) } };
    }
    case 'automation.runNow': {
      const p = V019_PARAMS['automation.runNow'].parse(params);
      const res = await cron.runNow(p.id);
      return {
        handled: true,
        result: {
          status: res.status,
          ...(res.run ? { run: projectRun(res.run) } : {}),
        },
      };
    }
    case 'automation.history': {
      const p = V019_PARAMS['automation.history'].parse(params);
      return { handled: true, result: { runs: cron.listRuns(p.taskId).map(projectRun) } };
    }
    case 'mcp.oauthStatus': {
      const p = V019_PARAMS['mcp.oauthStatus'].parse(params);
      const cred = oauthStore.read(p.serverKey, p.endpointUrl);
      if (cred.status !== 'ok') {
        return { handled: true, result: { state: 'needs_auth' as const } };
      }
      const expiringSoon =
        cred.tokens.expiresAt !== undefined && cred.tokens.expiresAt - Date.now() <= 60_000;
      return {
        handled: true,
        result: {
          state: expiringSoon ? ('expiring_soon' as const) : ('authorized' as const),
          issuer: cred.issuer,
          ...(cred.tokens.expiresAt !== undefined ? { expiresAt: cred.tokens.expiresAt } : {}),
        },
      };
    }
    case 'mcp.oauthLogin': {
      const p = V019_PARAMS['mcp.oauthLogin'].parse(params);
      const discovery = await discoverMcpOAuth({
        mcpEndpointUrl: p.endpointUrl,
        staticConfig: {
          ...(p.clientId ? { clientId: p.clientId } : {}),
          ...(p.callbackPort ? { callbackPort: p.callbackPort } : {}),
        },
      });
      const effectiveClientId = p.clientId ?? 'kapibala-desktop';
      const { codeVerifier, codeChallenge, state } = generatePkceAndState();
      const callback = await startLoopbackCallbackServer({
        expectedState: state,
        ...(p.callbackPort ? { callbackPort: p.callbackPort } : {}),
      });
      const authorizeUrl = buildOAuthAuthorizeUrl({
        discovery,
        clientId: effectiveClientId,
        redirectUri: callback.redirectUri,
        codeChallenge,
        state,
      });
      const oauthLogger = context.observability.forDomain('host.mcp-oauth', 'desktop-host');
      // 异步等待浏览器回调完成换票落盘；回调超时或失败后可靠释放本地监听端口。
      void callback
        .waitForCode()
        .then(async ({ code }) => {
          const tokens = await exchangeOAuthCode({
            discovery,
            clientId: effectiveClientId,
            redirectUri: callback.redirectUri,
            code,
            codeVerifier,
          });
          oauthStore.save(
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
              sessionId: 'desktop-host',
              fields: { mcpServer: p.serverKey, oauthGrantType: 'authorization_code' },
            })
            .catch(() => {});
        })
        .catch(() => {})
        .finally(() => callback.close());
      return {
        handled: true,
        result: { authorizeUrl, issuer: discovery.issuer, state: 'needs_auth' as const },
      };
    }
    case 'mcp.oauthLogout': {
      const p = V019_PARAMS['mcp.oauthLogout'].parse(params);
      const removed = oauthStore.delete(p.serverKey, p.endpointUrl);
      if (removed) {
        await context.observability
          .forDomain('host.mcp-oauth', 'desktop-host')
          .recordAudit({
            level: 'info',
            domain: 'host.mcp-oauth',
            event: 'mcp.oauth.revoked',
            sessionId: 'desktop-host',
            fields: { mcpServer: p.serverKey },
          })
          .catch(() => {});
      }
      return { handled: true, result: { removed } };
    }
    default:
      return { handled: false };
  }
}
