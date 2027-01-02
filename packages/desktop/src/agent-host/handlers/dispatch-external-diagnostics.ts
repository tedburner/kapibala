import { digestLogPath } from '@kiturone/kapibala';
import type { ExternalSessionService, WorktreeService } from '@kiturone/kapibala-host/internal';
import { type Method, type Output, RESULTS } from '../../shared/contracts.js';
import { buildExternalDelta } from '../../shared/external-delta.js';
import { isRemoteAudit } from '../../shared/remote-audit.js';
import { handleDesktopConfigRpc } from '../config-handlers.js';
import type { DesktopHost } from '../desktop-host.js';
import { handleGitWorkbenchRpc } from '../git-handlers.js';
import { LatestSnapshot } from '../latest-snapshot.js';
import { handleV0115DesktopRpc } from './channels-privacy.js';
import { handleV019DesktopRpc } from './cron-sandbox.js';
import { sanitizeClientErrorName, sanitizeClientSurface } from './host-utils.js';
import {
  cleanupOrphanedWorktreeAfterSessionDelete,
  resolveVerifiedExecutionRoot,
} from './worktree-checkpoint-ops.js';

/**
 * 分发外部代理、系统日志诊断与兜底子域（Config / Git / Cron / Channels & Privacy）RPC。
 */
