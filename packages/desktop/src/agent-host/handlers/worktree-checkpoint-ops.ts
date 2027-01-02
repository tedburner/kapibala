import fs from 'node:fs';
import path from 'node:path';
import { type SessionWorktreeBinding, isSamePath, toNativePhysicalPath } from '@kiturone/kapibala';
import { redactText } from '@kiturone/kapibala-host/host';
import { WorktreeError, sanitizeDisplayText } from '@kiturone/kapibala-host/internal';
import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import type { Output } from '../../shared/contracts.js';
import type { DesktopHost } from '../desktop-host.js';
import { clampDesktopDiffFiles, readLocalGitBranches } from './host-utils.js';

export function resolveVerifiedExecutionRoot(
  host: DesktopHost,
  workspaceId: string,
  worktreeId?: string,
): string {
  const workspace = host.workspaces.get(workspaceId, true);
  if (!worktreeId) return workspace.root;
  const rec = requireOwnedWorktree(host, worktreeId, workspace.root);
  if (!fs.existsSync(rec.worktreePath)) {
    throw new WorktreeError(
      'WORKTREE_NOT_FOUND',
      `Worktree directory missing: '${rec.worktreePath}'`,
    );
  }
  if (!host.worktrees.verifyLink(workspace.root, rec.worktreePath)) {
    throw new WorktreeError(
      'WORKTREE_LINK_INVALID',
      `Worktree link verification failed: '${rec.worktreePath}'`,
    );
  }
  return toNativePhysicalPath(rec.worktreePath);
}

/**
 * 列出指定工作区下的受管 Git Worktree，并结合当前空间内未归档本地会话、已打开槽位与外部会话计算占用状态（`inUse` / `prunable`）。
 */
export async function listWorktrees(
  host: DesktopHost,
  workspaceId: string,
): Promise<Output<'worktree.list'>> {
  const ws = host.workspaces.get(workspaceId, true);
  const [boundIds, gitInfo] = await Promise.all([
    collectBoundWorktreeIds(host, ws.id, ws.root, { includeArchived: false }),
    readLocalGitBranches(ws.root),
  ]);
  return {
    items: host.worktrees.list(ws.root).map((rec) => {
      const inUse = boundIds.has(rec.id);
      return {
        id: rec.id,
        projectRoot: rec.projectRoot,
        worktreePath: rec.worktreePath,
        branch: rec.branch,
        baseRef: rec.baseRef,
        baseCommit: rec.baseCommit,
        createdAt: rec.createdAt,
        inUse,
        prunable: !inUse,
      };
    }),
    ...(gitInfo.currentBranch ? { currentBranch: gitInfo.currentBranch } : {}),
    branches: gitInfo.branches,
  };
}

export async function collectBoundWorktreeIds(
  host: DesktopHost,
  workspaceId: string,
  workspaceRoot: string,
  options?: { readonly includeArchived?: boolean },
): Promise<Set<string>> {
  const bound = new Set<string>();
  for (const slot of host.kernel.allSlots()) {
    if (slot.scope.workspaceId !== workspaceId) continue;
    const wtId = slot.handle.worktree()?.id;
    if (wtId) bound.add(wtId);
  }
  const manager = host.workspaces.manager(workspaceId);
  try {
    let page = 1;
    for (;;) {
      const listed = await manager.list(page, {
        pageSize: 100,
        ...(options?.includeArchived ? { includeArchived: true } : {}),
      });
      for (const item of listed.items) {
        if (item.worktree?.id) bound.add(item.worktree.id);
      }
      if (page >= listed.pages) break;
      page += 1;
    }
  } finally {
    await manager.close();
  }
  try {
    for (const ext of host.external.listSessions(workspaceRoot, options)) {
      if (ext.worktree?.id) bound.add(ext.worktree.id);
    }
  } catch {
    // 外部会话目录不可读时不阻塞工作树列举。
  }
  return bound;
}

