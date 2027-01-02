import os from 'node:os';
import {
  HooksConfigService,
  LspService,
  PermissionsConfigService,
  PluginsService,
  importAgents,
  scanImportableAgents,
} from '@kiturone/kapibala-host/internal';
import type { JsonValue, WireRequest } from '@kiturone/kapibala-host/protocol';
import { LocalHostError } from '../errors.js';
import { createHostInsightsService } from '../insights.js';
import { handleV019LocalRpc } from './cron-oauth.js';
import {
  type LocalHostConnectionContext,
  ROUTE_UNHANDLED,
  agentSourceDigest,
  requireAbsolute,
  scrubAgentText,
  toWireAgent,
} from './helpers.js';

/** 处理日志、权限/Hooks/插件/自定义代理、记忆、洞察、LSP、沙箱/定时任务、MCP OAuth 与关停类 RPC。 */
export async function handleConfigResourcesRoute(
  request: WireRequest,
  ctx: LocalHostConnectionContext,
): Promise<JsonValue | typeof ROUTE_UNHANDLED> {
  switch (request.method) {
    case 'logs/query': {
      ctx.requireCapability('logs');
      const items = await ctx.server.observability.query(request.params);
      return { items } as unknown as JsonValue;
    }
    case 'logs/stats': {
      ctx.requireCapability('logs');
      return (await ctx.server.observability.stats()) as unknown as JsonValue;
    }
    case 'permissions/list':
    case 'permissions/upsert':
    case 'permissions/remove':
    case 'permissions/approveProject': {
      ctx.requireCapability('permission-rules');
      const isRead = request.method === 'permissions/list';
      const isProjectScope =
        request.method === 'permissions/approveProject' ||
        (request.method !== 'permissions/list' && request.params.scope === 'project');
      const { entry, targetRoot } = ctx.resolveConfigTarget(
        request.params,
        isRead ? 'read' : 'write',
        { requireProjectTrust: isProjectScope },
      );
      if (entry?.resources.permissions) {
        if (request.method === 'permissions/list') {
          return entry.resources.permissions.list() as unknown as JsonValue;
        }
        if (request.method === 'permissions/upsert') {
          return (await entry.resources.permissions.upsert(
            request.params.scope,
            request.params.rule,
          )) as unknown as JsonValue;
        }
        if (request.method === 'permissions/remove') {
          return (await entry.resources.permissions.remove(
            request.params.scope,
            request.params.ruleId,
          )) as unknown as JsonValue;
        }
        return (await entry.resources.permissions.approveProject(
          request.params.sha256,
        )) as unknown as JsonValue;
      }
      if (
        (request.method === 'permissions/upsert' || request.method === 'permissions/remove') &&
        request.params.scope === 'session'
      ) {
        throw new LocalHostError(
          'SESSION_NOT_FOUND',
          request.method === 'permissions/upsert'
            ? '写入会话级规则必须提供 sessionId'
            : '移除会话级规则必须提供 sessionId',
        );
      }
      const sessionKey = request.params.sessionId ?? 'local-host';
      const service = new PermissionsConfigService({
        homeDir: ctx.server.options.homeDir,
        ...(targetRoot ? { projectRoot: targetRoot } : {}),
        eventLogger: ctx.server.observability.forDomain('host.permission', sessionKey),
        sessionId: sessionKey,
      });
      if (request.method === 'permissions/list') {
        return service.getSnapshot() as unknown as JsonValue;
      }
      if (request.method === 'permissions/upsert') {
        if (request.params.scope === 'session') {
          throw new LocalHostError('SESSION_NOT_FOUND', '写入会话级规则必须提供 sessionId');
        }
        await service.upsertRule(request.params.scope, request.params.rule);
        if (request.params.rule.effect === 'deny') {
          ctx.server.registry.clearAllApprovalCaches();
        }
        return service.getSnapshot() as unknown as JsonValue;
      }
      if (request.method === 'permissions/remove') {
        if (request.params.scope === 'session') {
          throw new LocalHostError('SESSION_NOT_FOUND', '移除会话级规则必须提供 sessionId');
        }
        await service.removeRule(request.params.scope, request.params.ruleId);
        ctx.server.registry.clearAllApprovalCaches();
        return service.getSnapshot() as unknown as JsonValue;
      }
      return (await service.approveProject(request.params.sha256)) as unknown as JsonValue;
    }
    case 'hooks/list':
    case 'hooks/toggle':
    case 'hooks/approveProject': {
      ctx.requireCapability('hooks');
      const isRead = request.method === 'hooks/list';
      const requireProjectTrust =
        request.method === 'hooks/approveProject' ||
        (request.method === 'hooks/toggle' && request.params.scope === 'project');
      const { targetRoot } = ctx.resolveConfigTarget(request.params, isRead ? 'read' : 'write', {
        requireProjectTrust,
      });
      const sessionKey = request.params.sessionId ?? 'local-host';
      const service = new HooksConfigService({
        homeDir: ctx.server.options.homeDir,
        ...(targetRoot ? { projectRoot: targetRoot } : {}),
        eventLogger: ctx.server.observability.forDomain('host.hook', sessionKey),
        sessionId: sessionKey,
      });
      if (request.method === 'hooks/list') {
        return service.getSnapshot() as unknown as JsonValue;
      }
      if (request.method === 'hooks/toggle') {
        return (await service.setHookEnabled(
          request.params.hookId,
          request.params.enabled,
          request.params.scope,
        )) as unknown as JsonValue;
      }
      return (await service.approveProject(request.params.sha256)) as unknown as JsonValue;
    }
    case 'plugins/list':
    case 'plugins/toggle':
    case 'plugins/approveProject': {
      ctx.requireCapability('plugins');
      const isRead = request.method === 'plugins/list';
      const requireProjectTrust =
        request.method === 'plugins/approveProject' ||
        (request.method === 'plugins/toggle' && request.params.scope === 'project');
      const { targetRoot } = ctx.resolveConfigTarget(request.params, isRead ? 'read' : 'write', {
        requireProjectTrust,
      });
      const sessionKey = request.params.sessionId ?? 'local-host';
      const service = new PluginsService({
        homeDir: ctx.server.options.homeDir,
        ...(targetRoot ? { projectRoot: targetRoot } : {}),
        eventLogger: ctx.server.observability.forDomain('host.plugin', sessionKey),
        sessionId: sessionKey,
      });
      const snap =
        request.method === 'plugins/list'
          ? service.getSnapshot()
          : request.method === 'plugins/toggle'
            ? service.togglePlugin(
                request.params.pluginId,
                request.params.scope,
                request.params.enabled,
              )
            : service.approveProjectPlugin(request.params.pluginId, request.params.sha256);
      return {
        projectTrusted: snap.projectTrusted,
        summaries: snap.summaries,
        diagnostics: snap.diagnostics,
      } as unknown as JsonValue;
    }
    case 'agents/list': {
      const { directory, replacements } = await ctx.resolveAgentContext(request.params);
      return {
        projectTrusted: directory.projectTrusted,
        agents: directory.registry
          .list({ includeUnavailable: true })
          .map((agent) => toWireAgent(agent, directory.projectRoot)),
        diagnostics: directory.registry.diagnostics.map((diagnostic) => ({
          code: diagnostic.code,
          level: diagnostic.level,
          message: scrubAgentText(diagnostic.message, replacements),
        })),
      } as unknown as JsonValue;
    }
    case 'agents/inspect': {
      const { directory } = await ctx.resolveAgentContext(request.params);
      const agent = directory.registry.get(request.params.name);
      if (!agent) throw new Error('AGENT_NOT_FOUND');
      const loaded = await directory.registry.load(request.params.name).catch(() => undefined);
      return {
        agent: toWireAgent(agent, directory.projectRoot),
        ...(loaded ? { instructionsPreview: loaded.body.slice(0, 4_000) } : {}),
      } as unknown as JsonValue;
    }
    case 'agents/importScan': {
      const { homeDir, directory, replacements } = await ctx.resolveAgentContext(request.params);
      if (request.params.scope === 'project' && !directory.projectTrusted) {
        throw new Error('PROJECT_NOT_TRUSTED');
      }
      const scan = await scanImportableAgents({
        homeDir,
        projectRoot: directory.projectRoot,
        projectTrusted: directory.projectTrusted,
        scope: request.params.scope,
      });
      return {
        scope: request.params.scope,
        candidates: scan.candidates.map((candidate) => ({
          harness: candidate.harness,
          name: candidate.name,
          description: candidate.description,
          mode: candidate.mode,
          origin: candidate.origin,
          files: candidate.files,
          bytes: candidate.bytes,
          strippedFields: [...candidate.strippedFields],
          conflict: candidate.conflict,
          sourceDigest: agentSourceDigest(candidate.sourceRef),
          ...(candidate.unpublished ? { unpublished: candidate.unpublished } : {}),
        })),
        diagnostics: scan.diagnostics.map((diagnostic) => ({
          code: diagnostic.code,
          level: diagnostic.level,
          message: scrubAgentText(diagnostic.message, replacements),
        })),
        partial: scan.partial,
      } as unknown as JsonValue;
    }
    case 'agents/importRun': {
      const { homeDir, directory } = await ctx.resolveAgentContext(request.params, {
        write: true,
        projectScope: request.params.scope === 'project',
      });
      const preview = await scanImportableAgents({
        homeDir,
        projectRoot: directory.projectRoot,
        projectTrusted: directory.projectTrusted,
        scope: request.params.scope,
      });
      const byDigest = new Map(
        preview.candidates.map((candidate) => [
          `${candidate.harness}:${candidate.name}:${agentSourceDigest(candidate.sourceRef)}`,
          candidate.sourceRef,
        ]),
      );
      const items = request.params.items.map((item) => ({
        harness: item.harness,
        name: item.name,
        expectedSourceRef:
          byDigest.get(`${item.harness}:${item.name}:${item.sourceDigest}`) ?? '<missing>',
      }));
      const result = await importAgents({
        homeDir,
        projectRoot: directory.projectRoot,
        projectTrusted: directory.projectTrusted,
        scope: request.params.scope,
        items,
        overwrite: request.params.overwrite === true,
      });
      return {
        scope: result.scope,
        items: result.items.map((item) => ({
          harness: item.harness,
          name: item.name,
          status: item.status,
          ...(item.message ? { message: item.message } : {}),
          ...(item.strippedFields ? { strippedFields: [...item.strippedFields] } : {}),
        })),
        imported: result.imported,
        unchanged: result.unchanged,
        skippedConflict: result.skippedConflict,
        skippedLimit: result.skippedLimit,
        failed: result.failed,
      } as unknown as JsonValue;
    }
    case 'memory/state': {
      const entry = request.params.sessionId
        ? ctx.requireSubscribedSession(request.params.sessionId)
        : undefined;
      const workspaceRoot =
        request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
      if (!workspaceRoot) throw new Error('INVALID_PARAMS');
      // 裸 workspaceRoot 与 session 推导根都必须实时复核信任态，避免跨桶读取未信任项目记忆。
      const root = ctx.server.resolveTrustedWorkspace(workspaceRoot).root;
      const state = await ctx.server.createMemoryStore(root).readIndex();
      return {
        path: state.path,
        content: state.content,
        bytes: state.bytes,
        lines: state.lines,
        truncated: state.truncated,
        exists: state.exists,
        maxLines: state.maxLines,
        maxBytes: state.maxBytes,
        files: state.files.map((file) => ({ ...file })),
      } as JsonValue;
    }
    case 'memory/write': {
      const entry = request.params.sessionId
        ? ctx.requireControlledSession({ sessionId: request.params.sessionId })
        : undefined;
      const workspaceRoot =
        request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
      if (!workspaceRoot) throw new Error('INVALID_PARAMS');
      const root = ctx.server.resolveTrustedWorkspace(workspaceRoot).root;
      const store = ctx.server.createMemoryStore(root);
      if (request.params.delete === true) {
        const removed = await store.remove(request.params.path ?? store.indexPath);
        if (!removed) throw new Error('MEMORY_NOT_FOUND');
        return {
          path: request.params.path ?? store.indexPath,
          bytes: 0,
          lines: 0,
          deleted: true,
        } as JsonValue;
      }
      if (typeof request.params.content !== 'string') throw new Error('MEMORY_CONTENT_REQUIRED');
      const written = await store.write(
        request.params.path ?? store.indexPath,
        request.params.content,
      );
      return {
        path: request.params.path ?? store.indexPath,
        bytes: written.bytes,
        lines: written.lines,
        deleted: false,
      } as JsonValue;
    }
    case 'insights/snapshot':
    case 'insights/rebuild': {
      const insights = createHostInsightsService({
        ...(ctx.server.options.homeDir !== undefined
          ? { homeDir: ctx.server.options.homeDir }
          : {}),
        observability: ctx.server.observability,
      });
      const snapshot =
        request.method === 'insights/rebuild'
          ? insights.rebuild()
          : insights.snapshot(request.params.days ?? 7);
      return snapshot as unknown as JsonValue;
    }
    case 'lsp/status':
    case 'lsp/approve':
    case 'lsp/revoke': {
      const isMutation = request.method !== 'lsp/status';
      const entry = request.params.sessionId
        ? isMutation
          ? ctx.requireControlledSession({ sessionId: request.params.sessionId })
          : ctx.requireSubscribedSession(request.params.sessionId)
        : undefined;
      const workspaceRoot =
        request.params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
      if (!workspaceRoot) throw new Error('INVALID_PARAMS');
      const { root, home } = ctx.server.resolveTrustedWorkspace(workspaceRoot);
      const service = LspService.forProject({
        homeDirectory: home,
        projectRoot: root,
        eventLogger: ctx.server.observability.forDomain('host.lsp'),
      });
      if (request.method === 'lsp/approve')
        return service.approve(request.params.languageId) as unknown as JsonValue;
      if (request.method === 'lsp/revoke')
        return service.revoke(request.params.languageId) as unknown as JsonValue;
      return service.snapshot() as unknown as JsonValue;
    }
    case 'sandbox/status':
    case 'automation/list':
    case 'automation/create':
    case 'automation/update':
    case 'automation/delete':
    case 'automation/runNow':
    case 'automation/history':
    case 'mcp/oauthStatus':
    case 'mcp/oauthLogin':
    case 'mcp/oauthLogout': {
      return await handleV019LocalRpc(request, {
        ...(ctx.server.options.homeDir !== undefined
          ? { homeDir: ctx.server.options.homeDir }
          : {}),
        observability: ctx.server.observability,
        requireCapability: (capability) =>
          ctx.server.requireClientCapability(ctx.clientId, capability),
        resolveTrustedWorkspace: (workspaceRoot) =>
          ctx.server.resolveTrustedWorkspace(workspaceRoot),
        assertOAuthCallbackCapacity: () => ctx.server.assertOAuthCallbackCapacity(),
        trackOAuthCallback: (callback) => ctx.server.trackOAuthCallback(callback),
      });
    }
    case 'host/shutdown':
      await ctx.server.stopRegistry();
      return { stopped: true };
    default:
      return ROUTE_UNHANDLED;
  }
}