export async function dispatchExternalDiagnosticsRpc(
  host: DesktopHost,
  method: Method,
  params: unknown,
): Promise<unknown> {
  switch (method) {
    case 'external.harnesses': {
      const p = host.validatedParams(method, params);
      if (p.workspaceId) host.workspaces.get(p.workspaceId);
      return host.external.listHarnesses();
    }
    case 'external.quota': {
      const p = host.validatedParams(method, params);
      host.workspaces.get(p.workspaceId, true);
      return await host.external.queryQuota(p.harnessId);
    }
    case 'external.saveHarness': {
      const p = host.validatedParams(method, params);
      const harnesses = p.builtin
        ? host.external.saveBuiltinOverride(p.id, {
            ...(p.command !== undefined ? { command: p.command } : {}),
            ...(p.args !== undefined ? { args: p.args } : {}),
            ...(p.envFrom !== undefined ? { envFrom: p.envFrom } : {}),
            ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
          })
        : host.external.saveCustomHarness({
            id: p.id,
            name: p.name ?? p.id,
            command: p.command ?? '',
            args: p.args ?? [],
            ...(p.registryId ? { registryId: p.registryId } : {}),
            ...(p.envFrom ? { envFrom: p.envFrom } : {}),
            enabled: p.enabled ?? true,
          });
      return { harnesses };
    }
    case 'external.resetHarness': {
      const p = host.validatedParams(method, params);
      return { harnesses: host.external.resetBuiltinOverride(p.id) };
    }
    case 'external.toggleHarness': {
      const p = host.validatedParams(method, params);
      return { harnesses: host.external.toggleHarness(p.id, p.enabled) };
    }
    case 'external.deleteHarness': {
      const p = host.validatedParams(method, params);
      return { harnesses: host.external.deleteCustomHarness(p.id) };
    }
    case 'external.testHarness': {
      const p = host.validatedParams(method, params);
      const wsRoot = p.workspaceId ? host.workspaces.get(p.workspaceId, true).root : undefined;
      if (p.draft) {
        return await host.external.testHarness(
          {
            id: p.id ?? 'draft-probe',
            name: p.draft.name,
            transport: 'acp',
            command: p.draft.command,
            args: p.draft.args,
            ...(p.draft.envFrom ? { envFrom: p.draft.envFrom } : {}),
            enabled: true,
          },
          wsRoot,
        );
      }
      if (!p.id) throw new Error('INVALID_REQUEST');
      return await host.external.testHarness(p.id, wsRoot);
    }
    case 'external.list': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      return { items: host.external.listSessions(ws.root) };
    }
    case 'external.open': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      const initialPrompt = p.prompt?.trim();
      let allocatedWorktree: Awaited<ReturnType<WorktreeService['create']>> | undefined;
      if (p.worktree?.enabled) {
        allocatedWorktree = await host.worktrees.create({
          projectRoot: ws.root,
          ...(p.title || initialPrompt ? { name: p.title || initialPrompt } : {}),
          ...(p.worktree.branch ? { branch: p.worktree.branch } : {}),
          ...(p.worktree.baseRef ? { baseRef: p.worktree.baseRef } : {}),
        });
      }
      let opened: Awaited<ReturnType<ExternalSessionService['openSession']>>;
      try {
        opened = await host.external.openSession({
          workspaceRoot: allocatedWorktree ? allocatedWorktree.binding.worktreePath : ws.root,
          ...(allocatedWorktree
            ? { projectRoot: ws.root, worktree: allocatedWorktree.binding }
            : {}),
          harnessId: p.harnessId,
          ...(p.title ? { title: p.title } : {}),
          ...(p.modelId ? { modelId: p.modelId } : {}),
          ...(p.modeId ? { modeId: p.modeId } : {}),
          ...(p.thoughtLevel ? { thoughtLevel: p.thoughtLevel } : {}),
          ...(initialPrompt ? { requireIdleWorkspace: true } : {}),
        });
      } catch (openErr) {
        if (allocatedWorktree) {
          await host.worktrees
            .remove({ id: allocatedWorktree.record.id, force: true })
            .catch(() => {});
        }
        throw openErr;
      }
      if (initialPrompt) {
        try {
          return await host.external.dispatchPrompt({
            sessionId: opened.session.id,
            text: initialPrompt,
            expectedWorkspaceRoot: ws.root,
            ...(p.handoff ? { handoff: p.handoff } : {}),
            ...(p.references ? { references: p.references } : {}),
            ...(p.collaboration
              ? {
                  onTurnSettled: host.collaboration.createExternalTurnSettledReviewer({
                    workspaceId: p.workspaceId,
                    sessionId: opened.session.id,
                    promptText: initialPrompt,
                    intent: p.collaboration,
                  }),
                }
              : {}),
          });
        } catch (err) {
          await host.external.deleteSession(opened.session.id, ws.root).catch(() => {});
          if (allocatedWorktree) {
            await host.worktrees
              .remove({ id: allocatedWorktree.record.id, force: true })
              .catch(() => {});
          }
          throw err;
        }
      }
      return opened;
    }
    case 'external.snapshot': {
      const p = host.validatedParams(method, params);
      const { snap } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      return snap;
    }
    case 'external.subscribe': {
      const p = host.validatedParams(method, params);
      const { snap } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      const existing = host.externalStreams.get(p.subscriptionId);
      if (existing) {
        existing.unsubscribe();
        existing.stream.close();
        host.externalStreams.delete(p.subscriptionId);
      }
      let previousSnapshot: Output<'external.snapshot'> | undefined =
        RESULTS['external.snapshot'].parse(snap);
      const stream = new LatestSnapshot<Output<'external.snapshot'>>(
        (subscriptionId, snapshot) => {
          const delta = buildExternalDelta(previousSnapshot, snapshot);
          previousSnapshot = snapshot;
          return host.notify(
            { type: 'external.delta', subscriptionId, sessionId: snap.session.id, ...delta },
            'data',
          );
        },
        (subscriptionId) => {
          const staleSub = host.externalStreams.get(subscriptionId);
          if (staleSub) {
            staleSub.unsubscribe();
            host.externalStreams.delete(subscriptionId);
          }
          if (!host.kernel.dead) {
            void host
              .notify(
                {
                  type: 'external.snapshotInvalidated',
                  subscriptionId,
                  sessionId: snap.session.id,
                },
                'control',
              )
              .catch(() => {});
          }
        },
      );
      stream.subscribe(p.subscriptionId);
      const unsubscribe = host.external.subscribeSession(snap.session.id, (nextSnap) => {
        stream.push(RESULTS['external.snapshot'].parse(nextSnap));
      });
      host.externalStreams.set(p.subscriptionId, {
        sessionId: snap.session.id,
        stream,
        unsubscribe,
      });
      return snap;
    }
    case 'external.unsubscribe': {
      const p = host.validatedParams(method, params);
      const sub = host.externalStreams.get(p.subscriptionId);
      if (sub) {
        sub.unsubscribe();
        sub.stream.unsubscribe(p.subscriptionId);
        host.externalStreams.delete(p.subscriptionId);
      }
      return {};
    }
    case 'external.prompt': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      return await host.external.dispatchPrompt({
        sessionId: current.session.id,
        text: p.text,
        expectedWorkspaceRoot: ws.root,
        ...(p.configOverrides ? { configOverrides: p.configOverrides } : {}),
        ...(p.handoff ? { handoff: p.handoff } : {}),
        ...(p.references ? { references: p.references } : {}),
        ...(p.collaboration
          ? {
              onTurnSettled: host.collaboration.createExternalTurnSettledReviewer({
                workspaceId: p.workspaceId,
                sessionId: current.session.id,
                promptText: p.text,
                intent: p.collaboration,
              }),
            }
          : {}),
      });
    }
    case 'external.rename': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      return await host.external.renameSession({
        sessionId: current.session.id,
        title: p.title,
        expectedWorkspaceRoot: ws.root,
      });
    }
    case 'external.setConfig': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      return await host.external.setSessionConfig({
        sessionId: current.session.id,
        configId: p.configId,
        category: p.category,
        value: p.value,
        expectedWorkspaceRoot: ws.root,
      });
    }
    case 'external.approve': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      await host.external.approveSession({
        sessionId: current.session.id,
        approvalId: p.approvalId,
        ...(p.optionId ? { optionId: p.optionId } : {}),
        ...(p.cancel !== undefined ? { cancel: p.cancel } : {}),
        expectedWorkspaceRoot: ws.root,
      });
      return {};
    }
    case 'external.cancel': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      await host.external.cancelSession(current.session.id, ws.root);
      return {};
    }
    case 'external.close': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      await host.terminals.closeBySession(`external:${current.session.id}`);
      await host.external.closeSession(current.session.id, ws.root);
      return {};
    }
    case 'external.archived': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      return { items: host.external.listSessions(ws.root, { onlyArchived: true }) };
    }
    case 'external.archive': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      const archived = await host.external.archiveSession(current.session.id, ws.root);
      if (archived) await host.terminals.closeBySession(`external:${current.session.id}`);
      return { archived };
    }
    case 'external.unarchive': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      const restored = await host.external.unarchiveSession(current.session.id, ws.root);
      return { restored };
    }
    case 'external.delete': {
      const p = host.validatedParams(method, params);
      const { ws, snap: current } = host.requireOwnedExternalSession(p.workspaceId, p.sessionId);
      const ownedWorktreeId = current.worktree?.id ?? current.session.worktree?.id;
      await host.terminals.closeBySession(`external:${current.session.id}`);
      for (const [subId, sub] of host.externalStreams) {
        if (sub.sessionId === current.session.id) {
          sub.unsubscribe();
          sub.stream.close();
          host.externalStreams.delete(subId);
        }
      }
      const deleted = await host.external.deleteSession(current.session.id, ws.root);
      if (deleted && ownedWorktreeId) {
        await cleanupOrphanedWorktreeAfterSessionDelete(host, ws.id, ownedWorktreeId);
      }
      return { deleted };
    }
    case 'diagnostics.queryLogs': {
      const p = host.validatedParams(method, params);
      return await host.observability.query(p);
    }
    case 'diagnostics.getLogStats': {
      return await host.observability.stats();
    }
    case 'diagnostics.buildBundle': {
      const p = host.validatedParams(method, params);
      return await host.observability.buildDiagnosticBundle(p);
    }
    case 'diagnostics.recordMainEvent': {
      const p = host.validatedParams(method, params);
      const input = {
        level: p.level,
        process: 'main' as const,
        event: p.event,
        sessionId: p.sessionId ?? 'desktop-main',
        fields: p.fields ?? {},
      };
      if (p.event.startsWith('browser.'))
        await host.observability.logger.recordAudit({ ...input, domain: 'desktop.browser' });
      else if (isRemoteAudit(p.event))
        await host.observability.logger.recordAudit({ ...input, domain: 'host.remote' });
      else await host.observability.logger.record({ ...input, domain: 'desktop.main' });
      return {};
    }
    case 'diagnostics.reportClientError': {
      const p = host.validatedParams(method, params);
      const now = Date.now();
      while (
        host.clientErrorTimestamps.length > 0 &&
        now - (host.clientErrorTimestamps[0] ?? 0) >= host.clientErrorWindowMs
      ) {
        host.clientErrorTimestamps.shift();
      }
      if (host.clientErrorTimestamps.length >= host.clientErrorMaxPerWindow) {
        return {};
      }
      host.clientErrorTimestamps.push(now);
      const surface = sanitizeClientSurface(p.surface);
      const componentStackDigest = p.componentStack ? digestLogPath(p.componentStack) : undefined;
      await host.observability.logger.record({
        level: 'error',
        domain: 'desktop.renderer',
        process: 'renderer',
        event:
          p.source === 'error-boundary'
            ? 'renderer.error_boundary'
            : p.source === 'unhandled-rejection'
              ? 'renderer.unhandled_rejection'
              : 'renderer.uncaught_error',
        sessionId: 'desktop-renderer',
        fields: {
          source: p.source,
          errorName: sanitizeClientErrorName(p.errorName),
          ...(surface ? { surface } : {}),
          ...(componentStackDigest ? { componentStackDigest } : {}),
        },
      });
      return {};
    }
    default: {
      const configRes = await handleDesktopConfigRpc(method, params, {
        homeDir: host.workspaces.home,
        observability: host.observability,
        getWorkspaceRoot: (id) => host.workspaces.get(id).root,
        getSession: (id) => host.kernel.session(id),
      });
      if (configRes.handled) return configRes.result;
      const gitRes = await handleGitWorkbenchRpc(method, params, {
        resolveRoot: (workspaceId, worktreeId) =>
          resolveVerifiedExecutionRoot(host, workspaceId, worktreeId),
        isManaged: (root) => !!host.worktrees.findByPath(root),
        logger: host.observability.logger,
        homeDirectory: host.workspaces.home,
      });
      if (gitRes !== undefined) return gitRes;
      const res = await handleV019DesktopRpc(method, params, {
        homeDir: host.workspaces.home,
        observability: host.observability,
      });
      if (res.handled) return res.result;
      const v0115Res = await handleV0115DesktopRpc(method, params, {
        homeDir: host.workspaces.home,
        logger: host.observability.logger,
        resolveRoot: (workspaceId, worktreeId) =>
          resolveVerifiedExecutionRoot(host, workspaceId, worktreeId),
        getWorkspaceRoot: (id) => host.workspaces.get(id).root,
        isWorkspaceTrusted: (id) => host.workspaces.get(id).trusted,
        getLiveSession: (id) => {
          const slot = host.kernel.session(id);
          if (!slot) return undefined;
          return {
            workspaceId: slot.scope.workspaceId,
            getHistory: () => slot.handle.session.getHistory(),
            getActiveModel: () => slot.handle.session.getActiveProfile().id,
            getSystemPrompt: () => slot.handle.session.getSystemPrompt(),
          };
        },
      });
      if (v0115Res.handled) return v0115Res.result;
      throw new Error('FORBIDDEN');
    }
  }
}