export async function cleanupOrphanedWorktreeAfterSessionDelete(
  host: DesktopHost,
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  try {
    const ws = host.workspaces.get(workspaceId, true);
    const rec = host.worktrees.get(worktreeId);
    if (!rec || !isSamePath(rec.projectRoot, ws.root)) return;
    const remainingRefs = await collectBoundWorktreeIds(host, ws.id, ws.root, {
      includeArchived: true,
    });
    if (remainingRefs.has(worktreeId)) return;
    await host.worktrees
      .remove({
        id: worktreeId,
        force: false,
        onBeforeRemove: async (targetRec) => {
          await closeIdleResourcesInWorktree(host, ws.id, ws.root, targetRec.worktreePath);
        },
      })
      .catch(() => {});
  } catch {
    // 会话删除已完成，工作树非强制回收失败（如存在未提交改动或未合并提交）静默保留目录。
  }
}

export function requireOwnedWorktree(host: DesktopHost, id: string, projectRoot: string) {
  const rec = host.worktrees.get(id);
  if (!rec || !isSamePath(rec.projectRoot, projectRoot)) {
    throw new WorktreeError('WORKTREE_NOT_FOUND', `Worktree '${id}' does not belong to workspace`);
  }
  return rec;
}

export function externalOwnerWorkspaceId(
  host: DesktopHost,
  session: {
    readonly workspaceRoot: string;
    readonly worktree?: { readonly projectRoot: string };
  },
): string | undefined {
  return host.workspaces.findIdByRoot(session.worktree?.projectRoot ?? session.workspaceRoot);
}

export async function closeIdleResourcesInWorktree(
  host: DesktopHost,
  workspaceId: string,
  workspaceRoot: string,
  worktreePath: string,
): Promise<void> {
  const idleSlots = host.kernel.allSlots().filter((slot) => {
    if (slot.scope.workspaceId !== workspaceId || slot.closing) return false;
    host.kernel.runs.settleIfDone(slot);
    if (slot.run && slot.run.phase !== 'idle') return false;
    const wt = slot.handle.worktree();
    return Boolean(wt && isSamePath(wt.worktreePath, worktreePath));
  });
  for (const slot of idleSlots) {
    await host.kernel.close(slot);
  }
  const idleExternals = host.external
    .listSessions(workspaceRoot)
    .filter(
      (ext) =>
        ext.status === 'idle' &&
        ext.worktree &&
        isSamePath(ext.worktree.worktreePath, worktreePath),
    );
  for (const ext of idleExternals) {
    await host.terminals.closeBySession(`external:${ext.id}`);
    await host.external.closeSession(ext.id, workspaceRoot).catch(() => {});
  }
  await host.terminals.closeByCwd(worktreePath);
}

/**
 * 严格在宿主侧校验 `sessionKey` 归属并反解受信任终端工作目录（`worktreePath ?? workspace.root`），
 * 杜绝渲染进程传入任意文件系统路径越界启动交互式 Shell。
 */
