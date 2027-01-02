import { isSamePath } from '@kiturone/kapibala';
import { WorktreeError } from '@kiturone/kapibala-host/internal';
import type { JsonValue, WireRequest } from '@kiturone/kapibala-host/protocol';
import { LocalHostError } from '../errors.js';
import {
  toExternalHarnessWire,
  toExternalProbeWire,
  toExternalSessionWire,
  toExternalSnapshotWire,
  toExternalTemplateWire,
} from '../external-wire.js';
import { redactText, sanitizeDisplayText } from '../redaction.js';
import { loadCredentialSecrets } from '../resources.js';
import { projectWatchListItems } from '../watch-projection.js';
import {
  type LocalHostConnectionContext,
  ROUTE_UNHANDLED,
  mapCheckpointDiff,
  mapCheckpointItems,
  mapCheckpointRestoreOutcome,
  requireAbsolute,
} from './helpers.js';

/** 处理检查点、Worktree、监视、证据、上下文洞察与外部代理类 RPC。 */
export async function handleWorktreeExternalRoute(
  request: WireRequest,
  ctx: LocalHostConnectionContext,
): Promise<JsonValue | typeof ROUTE_UNHANDLED> {
  switch (request.method) {
    case 'checkpoint/list': {
      ctx.requireCapability('checkpoint');
      if (request.params.external) {
        ctx.requireCapability('external-session');
        return mapCheckpointItems(
          await ctx.server.external.listSessionCheckpoints(request.params.sessionId),
        );
      }
      if (!ctx.subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
      const entry = ctx.server.registry.get(request.params.sessionId);
      if (!entry.resources.checkpoints) throw new LocalHostError('INVALID_REQUEST');
      return mapCheckpointItems(await entry.resources.checkpoints());
    }
    case 'checkpoint/diff': {
      ctx.requireCapability('checkpoint');
      const { ordinal, fromOrdinal, toOrdinal, includeLiveWorktree } = request.params;
      const diffOpts = {
        ...(ordinal !== undefined ? { ordinal } : {}),
        ...(fromOrdinal !== undefined ? { fromOrdinal } : {}),
        ...(toOrdinal !== undefined ? { toOrdinal } : {}),
        ...(includeLiveWorktree !== undefined ? { includeLiveWorktree } : {}),
      };
      if (request.params.external) {
        ctx.requireCapability('external-session');
        return mapCheckpointDiff(
          await ctx.server.external.diffSessionCheckpoints({
            sessionId: request.params.sessionId,
            ...diffOpts,
          }),
        );
      }
      if (!ctx.subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
      const entry = ctx.server.registry.get(request.params.sessionId);
      if (!entry.resources.checkpointDiff) throw new LocalHostError('INVALID_REQUEST');
      return mapCheckpointDiff(await entry.resources.checkpointDiff(diffOpts));
    }
    case 'checkpoint/restore': {
      ctx.requireCapability('checkpoint');
      if (request.params.external) {
        ctx.requireCapability('external-session');
        const resolvedId = ctx.server.attachOrVerifyExternalController(
          request.params.sessionId,
          ctx.clientId,
        );
        return mapCheckpointRestoreOutcome(
          await ctx.server.external.restoreSessionCheckpoint({
            sessionId: resolvedId,
            targetOrdinal: request.params.targetOrdinal,
            ...(request.params.force !== undefined ? { force: request.params.force } : {}),
          }),
        );
      }
      const entry = ctx.server.registry.get(request.params.sessionId);
      if (!entry.controller || entry.controller.clientId !== ctx.clientId) {
        throw new Error('CONTROL_REQUIRED');
      }
      const maybeEpochs = request.params as {
        streamEpoch?: string;
        controlEpoch?: string;
      };
      if (
        entry.closing ||
        !entry.streamEpoch ||
        !entry.controller.epoch ||
        !ctx.subscriptions.has(entry.sessionId) ||
        (maybeEpochs.streamEpoch !== undefined && maybeEpochs.streamEpoch !== entry.streamEpoch) ||
        (maybeEpochs.controlEpoch !== undefined &&
          maybeEpochs.controlEpoch !== entry.controller.epoch)
      ) {
        throw new Error('STALE_CONTROL');
      }
      if (entry.active || entry.needsCleanup) throw new Error('SESSION_BUSY');
      if (!entry.resources.restoreCheckpoint) throw new LocalHostError('INVALID_REQUEST');
      return mapCheckpointRestoreOutcome(
        await entry.resources.restoreCheckpoint(request.params.targetOrdinal, request.params.force),
      );
    }
    case 'worktree/list': {
      ctx.requireCapability('worktree');
      const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
      const items = ctx.server.worktrees.list(root).map((rec) => ({
        id: rec.id,
        projectRoot: rec.projectRoot,
        worktreePath: rec.worktreePath,
        branch: rec.branch,
        baseRef: rec.baseRef,
        baseCommit: rec.baseCommit,
        createdAt: rec.createdAt,
      }));
      return { items };
    }
    case 'worktree/create': {
      ctx.requireCapability('worktree');
      const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
      const created = await ctx.server.worktrees.create({
        projectRoot: root,
        ...(request.params.name ? { name: request.params.name } : {}),
        ...(request.params.branch ? { branch: request.params.branch } : {}),
        ...(request.params.baseRef ? { baseRef: request.params.baseRef } : {}),
      });
      return {
        id: created.binding.id,
        projectRoot: created.binding.projectRoot,
        worktreePath: created.binding.worktreePath,
        branch: created.binding.branch,
        baseRef: created.binding.baseRef,
        baseCommit: created.binding.baseCommit,
        createdAt: created.binding.createdAt,
      };
    }
    case 'worktree/status': {
      ctx.requireCapability('worktree');
      const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
      ctx.server.requireOwnedWorktree(request.params.id, root);
      const status = await ctx.server.worktrees.status(request.params.id);
      return {
        id: status.id,
        projectRoot: status.projectRoot,
        worktreePath: status.worktreePath,
        branch: status.branch,
        baseRef: status.baseRef,
        baseCommit: status.baseCommit,
        headCommit: status.headCommit ?? null,
        exists: status.exists,
        linkVerified: status.linkVerified,
        dirty: status.dirty,
        untrackedCount: status.untrackedCount,
        aheadCount: status.aheadCount,
        behindCount: status.behindCount,
        additions: status.additions,
        deletions: status.deletions,
        changedFiles: status.changedFiles.map((f) => ({
          path: f.path,
          status: f.status,
          oldPath: f.oldPath ?? null,
          additions: f.additions,
          deletions: f.deletions,
          binary: f.binary,
        })),
      };
    }
    case 'worktree/diff': {
      ctx.requireCapability('worktree');
      const { root, secrets } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
      ctx.server.requireOwnedWorktree(request.params.id, root);
      const diff = await ctx.server.worktrees.diff(request.params.id);
      return {
        id: diff.id,
        branch: diff.branch,
        baseCommit: diff.baseCommit,
        headCommit: diff.headCommit,
        additions: diff.additions,
        deletions: diff.deletions,
        truncated: diff.truncated,
        files: diff.files.map((f) => ({
          path: redactText(f.path, secrets),
          status: f.status,
          originalPath: f.oldPath ? redactText(f.oldPath, secrets) : null,
          additions: f.additions,
          deletions: f.deletions,
          binary: f.binary,
          patch: redactText(f.patch, secrets),
          truncated: f.truncated,
        })),
      };
    }
    case 'worktree/previewMerge': {
      ctx.requireCapability('worktree');
      const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
      ctx.server.requireOwnedWorktree(request.params.id, root);
      const preview = await ctx.server.worktrees.previewMerge(request.params.id);
      return {
        worktreeId: preview.id,
        branch: preview.branch,
        baseRef: preview.targetBranch,
        aheadCount: preview.aheadCount,
        behindCount: preview.behindCount,
        worktreeDirty: preview.worktreeDirty,
        mainDirty: preview.mainDirty,
        canApply: preview.canApply,
        blockingReason: preview.blockingReason ?? null,
        additions: preview.additions,
        deletions: preview.deletions,
        previewToken: preview.previewToken,
        changedFiles: preview.changedFiles.map((f) => ({
          path: f.path,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
        })),
      };
    }
    case 'worktree/applyMerge': {
      ctx.requireCapability('worktree');
      const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
      ctx.server.requireOwnedWorktree(request.params.id, root);
      const outcome = await ctx.server.worktrees.applyMerge({
        id: request.params.id,
        previewToken: request.params.previewToken,
        ...(request.params.commitMessage ? { commitMessage: request.params.commitMessage } : {}),
      });
      if (outcome.status === 'conflict') {
        return {
          status: 'conflict',
          mergedCommit: null,
          targetBranch: null,
          conflictedFiles: [...outcome.conflictedFiles],
        };
      }
      return {
        status: 'merged',
        mergedCommit: outcome.mergedCommit,
        targetBranch: outcome.targetBranch,
        conflictedFiles: [],
      };
    }
    case 'worktree/remove': {
      ctx.requireCapability('worktree');
      const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
      ctx.server.requireOwnedWorktree(request.params.id, root);
      const outcome = await ctx.server.worktrees.remove({
        id: request.params.id,
        ...(request.params.force !== undefined ? { force: request.params.force } : {}),
        onBeforeRemove: async (rec) => {
          const closedSessionIds = await ctx.server.registry.closeIdleSessionsInWorktree(
            rec.worktreePath,
          );
          for (const sessionId of closedSessionIds) {
            ctx.server.clearPendingQuestionsForSession(sessionId);
            for (const cleanup of ctx.server.peerSessionCleanups.values()) {
              cleanup(sessionId);
            }
            ctx.server.approvals.get(sessionId)?.dispose();
            ctx.server.approvals.delete(sessionId);
          }
          const matchingExternal = ctx.server.external
            .listSessions(root)
            .filter(
              (ext) =>
                ext.status === 'idle' &&
                ext.worktree &&
                isSamePath(ext.worktree.worktreePath, rec.worktreePath),
            );
          for (const ext of matchingExternal) {
            await ctx.server.external.closeSession(ext.id, root).catch(() => {});
            ctx.server.externalControllers.delete(ext.id);
          }
        },
      });
      if (!outcome.removed) {
        return {
          removed: false,
          reason: outcome.reason,
          details: [...outcome.details],
        };
      }
      return {
        removed: true,
        reason: null,
        details: [],
      };
    }
    case 'watch/list': {
      // 与 session/snapshot 同门禁：先 attach 才允许读取该会话的观察面。
      if (!ctx.subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
      const entry = ctx.server.registry.get(request.params.sessionId);
      return {
        items: projectWatchListItems(
          entry.resources.watches?.list() ?? [],
          ctx.negotiatedCapabilities,
        ),
      };
    }
    case 'watch/cancel': {
      const entry = ctx.server.registry.control(
        request.params.sessionId,
        ctx.clientId,
        request.params,
      );
      const watches = entry.resources.watches;
      // 未布置触发源的宿主明确拒绝，避免客户端把空操作当成已取消。
      if (!watches) throw new LocalHostError('INVALID_REQUEST');
      await watches.cancel(request.params.watchId);
      return { cancelled: true };
    }
    case 'evidence/read': {
      // 与 watch/list 同门禁：先 attach 才允许读取该会话的观察面。
      if (!ctx.subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
      const entry = ctx.server.registry.get(request.params.sessionId);
      if (!entry.resources.evidence) throw new LocalHostError('INVALID_REQUEST');
      // ViewEvidence 全部由 JSON 原生值组成；readonly 只是编译期约束，不改变 wire 形状。
      return (await entry.resources.evidence()) as unknown as JsonValue;
    }
    case 'context/inspect': {
      ctx.requireCapability('context-inspect');
      if (request.params.external) {
        ctx.requireCapability('external-session');
        return ctx.server.external.inspectContext(request.params.sessionId) as unknown as JsonValue;
      }
      if (!ctx.subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
      const entry = ctx.server.registry.get(request.params.sessionId);
      if (!entry.resources.inspectContext) throw new LocalHostError('INVALID_REQUEST');
      return (await entry.resources.inspectContext()) as unknown as JsonValue;
    }
    case 'external/harnesses': {
      ctx.requireCapability('external-session');
      const { harnesses, templates } = ctx.server.external.listHarnesses();
      return {
        harnesses: harnesses.map(toExternalHarnessWire),
        templates: templates.map(toExternalTemplateWire),
      } as unknown as JsonValue;
    }
    case 'external/harnessSave': {
      ctx.requireCapability('external-session');
      const p = request.params;
      const harnesses = p.builtin
        ? ctx.server.external.saveBuiltinOverride(p.id, {
            ...(p.command !== undefined ? { command: p.command } : {}),
            ...(p.args !== undefined ? { args: p.args } : {}),
            ...(p.envFrom !== undefined ? { envFrom: p.envFrom } : {}),
            ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
          })
        : ctx.server.external.saveCustomHarness({
            id: p.id,
            name: p.name ?? p.id,
            command: p.command ?? '',
            args: p.args ?? [],
            ...(p.registryId ? { registryId: p.registryId } : {}),
            ...(p.envFrom ? { envFrom: p.envFrom } : {}),
            enabled: p.enabled ?? true,
          });
      return {
        harnesses: harnesses.map(toExternalHarnessWire),
      } as unknown as JsonValue;
    }
    case 'external/harnessReset': {
      ctx.requireCapability('external-session');
      return {
        harnesses: ctx.server.external
          .resetBuiltinOverride(request.params.id)
          .map(toExternalHarnessWire),
      } as unknown as JsonValue;
    }
    case 'external/harnessToggle': {
      ctx.requireCapability('external-session');
      return {
        harnesses: ctx.server.external
          .toggleHarness(request.params.id, request.params.enabled)
          .map(toExternalHarnessWire),
      } as unknown as JsonValue;
    }
    case 'external/harnessDelete': {
      ctx.requireCapability('external-session');
      return {
        harnesses: ctx.server.external
          .deleteCustomHarness(request.params.id)
          .map(toExternalHarnessWire),
      } as unknown as JsonValue;
    }
    case 'external/harnessTest': {
      ctx.requireCapability('external-session');
      if (request.params.workspaceRoot !== undefined) {
        requireAbsolute(request.params.workspaceRoot);
      }
      const probe = await ctx.server.external.testHarness(
        request.params.id,
        request.params.workspaceRoot,
      );
      return toExternalProbeWire(probe) as unknown as JsonValue;
    }
    case 'external/list': {
      ctx.requireCapability('external-session');
      requireAbsolute(request.params.workspaceRoot);
      const extWireOpts = ctx.getExtWireOpts();
      return {
        items: ctx.server.external
          .listSessions(request.params.workspaceRoot)
          .map((item) => toExternalSessionWire(item, extWireOpts)),
      } as unknown as JsonValue;
    }
    case 'external/open': {
      ctx.requireCapability('external-session');
      requireAbsolute(request.params.workspaceRoot);
      const extWireOpts = ctx.getExtWireOpts();
      if (request.params.worktree !== undefined) {
        ctx.requireCapability('worktree');
      }
      if (request.params.worktree?.enabled) {
        const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
        const created = await ctx.server.worktrees.create({
          projectRoot: root,
          ...(request.params.title ? { name: request.params.title } : {}),
          ...(request.params.worktree.branch ? { branch: request.params.worktree.branch } : {}),
          ...(request.params.worktree.baseRef ? { baseRef: request.params.worktree.baseRef } : {}),
        });
        try {
          const snap = await ctx.server.external.openSession({
            projectRoot: root,
            workspaceRoot: created.binding.worktreePath,
            worktree: created.binding,
            harnessId: request.params.harnessId,
            ...(request.params.title ? { title: request.params.title } : {}),
          });
          ctx.server.externalControllers.set(snap.session.id, ctx.clientId);
          return toExternalSnapshotWire(snap, extWireOpts) as unknown as JsonValue;
        } catch (openErr) {
          await ctx.server.worktrees.remove({ id: created.record.id, force: true }).catch(() => {});
          throw openErr;
        }
      }
      const { worktree: _unusedWorktreeOpt, ...openParams } = request.params;
      const snap = await ctx.server.external.openSession(openParams);
      ctx.server.externalControllers.set(snap.session.id, ctx.clientId);
      return toExternalSnapshotWire(snap, extWireOpts) as unknown as JsonValue;
    }
    case 'external/attach': {
      ctx.requireCapability('external-session');
      const extWireOpts = ctx.getExtWireOpts();
      const snap = ctx.server.external.getSnapshot(request.params.sessionId);
      const resolvedId = snap.session.id;
      if (!ctx.server.externalControllers.has(resolvedId)) {
        ctx.server.externalControllers.set(resolvedId, ctx.clientId);
      }
      ctx.externalSubscriptions.get(resolvedId)?.();
      ctx.externalSubscriptions.set(
        resolvedId,
        ctx.server.external.subscribeSession(resolvedId, (nextSnap) => {
          ctx.getPeer().notifyExternal({
            sessionId: resolvedId,
            sequence: nextSnap.sequence,
            snapshot: toExternalSnapshotWire(nextSnap, extWireOpts),
          });
        }),
      );
      return toExternalSnapshotWire(snap, extWireOpts) as unknown as JsonValue;
    }
    case 'external/detach': {
      ctx.requireCapability('external-session');
      const resolvedId = ctx.server.external.resolveSessionId(request.params.sessionId);
      ctx.externalSubscriptions.get(resolvedId)?.();
      ctx.externalSubscriptions.delete(resolvedId);
      if (ctx.server.externalControllers.get(resolvedId) === ctx.clientId) {
        ctx.server.externalControllers.delete(resolvedId);
        await ctx.server.external.cancelSession(resolvedId).catch(() => {});
      }
      return { detached: true };
    }
    case 'external/snapshot': {
      ctx.requireCapability('external-session');
      return toExternalSnapshotWire(
        ctx.server.external.getSnapshot(request.params.sessionId),
        ctx.getExtWireOpts(),
      ) as unknown as JsonValue;
    }
    case 'external/prompt': {
      ctx.requireCapability('external-session');
      const resolvedId = ctx.server.attachOrVerifyExternalController(
        request.params.sessionId,
        ctx.clientId,
      );
      const snap = await ctx.server.external.promptSession({
        sessionId: resolvedId,
        text: request.params.text,
      });
      return toExternalSnapshotWire(snap, ctx.getExtWireOpts()) as unknown as JsonValue;
    }
    case 'external/approve': {
      ctx.requireCapability('external-session');
      const resolvedId = ctx.server.attachOrVerifyExternalController(
        request.params.sessionId,
        ctx.clientId,
      );
      await ctx.server.external.approveSession({
        ...request.params,
        sessionId: resolvedId,
      });
      return { resolved: true };
    }
    case 'external/cancel': {
      ctx.requireCapability('external-session');
      const resolvedId = ctx.server.external.resolveSessionId(request.params.sessionId);
      const owner = ctx.server.externalControllers.get(resolvedId);
      if (owner !== undefined && owner !== ctx.clientId) {
        throw new Error('CONTROL_REQUIRED');
      }
      await ctx.server.external.cancelSession(resolvedId);
      return { cancellationRequested: true };
    }
    case 'external/close': {
      ctx.requireCapability('external-session');
      const resolvedId = ctx.server.attachOrVerifyExternalController(
        request.params.sessionId,
        ctx.clientId,
      );
      await ctx.server.external.closeSession(resolvedId);
      ctx.server.externalControllers.delete(resolvedId);
      return { closed: true };
    }
    case 'external/delete': {
      ctx.requireCapability('external-session');
      const resolvedId = ctx.server.attachOrVerifyExternalController(
        request.params.sessionId,
        ctx.clientId,
      );
      ctx.externalSubscriptions.get(resolvedId)?.();
      ctx.externalSubscriptions.delete(resolvedId);
      const deleted = await ctx.server.external.deleteSession(resolvedId);
      ctx.server.externalControllers.delete(resolvedId);
      return { deleted };
    }
    default:
      return ROUTE_UNHANDLED;
  }
}
