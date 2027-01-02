import { WorktreeError } from '@kiturone/kapibala-host/internal';
import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import type { Method } from '../../shared/contracts.js';
import type { DesktopHost } from '../desktop-host.js';
import { UNHANDLED } from './dispatch-workspace-resources.js';
import { checkoutLocalGitBranch, clampDesktopDiffFiles } from './host-utils.js';
import {
  closeIdleResourcesInWorktree,
  collectBoundWorktreeIds,
  diffCheckpointsRpc,
  listCheckpointsRpc,
  requireOwnedWorktree,
  resolveTerminalTarget,
  restoreCheckpointRpc,
} from './worktree-checkpoint-ops.js';

/**
 * 分发检查点、Git Worktree、终端与展示流订阅类 RPC。
 */
export async function dispatchWorktreeTerminalRpc(
  host: DesktopHost,
  method: Method,
  params: unknown,
): Promise<unknown> {
  switch (method) {
    case 'checkpoint.list': {
      const p = host.validatedParams(method, params);
      return await listCheckpointsRpc(host, p);
    }
    case 'checkpoint.diff': {
      const p = host.validatedParams(method, params);
      return await diffCheckpointsRpc(host, p);
    }
    case 'checkpoint.restore': {
      const p = host.validatedParams(method, params);
      return await restoreCheckpointRpc(host, p);
    }
    case 'worktree.list': {
      const p = host.validatedParams(method, params);
      return await host.listWorktrees(p.workspaceId);
    }
    case 'worktree.checkout': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      if (ws.kind !== 'project') throw new Error('WORKSPACE_KIND_INVALID');
      if (host.worktrees.findByPath(ws.root)) throw new Error('WORKTREE_BRANCH_MISMATCH');
      return await checkoutLocalGitBranch(ws.root, p.branch, p.create === true);
    }
    case 'worktree.create': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      const created = await host.worktrees.create({
        projectRoot: ws.root,
        ...(p.name ? { name: p.name } : {}),
        ...(p.branch ? { branch: p.branch } : {}),
        ...(p.baseRef ? { baseRef: p.baseRef } : {}),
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
    case 'worktree.status': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      requireOwnedWorktree(host, p.id, ws.root);
      const st = await host.worktrees.status(p.id);
      return {
        id: st.id,
        projectRoot: st.projectRoot,
        worktreePath: st.worktreePath,
        branch: st.branch,
        baseRef: st.baseRef,
        baseCommit: st.baseCommit,
        ...(st.headCommit ? { headCommit: st.headCommit } : {}),
        exists: st.exists,
        linkVerified: st.linkVerified,
        dirty: st.dirty,
        untrackedCount: st.untrackedCount,
        aheadCount: st.aheadCount,
        behindCount: st.behindCount,
        additions: st.additions,
        deletions: st.deletions,
        changedFiles: st.changedFiles.map((f) => ({
          path: f.path,
          status: f.status,
          ...(f.oldPath ? { oldPath: f.oldPath } : {}),
          additions: f.additions,
          deletions: f.deletions,
          binary: f.binary,
        })),
      };
    }
    case 'worktree.diff': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      requireOwnedWorktree(host, p.id, ws.root);
      const redact = host.settings.captureRedactor(p.workspaceId);
      const diff = await host.worktrees.diff(p.id);
      const mapped: ViewFileDiff[] = diff.files.map((f) => ({
        path: redact(f.path),
        status: f.status,
        ...(f.oldPath ? { originalPath: redact(f.oldPath) } : {}),
        additions: f.additions,
        deletions: f.deletions,
        binary: f.binary,
        patch: redact(f.patch),
        truncated: f.truncated,
      }));
      const clamped = clampDesktopDiffFiles(mapped);
      return {
        id: diff.id,
        branch: diff.branch,
        baseCommit: diff.baseCommit,
        headCommit: diff.headCommit,
        additions: diff.additions,
        deletions: diff.deletions,
        truncated: diff.truncated || clamped.truncated,
        files: clamped.files,
      };
    }
    case 'worktree.previewMerge': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      requireOwnedWorktree(host, p.id, ws.root);
      const preview = await host.worktrees.previewMerge(p.id);
      return {
        worktreeId: preview.id,
        branch: preview.branch,
        baseRef: preview.targetBranch,
        aheadCount: preview.aheadCount,
        behindCount: preview.behindCount,
        worktreeDirty: preview.worktreeDirty,
        mainDirty: preview.mainDirty,
        canApply: preview.canApply,
        ...(preview.blockingReason ? { blockingReason: preview.blockingReason } : {}),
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
    case 'worktree.applyMerge': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      requireOwnedWorktree(host, p.id, ws.root);
      const outcome = await host.worktrees.applyMerge({
        id: p.id,
        previewToken: p.previewToken,
        ...(p.commitMessage ? { commitMessage: p.commitMessage } : {}),
      });
      if (outcome.status === 'conflict') {
        return {
          status: 'conflict',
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
    case 'worktree.remove': {
      const p = host.validatedParams(method, params);
      const ws = host.workspaces.get(p.workspaceId, true);
      requireOwnedWorktree(host, p.id, ws.root);
      const outcome = await host.worktrees.remove({
        id: p.id,
        ...(p.force !== undefined ? { force: p.force } : {}),
        onBeforeRemove: async (rec) => {
          await closeIdleResourcesInWorktree(host, ws.id, ws.root, rec.worktreePath);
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
        details: [],
      };
    }
    case 'terminal.listShells': {
      const p = host.validatedParams(method, params);
      host.workspaces.get(p.workspaceId, true);
      return {
        shells: host.terminals.listShells(),
        activeTerminalsCount: host.terminals.liveCount(),
      };
    }
    case 'terminal.ensure': {
      const p = host.validatedParams(method, params);
      const target = await resolveTerminalTarget(host, p.workspaceId, p.sessionKey);
      return await host.terminals.ensure({
        workspaceId: p.workspaceId,
        sessionKey: p.sessionKey,
        cwd: target.cwd,
        cwdLabel: target.cwdLabel,
        ...(p.shellId ? { shellId: p.shellId } : {}),
        ...(p.cols !== undefined ? { cols: p.cols } : {}),
        ...(p.rows !== undefined ? { rows: p.rows } : {}),
      });
    }
    case 'terminal.create': {
      const p = host.validatedParams(method, params);
      const target = await resolveTerminalTarget(host, p.workspaceId, p.sessionKey);
      return await host.terminals.create({
        workspaceId: p.workspaceId,
        sessionKey: p.sessionKey,
        cwd: target.cwd,
        cwdLabel: target.cwdLabel,
        ...(p.shellId ? { shellId: p.shellId } : {}),
        ...(p.replaceTerminalId ? { replaceTerminalId: p.replaceTerminalId } : {}),
        ...(p.cols !== undefined ? { cols: p.cols } : {}),
        ...(p.rows !== undefined ? { rows: p.rows } : {}),
      });
    }
    case 'terminal.write': {
      const p = host.validatedParams(method, params);
      host.workspaces.get(p.workspaceId, true);
      host.terminals.write(p);
      return {};
    }
    case 'terminal.resize': {
      const p = host.validatedParams(method, params);
      host.workspaces.get(p.workspaceId, true);
      host.terminals.resize(p);
      return {};
    }
    case 'terminal.clear': {
      const p = host.validatedParams(method, params);
      host.workspaces.get(p.workspaceId, true);
      host.terminals.clear(p);
      return {};
    }
    case 'terminal.close': {
      const p = host.validatedParams(method, params);
      host.workspaces.get(p.workspaceId, true);
      return await host.terminals.close(p);
    }
    case 'presentation.subscribe':
    case 'presentation.resync': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      // 本地视图即本地持有：远程独占会话从这一刻起不再参与空闲回收。
      host.kernel.claimLocal(slot);
      host.kernel.views.subscribe(slot, p.subscriptionId);
      return {};
    }
    case 'presentation.unsubscribe': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      host.kernel.views.unsubscribe(slot, p.subscriptionId);
      return {};
    }
    case 'presentation.installed': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      host.kernel.views.install(slot, p);
      return {};
    }
    default:
      return UNHANDLED;
  }
}