export async function resolveTerminalTarget(
  host: DesktopHost,
  workspaceId: string,
  sessionKey: string,
): Promise<{ readonly cwd: string; readonly cwdLabel: string }> {
  const ws = host.workspaces.get(workspaceId, true);
  if (sessionKey.startsWith('native:')) {
    const rest = sessionKey.slice('native:'.length);
    const colonIdx = rest.indexOf(':');
    if (colonIdx <= 0) throw new Error('FORBIDDEN');
    const keyWsId = rest.slice(0, colonIdx);
    const convId = rest.slice(colonIdx + 1);
    if (keyWsId !== workspaceId || !convId) throw new Error('FORBIDDEN');
    const openSlot = host.kernel.findSlot(workspaceId, convId);
    if (openSlot) {
      const wt = openSlot.handle.worktree();
      if (
        wt &&
        fs.existsSync(wt.worktreePath) &&
        host.worktrees.verifyLink(ws.root, wt.worktreePath)
      ) {
        return {
          cwd: toNativePhysicalPath(wt.worktreePath),
          cwdLabel: wt.branch || path.basename(wt.worktreePath),
        };
      }
      return { cwd: ws.root, cwdLabel: path.basename(ws.root) || ws.name };
    }
    const { executionRoot } = await resolveClosedConversationTarget(
      host,
      workspaceId,
      ws.root,
      convId,
      'fallback_root',
    );
    return { cwd: executionRoot, cwdLabel: path.basename(executionRoot) || ws.name };
  }
  if (sessionKey.startsWith('external:')) {
    const extId = sessionKey.slice('external:'.length);
    if (!extId) throw new Error('FORBIDDEN');
    const snap = host.external.getSnapshot(extId, ws.root);
    if (externalOwnerWorkspaceId(host, snap.session) !== ws.id) {
      throw new Error('FORBIDDEN');
    }
    const wt = snap.worktree;
    if (
      wt &&
      fs.existsSync(wt.worktreePath) &&
      host.worktrees.verifyLink(ws.root, wt.worktreePath)
    ) {
      return {
        cwd: toNativePhysicalPath(wt.worktreePath),
        cwdLabel: wt.branch || path.basename(wt.worktreePath),
      };
    }
    return {
      cwd: snap.session.workspaceRoot,
      cwdLabel: path.basename(snap.session.workspaceRoot) || ws.name,
    };
  }
  throw new Error('FORBIDDEN');
}

export async function resolveClosedConversationTarget(
  host: DesktopHost,
  workspaceId: string,
  workspaceRoot: string,
  conversationId: string,
  mode: 'strict_link' | 'fallback_root' = 'strict_link',
): Promise<{ readonly executionRoot: string }> {
  const manager = host.workspaces.manager(workspaceId);
  try {
    const openedHandle = await manager.open(conversationId, { autoUpgradeLegacy: false });
    try {
      const persistedWt: SessionWorktreeBinding | undefined = openedHandle.header?.worktree;
      if (!persistedWt) {
        return { executionRoot: workspaceRoot };
      }
      if (fs.existsSync(persistedWt.worktreePath)) {
        if (host.worktrees.verifyLink(workspaceRoot, persistedWt.worktreePath)) {
          return { executionRoot: toNativePhysicalPath(persistedWt.worktreePath) };
        }
        if (mode === 'fallback_root') {
          return { executionRoot: workspaceRoot };
        }
        throw new WorktreeError(
          'WORKTREE_LINK_INVALID',
          `Managed worktree link verification failed: ${persistedWt.worktreePath}`,
        );
      }
      return {
        executionRoot: mode === 'fallback_root' ? workspaceRoot : persistedWt.worktreePath,
      };
    } finally {
      await openedHandle.release();
    }
  } finally {
    await manager.close();
  }
}

