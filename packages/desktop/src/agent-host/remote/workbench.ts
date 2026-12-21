import {
  CheckpointDiffParams,
  CheckpointListParams,
  ExternalQuotaParams,
  MediaStageBlobParams,
  MediaStageWorkspaceFileParams,
  ReferenceCandidatesParams,
  ReferenceSearchParams,
  SessionArchiveParams,
  SessionSetPermissionModeParams,
  WorkspaceListFilesParams,
  WorkspaceReadFileParams,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import { clampText, remoteText } from './display-text.js';
import type { RemoteCallContext } from './host-endpoint.js';
import type { RemoteLifecycleContext } from './lifecycle.js';
import { ensureRemoteSlot } from './subscription.js';

/**
 * 将远程工作台、媒体暂存、引用检索、权限模式与检查点只读方法登记到远程白名单。
 *
 * 前置约束：
 * - 所有按工作区读取的方法都校验 `requireWorkspace`；
 * - 所有写操作（媒体暂存、归档、权限模式切换）均校验 `allowsSend`；
 * - 权限模式仅允许在 `Approval` / `Plan` 之间切换，禁止远端直接提权至 `FullAccess`。
 */
export function registerRemoteWorkbenchMethods(
  reg: <T, R>(
    name: string,
    schema: z.ZodType<T>,
    fn: (ctx: RemoteCallContext, p: T, key: string) => R,
  ) => void,
  ctx: RemoteLifecycleContext,
): void {
  reg('workspace.listFiles', WorkspaceListFilesParams, (_c, p, key) => {
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.listFiles) throw new Error('UNSUPPORTED_METHOD');
    const res = ctx.host.listFiles(p.workspaceId, p.query, p.worktreeId);
    return { files: res.files.slice(0, 200) };
  });

  reg('workspace.readFile', WorkspaceReadFileParams, (_c, p, key) => {
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.readFile) throw new Error('UNSUPPORTED_METHOD');
    const res = ctx.host.readFile(p.workspaceId, p.path, p.worktreeId);
    return {
      path: res.path,
      content: clampText(remoteText(res.content), 512 * 1024),
      ...(res.truncated ? { truncated: true } : {}),
    };
  });

  reg('media.stageBlob', MediaStageBlobParams, async (_c, p, key) => {
    if (!ctx.host.grants.allowsSend(key)) throw new Error('FORBIDDEN');
    if (!ctx.host.stageBlob) throw new Error('UNSUPPORTED_METHOD');
    return await ctx.host.stageBlob(p.base64, p.name);
  });

  reg('media.stageWorkspaceFile', MediaStageWorkspaceFileParams, async (_c, p, key) => {
    if (!ctx.host.grants.allowsSend(key)) throw new Error('FORBIDDEN');
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.stageWorkspaceFile) throw new Error('UNSUPPORTED_METHOD');
    return await ctx.host.stageWorkspaceFile(p.workspaceId, p.relativePath);
  });

  reg('reference.candidates', ReferenceCandidatesParams, async (_c, p, key) => {
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.referenceCandidates) throw new Error('UNSUPPORTED_METHOD');
    return await ctx.host.referenceCandidates(p.workspaceId, p.limit);
  });

  reg('reference.search', ReferenceSearchParams, async (_c, p, key) => {
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.referenceSearch) throw new Error('UNSUPPORTED_METHOD');
    return await ctx.host.referenceSearch(p.workspaceId, p.query, p.limit);
  });

  reg('session.archive', SessionArchiveParams, async (_c, p, key) => {
    if (!ctx.host.grants.allowsSend(key)) throw new Error('FORBIDDEN');
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.archiveSession) throw new Error('UNSUPPORTED_METHOD');
    await ctx.host.archiveSession(p.workspaceId, p.conversationId);
    // 写盘成功后才释放订阅：归档失败时会话仍然存活，提前失效会让客户端在重连前收不到任何事件。
    ctx.invalidateConversation(p.workspaceId, p.conversationId);
    ctx.bumpSummary(p.workspaceId);
    return {};
  });

  reg('session.setPermissionMode', SessionSetPermissionModeParams, async (c, p, key) => {
    if (!ctx.host.grants.allowsSend(key)) throw new Error('FORBIDDEN');
    const sub = ctx.requireSubscription(p.subscriptionId, c);
    const slot = await ensureRemoteSlot(ctx.host.kernel, sub);
    await slot.handle.configure({ mode: p.mode });
    return { mode: p.mode };
  });

  reg('checkpoint.list', CheckpointListParams, async (_c, p, key) => {
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.listCheckpoints) throw new Error('UNSUPPORTED_METHOD');
    return await ctx.host.listCheckpoints(p);
  });

  reg('checkpoint.diff', CheckpointDiffParams, async (_c, p, key) => {
    ctx.requireWorkspace(key, p.workspaceId);
    if (!ctx.host.diffCheckpoints) throw new Error('UNSUPPORTED_METHOD');
    const redact = ctx.host.settings.captureRedactor(p.workspaceId);
    const diff = await ctx.host.diffCheckpoints(p);
    // 宿主契约的 Diff 只含逐文件 `files[].patch`；这里对路径与补丁再做一层远程展示脱敏，
    // 与 `workspace.readFile` 的双重脱敏策略保持一致，不额外裁剪（截断已由宿主 `clampDesktopDiffFiles` 完成）。
    return {
      available: diff.available,
      additions: diff.additions,
      deletions: diff.deletions,
      truncated: diff.truncated,
      files: diff.files.map((file) => ({
        ...file,
        path: remoteText(redact(file.path)),
        ...(file.originalPath ? { originalPath: remoteText(redact(file.originalPath)) } : {}),
        patch: remoteText(redact(file.patch)),
      })),
    };
  });

  reg('external.quota', ExternalQuotaParams, async (_c, p, key) => {
    if (ctx.host.grants.listWorkspaces(key, ctx.host.workspaces).workspaces.length === 0) {
      throw new Error('FORBIDDEN');
    }
    if (!ctx.host.external) throw new Error('UNSUPPORTED_METHOD');
    return await ctx.host.external.queryQuota(p.harnessId);
  });
}
