import { KapibalaError, PathSandbox, isSamePath } from '@kiturone/kapibala';
import { redactText } from '@kiturone/kapibala-host/host';
import { BotRuntime } from '@kiturone/kapibala-host/internal';
import type { Method } from '../../shared/contracts.js';
import { splitRows } from '../../shared/split-rows.js';
import { desktopBots } from '../bots.js';
import type { DesktopHost } from '../desktop-host.js';
import { desktopTeams } from '../teams.js';
import {
  branchConversationWithSummary,
  regenerate,
  startWithOptionalRestore,
} from './command-session-ops.js';
import { UNHANDLED } from './dispatch-workspace-resources.js';
import {
  mutateSession,
  pinConversation,
  projectHistory,
  readArchivedConversation,
  readCachedBlobDataUrl,
  renameConversation,
} from './history-files-ops.js';
import { toImageAttachmentDto } from './host-utils.js';
import { resolveVerifiedExecutionRoot } from './worktree-checkpoint-ops.js';

/**
 * 分发会话生命周期、运行控制、媒体分片上传、分屏、内嵌浏览器、Bots、看板、GTD 与协作审查类 RPC。
 */
export async function dispatchSessionMediaRpc(
  host: DesktopHost,
  method: Method,
  params: unknown,
): Promise<unknown> {
  switch (method) {
    case 'session.runtimeSubscribe': {
      const p = host.validatedParams(method, params);
      const snapshot = host.kernel.subscribeRuntime(p.subscriptionId);
      // 刷新仅补发给本地视图，不能让已连接的远端再次收到审批请求。
      host.kernel.interactions.replayPending(host.notify);
      return snapshot;
    }
    case 'session.runtimeUnsubscribe':
      host.kernel.unsubscribeRuntime(host.validatedParams(method, params).subscriptionId);
      return {};
    case 'session.inspect': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      if (slot.view?.id !== p.subscriptionId) throw new Error('PRESENTATION_STALE');
      return host.kernel.inspect(slot);
    }
    case 'session.list': {
      const p = host.validatedParams(method, params);
      const manager = host.workspaces.manager(p.workspaceId);
      const keyword = p.query?.toLowerCase();
      // 每次列表读取只捕获一次凭证集合，避免搜索每条标题都重新读取配置。
      const redact = host.settings.captureRedactor(p.workspaceId);
      const list = await manager.list(p.page, {
        pageSize: 50,
        // 先脱敏再匹配，避免通过搜索结果推断历史标题中的密钥。
        filter: keyword ? (item) => redact(item.title).toLowerCase().includes(keyword) : undefined,
      });
      return projectHistory(host, list, redact);
    }
    case 'session.archived': {
      const p = host.validatedParams(method, params);
      const manager = host.workspaces.manager(p.workspaceId);
      const redact = host.settings.captureRedactor(p.workspaceId);
      // 过滤先于分页在 SessionManager 内完成，页码与总数只统计归档项。
      const list = await manager.list(p.page, {
        pageSize: 50,
        includeArchived: true,
        filter: (item) => item.archived === true,
      });
      return projectHistory(host, list, redact);
    }
    case 'session.readArchived': {
      const p = host.validatedParams(method, params);
      return await readArchivedConversation(host, p.workspaceId, p.conversationId);
    }
    case 'session.create': {
      const p = host.validatedParams(method, params);
      return host.kernel.open(p.workspaceId, undefined, p.profileId, p.worktree);
    }
    case 'session.open': {
      const p = host.validatedParams(method, params);
      return host.kernel.open(p.workspaceId, p.conversationId);
    }
    case 'session.close':
      await host.kernel.close(host.kernel.slot(host.validatedParams(method, params)));
      return {};
    case 'session.archive':
    case 'session.restore':
    case 'session.delete': {
      const p = host.validatedParams(method, params);
      await mutateSession(host, p.workspaceId, p.conversationId, method);
      return {};
    }
    case 'session.rename': {
      const p = host.validatedParams(method, params);
      await renameConversation(host, p.workspaceId, p.conversationId, p.title);
      return {};
    }
    case 'session.pin': {
      const p = host.validatedParams(method, params);
      await pinConversation(host, p.workspaceId, p.conversationId, p.pinned);
      return {};
    }
    case 'session.evidence': {
      // 只读聚合：直接复用 managed 会话的同一口径，不在这里另写统计。
      const slot = host.kernel.slot(host.validatedParams(method, params));
      return slot.handle.evidence();
    }
    case 'session.contextInspect': {
      const p = host.validatedParams(method, params);
      if (p.externalSessionId) {
        const ws = host.workspaces.get(p.workspaceId, true);
        const snap = host.external.getSnapshot(p.externalSessionId);
        if (!isSamePath(snap.session.workspaceRoot, ws.root)) {
          const ownedWt = snap.session.worktree;
          if (!ownedWt || !isSamePath(ownedWt.projectRoot, ws.root)) {
            throw new Error('FORBIDDEN');
          }
        }
        return host.external.inspectContext(p.externalSessionId);
      }
      if (!p.sessionId) throw new Error('SESSION_NOT_FOUND');
      const slot = host.kernel.slot({ workspaceId: p.workspaceId, sessionId: p.sessionId });
      return await slot.handle.inspectContext();
    }
    case 'session.branchWithSummary': {
      const p = host.validatedParams(method, params);
      return await branchConversationWithSummary(
        host,
        p.workspaceId,
        p.conversationId,
        p.branchName,
        p.baseRecordId,
      );
    }
    case 'session.answerQuestion': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      host.kernel.interactions.resolveQuestion(slot, p.requestId, p.resolution);
      return { resolved: true as const };
    }
    case 'session.configure': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      host.workspaces.get(p.workspaceId, true);
      if (slot.cleanupFailed) throw new Error('SESSION_CLEANUP_FAILED');
      if (slot.closing) throw new Error('SESSION_BUSY');
      if (p.mode === 'FullAccess' && p.confirmFullAccess !== true) throw new Error('FORBIDDEN');
      await slot.handle.configure({
        profileId: p.profileId,
        role: p.role,
        mode: p.mode,
      });
      return slot.handle.configuration();
    }
    case 'run.start':
      return await startWithOptionalRestore(host, host.validatedParams(method, params));
    case 'media.stageBlob': {
      const p = host.validatedParams(method, params);
      const staged = await host.blobStore.stageBase64(p.base64, {
        name: p.name,
        sourcePath: p.sourcePath,
      });
      return toImageAttachmentDto(staged);
    }
    case 'media.stageBlobChunk': {
      const p = host.validatedParams(method, params);
      const now = Date.now();
      // 清理超过 2 分钟的未完成分片暂存，防止内存泄漏。
      for (const [id, entry] of host.pendingBlobUploads) {
        if (now - entry.updatedAt > 120_000) host.pendingBlobUploads.delete(id);
      }
      let upload = host.pendingBlobUploads.get(p.uploadId);
      if (!upload) {
        if (host.pendingBlobUploads.size >= 8) throw new Error('RESOURCE_LIMIT');
        upload = {
          chunks: Array.from({ length: p.total }, () => undefined),
          received: new Set<number>(),
          totalChars: 0,
          total: p.total,
          name: p.name,
          sourcePath: p.sourcePath,
          updatedAt: now,
        };
        host.pendingBlobUploads.set(p.uploadId, upload);
      }
      if (p.index >= upload.total || p.total !== upload.total) {
        host.pendingBlobUploads.delete(p.uploadId);
        throw new Error('INVALID_REQUEST');
      }
      const prevLen = upload.chunks[p.index]?.length ?? 0;
      const nextTotalChars = upload.totalChars - prevLen + p.chunk.length;
      if (nextTotalChars > 14_000_000) {
        host.pendingBlobUploads.delete(p.uploadId);
        throw new Error('RESOURCE_LIMIT');
      }
      upload.chunks[p.index] = p.chunk;
      upload.received.add(p.index);
      upload.totalChars = nextTotalChars;
      upload.updatedAt = now;
      if (upload.received.size < upload.total) {
        return { done: false };
      }
      host.pendingBlobUploads.delete(p.uploadId);
      const staged = await host.blobStore.stageBase64(upload.chunks.join(''), {
        name: upload.name,
        sourcePath: upload.sourcePath,
      });
      return {
        done: true,
        attachment: toImageAttachmentDto(staged),
      };
    }
    case 'media.stageWorkspaceFile': {
      const p = host.validatedParams(method, params);
      const root = resolveVerifiedExecutionRoot(host, p.workspaceId, p.worktreeId);
      const sandbox = new PathSandbox({ workspaceRoot: root });
      const safePath = sandbox.resolveSafePath(p.relativePath, { mode: 'read' });
      const staged = await host.blobStore.stageFile(safePath, {
        sourcePath: p.relativePath,
      });
      return toImageAttachmentDto(staged);
    }
    case 'media.readBlobDataUrl': {
      const p = host.validatedParams(method, params);
      const dataUrl = await readCachedBlobDataUrl(host, p.blobSha256, p.mediaType);
      if (!dataUrl) return { dataUrl: null };
      const CHUNK_SIZE = 500_000;
      if (dataUrl.length <= CHUNK_SIZE) {
        return { dataUrl };
      }
      const totalChunks = Math.ceil(dataUrl.length / CHUNK_SIZE);
      const idx = p.chunkIndex ?? 0;
      if (idx >= totalChunks) return { dataUrl: null };
      return {
        dataUrl: null,
        totalChunks,
        chunk: dataUrl.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE),
      };
    }
    case 'run.regenerate':
      return await regenerate(host, host.validatedParams(method, params));
    case 'run.cancel': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      return host.kernel.runs.cancel(slot, p.runId);
    }
    case 'split.release': {
      if (host.splitView?.id === host.validatedParams(method, params).subscriptionId) {
        host.splitView?.release();
        host.splitView = undefined;
      }
      return {};
    }
    case 'split.read': {
      const { workspaceId, conversationId, subscriptionId } = host.validatedParams(method, params);
      host.splitView?.release();
      host.splitView = undefined;
      const slot = host.kernel.findSlot(workspaceId, conversationId);
      if (!slot || slot.closing) return { rows: null };
      // 独立只读监听，不能调用会替换主栏视图的 presentation.subscribe。
      let timer: ReturnType<typeof setTimeout> | undefined;
      const off = slot.handle.subscribeEvents(() => {
        if (!timer)
          timer = setTimeout(() => {
            timer = undefined;
            void host.notify({ type: 'split.changed', subscriptionId }).catch(() => {});
          }, 100);
      });
      host.splitView = {
        id: subscriptionId,
        release: () => {
          clearTimeout(timer);
          off();
        },
      };
      return { rows: splitRows(slot.handle.snapshot().messages) };
    }
    case 'browser.bind':
      return host.browser.bind(
        host.validatedParams(method, params),
        (ws, id) => host.kernel.findSlot(ws, id),
        host.observability.logger,
      );
    case 'browser.execute':
      throw new Error('FORBIDDEN');
    case 'run.steer':
      return host.v0118.handleRunSteer(host.validatedParams(method, params));
    case 'bots.workbench': {
      const p = host.validatedParams(method, params);
      const { root } = host.workspaces.get(p.workspaceId, true);
      host.bots ??= new BotRuntime({
        homeDirectory: host.workspaces.home,
        leaseCoordinator: host.kernel.leases,
        logger: host.observability.logger,
      });
      const view = await desktopBots(host.bots, root, p.action);
      host.workspaces.get(p.workspaceId, true);
      if (p.action.type !== 'read')
        await host.notify({ type: 'project.changed', workspaceId: p.workspaceId }, 'control');
      return view;
    }
    case 'teams.workbench': {
      const p = host.validatedParams(method, params);
      const { root } = host.workspaces.get(p.workspaceId, true);
      const view = await desktopTeams(host.ensureTeams(), root, p.action);
      host.workspaces.get(p.workspaceId, true);
      if (p.action.type !== 'read')
        await host.notify({ type: 'project.changed', workspaceId: p.workspaceId }, 'control');
      return view;
    }
    case 'project.tools':
      return host.v0119.handle(host.validatedParams(method, params));
    case 'gtd.getState':
      return host.v0118.handleGtdGetState();
    case 'gtd.patch':
      return host.v0118.handleGtdPatch(host.validatedParams(method, params));
    case 'settings.getAutoReview':
      return host.v0118.handleGetAutoReview();
    case 'settings.setAutoReview':
      return host.v0118.handleSetAutoReview(host.validatedParams(method, params));
    case 'run.status': {
      const slot = host.kernel.slot(host.validatedParams(method, params));
      host.kernel.runs.settleIfDone(slot);
      return slot.run ?? null;
    }
    case 'approval.reply': {
      const p = host.validatedParams(method, params);
      const slot = host.kernel.slot(p);
      host.kernel.interactions.settleApproval(slot, p);
      return {};
    }
    case 'reference.candidates':
      return await host.collaboration.handleReferenceCandidates(
        host.validatedParams(method, params),
      );
    case 'reference.search':
      return await host.collaboration.handleReferenceSearch(host.validatedParams(method, params));
    case 'reference.read':
      return await host.collaboration.handleReferenceRead(host.validatedParams(method, params));
    case 'reference.readFile':
      return await host.collaboration.handleReferenceReadFile(host.validatedParams(method, params));
    case 'reference.resolveFiles':
      return host.collaboration.handleReferenceResolveFiles(host.validatedParams(method, params));
    case 'collaboration.start':
      return await host.collaboration.handleCollaborationStart(
        host.validatedParams(method, params),
      );
    case 'collaboration.get':
      return host.collaboration.handleCollaborationGet(host.validatedParams(method, params));
    case 'collaboration.report':
      return host.collaboration.handleCollaborationReport(host.validatedParams(method, params));
    case 'collaboration.resume':
      return await host.collaboration.handleCollaborationResume(
        host.validatedParams(method, params),
      );
    case 'collaboration.cancel':
      return await host.collaboration.handleCollaborationCancel(
        host.validatedParams(method, params),
      );
    default:
      return UNHANDLED;
  }
}