export function resolveExternalIdIfMatch(
  host: DesktopHost,
  workspaceRoot: string,
  p: {
    readonly sessionId?: string;
    readonly conversationId?: string;
    readonly externalSessionId?: string;
  },
): string | undefined {
  if (p.externalSessionId) {
    return host.external.resolveSessionId(p.externalSessionId, workspaceRoot);
  }
  if (!p.conversationId && p.sessionId && !host.kernel.hasSession(p.sessionId)) {
    try {
      return host.external.resolveSessionId(p.sessionId, workspaceRoot);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function listCheckpointsRpc(
  host: DesktopHost,
  p: Output<'checkpoint.list'> extends never
    ? never
    : import('../../shared/contracts.js').Params<'checkpoint.list'>,
): Promise<Output<'checkpoint.list'>> {
  const ws = host.workspaces.get(p.workspaceId, true);
  const extId = resolveExternalIdIfMatch(host, ws.root, p);
  if (extId) {
    return { items: await host.external.listSessionCheckpoints(extId, ws.root) };
  }
  const openSlot = p.sessionId
    ? host.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId })
    : p.conversationId
      ? host.kernel.findSlot(p.workspaceId, p.conversationId)
      : undefined;
  if (openSlot) {
    return { items: await openSlot.handle.checkpoints() };
  }
  if (!p.conversationId) throw new Error('INVALID_REQUEST');
  const { executionRoot } = await resolveClosedConversationTarget(
    host,
    p.workspaceId,
    ws.root,
    p.conversationId,
  );
  if (!fs.existsSync(executionRoot)) return { items: [] };
  const redact = host.settings.captureRedactor(p.workspaceId);
  const records = await host.checkpoints.listCheckpoints({
    projectRoot: ws.root,
    executionRoot,
    sessionId: p.conversationId,
  });
  return {
    items: records.map((rec) => ({
      ordinal: rec.ordinal,
      createdAt: rec.createdAt,
      startTree: rec.startTree,
      endTree: rec.endTree,
      additions: rec.additions,
      deletions: rec.deletions,
      changedFilesCount: rec.changedFiles.length,
      ...(rec.label ? { label: sanitizeDisplayText(redact(rec.label), 120) } : {}),
    })),
  };
}

export async function diffCheckpointsRpc(
  host: DesktopHost,
  p: import('../../shared/contracts.js').Params<'checkpoint.diff'>,
): Promise<Output<'checkpoint.diff'>> {
  const ws = host.workspaces.get(p.workspaceId, true);
  const extId = resolveExternalIdIfMatch(host, ws.root, p);
  if (extId) {
    const diff = await host.external.diffSessionCheckpoints({
      sessionId: extId,
      expectedWorkspaceRoot: ws.root,
      ...(p.ordinal !== undefined ? { ordinal: p.ordinal } : {}),
      ...(p.fromOrdinal !== undefined ? { fromOrdinal: p.fromOrdinal } : {}),
      ...(p.toOrdinal !== undefined ? { toOrdinal: p.toOrdinal } : {}),
      ...(p.includeLiveWorktree !== undefined
        ? { includeLiveWorktree: p.includeLiveWorktree }
        : {}),
    });
    const clamped = clampDesktopDiffFiles(diff.files);
    return {
      available: diff.available,
      additions: diff.additions,
      deletions: diff.deletions,
      truncated: diff.truncated || clamped.truncated,
      files: clamped.files,
    };
  }
  const openSlot = p.sessionId
    ? host.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId })
    : p.conversationId
      ? host.kernel.findSlot(p.workspaceId, p.conversationId)
      : undefined;
  if (openSlot) {
    const diff = await openSlot.handle.checkpointDiff({
      ...(p.ordinal !== undefined ? { ordinal: p.ordinal } : {}),
      ...(p.fromOrdinal !== undefined ? { fromOrdinal: p.fromOrdinal } : {}),
      ...(p.toOrdinal !== undefined ? { toOrdinal: p.toOrdinal } : {}),
      ...(p.includeLiveWorktree !== undefined
        ? { includeLiveWorktree: p.includeLiveWorktree }
        : {}),
    });
    const clamped = clampDesktopDiffFiles(diff.files);
    return {
      available: diff.available,
      additions: diff.additions,
      deletions: diff.deletions,
      truncated: diff.truncated || clamped.truncated,
      files: clamped.files,
    };
  }
  if (!p.conversationId) throw new Error('INVALID_REQUEST');
  const { executionRoot } = await resolveClosedConversationTarget(
    host,
    p.workspaceId,
    ws.root,
    p.conversationId,
  );
  if (!fs.existsSync(executionRoot)) {
    return { available: false, additions: 0, deletions: 0, truncated: false, files: [] };
  }
  const redact = host.settings.captureRedactor(p.workspaceId);
  const diff = await host.checkpoints.diff({
    projectRoot: ws.root,
    executionRoot,
    sessionId: p.conversationId,
    ...(p.ordinal !== undefined ? { ordinal: p.ordinal } : {}),
    ...(p.fromOrdinal !== undefined ? { fromOrdinal: p.fromOrdinal } : {}),
    ...(p.toOrdinal !== undefined ? { toOrdinal: p.toOrdinal } : {}),
    ...(p.includeLiveWorktree !== undefined ? { includeLiveWorktree: p.includeLiveWorktree } : {}),
  });
  const mapped: ViewFileDiff[] = diff.files.map((f) => ({
    path: redact(f.path),
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    binary: f.binary,
    patch: redact(f.patch),
    truncated: f.truncated,
  }));
  const clamped = clampDesktopDiffFiles(mapped);
  return {
    available: diff.available,
    additions: diff.additions,
    deletions: diff.deletions,
    truncated: diff.truncated || clamped.truncated,
    files: clamped.files,
  };
}

export async function restoreCheckpointRpc(
  host: DesktopHost,
  p: import('../../shared/contracts.js').Params<'checkpoint.restore'>,
): Promise<Output<'checkpoint.restore'>> {
  const ws = host.workspaces.get(p.workspaceId, true);
  const extId = resolveExternalIdIfMatch(host, ws.root, p);
  if (extId) {
    const outcome = await host.external.restoreSessionCheckpoint({
      sessionId: extId,
      targetOrdinal: p.targetOrdinal,
      ...(p.force !== undefined ? { force: p.force } : {}),
      expectedWorkspaceRoot: ws.root,
    });
    if (outcome.status === 'conflict') {
      return {
        status: 'conflict',
        restoredFiles: [],
        deletedFiles: [],
        conflicts: [...outcome.conflicts],
      };
    }
    return {
      status: outcome.status,
      restoredFiles: [...outcome.restoredFiles],
      deletedFiles: [...outcome.deletedFiles],
      conflicts: [],
    };
  }
  const openSlot = p.sessionId
    ? host.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId })
    : p.conversationId
      ? host.kernel.findSlot(p.workspaceId, p.conversationId)
      : undefined;
  if (openSlot) {
    host.kernel.runs.settleIfDone(openSlot);
    if (
      openSlot.cleanupFailed ||
      openSlot.closing ||
      openSlot.handle.isBusy() ||
      (openSlot.run && openSlot.run.phase !== 'idle')
    ) {
      throw new Error('SESSION_BUSY');
    }
    const outcome = await openSlot.handle.restoreCheckpoint(p.targetOrdinal, p.force);
    if (outcome.status === 'conflict') {
      return {
        status: 'conflict',
        restoredFiles: [],
        deletedFiles: [],
        conflicts: [...outcome.conflicts],
      };
    }
    return {
      status: outcome.status,
      restoredFiles: [...outcome.restoredFiles],
      deletedFiles: [...outcome.deletedFiles],
      conflicts: [],
    };
  }
  if (!p.conversationId) throw new Error('INVALID_REQUEST');
  const { executionRoot } = await resolveClosedConversationTarget(
    host,
    p.workspaceId,
    ws.root,
    p.conversationId,
  );
  if (!fs.existsSync(executionRoot)) {
    throw new WorktreeError(
      'WORKTREE_NOT_FOUND',
      `Execution root does not exist: '${executionRoot}'`,
    );
  }
  if (!isSamePath(executionRoot, ws.root) && !host.worktrees.verifyLink(ws.root, executionRoot)) {
    throw new WorktreeError(
      'WORKTREE_LINK_INVALID',
      `Execution root link invalid: '${executionRoot}'`,
    );
  }
  host.executionCoordinator.assertNotFenced(executionRoot);
  const outcome = await host.checkpoints.restore({
    projectRoot: ws.root,
    executionRoot,
    sessionId: p.conversationId,
    targetOrdinal: p.targetOrdinal,
    ...(p.force !== undefined ? { force: p.force } : {}),
  });
  if (outcome.status === 'conflict') {
    return {
      status: 'conflict',
      restoredFiles: [],
      deletedFiles: [],
      conflicts: [...outcome.conflicts],
    };
  }
  return {
    status: outcome.status,
    restoredFiles: [...outcome.restoredFiles],
    deletedFiles: [...outcome.deletedFiles],
    conflicts: [],
  };
}
