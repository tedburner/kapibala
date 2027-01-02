import os from 'node:os';
import {
  CrossProjectSessionCatalog,
  type ImageMediaType,
  type QuestionResolution,
  SessionManager,
  SessionReferenceReader,
} from '@kiturone/kapibala';
import { v0117HostApi } from '@kiturone/kapibala-host/internal';
import type { JsonValue, WireRequest } from '@kiturone/kapibala-host/protocol';
import { LocalHostError } from '../errors.js';
import { projectLiveEventsForClient } from '../events.js';
import { projectCaps, projectSummary } from '../project-summary.js';
import { redactText, sanitizeDisplayText } from '../redaction.js';
import { loadCredentialSecrets } from '../resources.js';
import {
  handleReferenceCandidates,
  handleReferenceRead,
  handleReferenceSearch,
  handleV0116Method,
} from './collaboration.js';
import {
  DEFAULT_READ_BLOB_CHUNK_CHARS,
  type LocalHostConnectionContext,
  MAX_GLOBAL_STAGED_UPLOAD_CHARS,
  MAX_MEDIA_UPLOAD_BASE64_CHARS,
  MAX_PENDING_MEDIA_UPLOADS_PER_CLIENT,
  MEDIA_UPLOAD_TTL_MS,
  ROUTE_UNHANDLED,
  SINGLE_FRAME_DATA_URL_MAX_CHARS,
  hasV016Capability,
  requireAbsolute,
} from './helpers.js';

/** 处理会话、运行控制、媒体分片、看板摘要、GTD 与跨项目引用/协作类 RPC。 */
export async function handleSessionMediaRoute(
  request: WireRequest,
  ctx: LocalHostConnectionContext,
): Promise<JsonValue | typeof ROUTE_UNHANDLED> {
  switch (request.method) {
    case 'ping':
      return { alive: true, serverInstanceId: ctx.server.registry.serverInstanceId };
    case 'session/create': {
      requireAbsolute(request.params.workspaceRoot);
      if (request.params.worktree !== undefined) {
        ctx.requireCapability('worktree');
      }
      if (request.params.worktree?.enabled) {
        const { root } = ctx.server.resolveTrustedWorkspace(request.params.workspaceRoot);
        const created = await ctx.server.worktrees.create({
          projectRoot: root,
          ...(request.params.worktree.branch ? { branch: request.params.worktree.branch } : {}),
          ...(request.params.worktree.baseRef ? { baseRef: request.params.worktree.baseRef } : {}),
        });
        try {
          const opened = await ctx.server.registry.open(root, undefined, {
            worktree: created.binding,
          });
          if (!ctx.negotiatedCapabilities.has('worktree') && opened.worktree !== undefined) {
            const { worktree: _omitted, ...legacy } = opened;
            return legacy as unknown as JsonValue;
          }
          return opened as unknown as JsonValue;
        } catch (openErr) {
          await ctx.server.worktrees.remove({ id: created.record.id, force: true }).catch(() => {});
          throw openErr;
        }
      }
      const opened = await ctx.server.registry.open(request.params.workspaceRoot);
      if (!ctx.negotiatedCapabilities.has('worktree') && opened.worktree !== undefined) {
        const { worktree: _omitted, ...legacy } = opened;
        return legacy as unknown as JsonValue;
      }
      return opened as unknown as JsonValue;
    }
    case 'session/open': {
      requireAbsolute(request.params.workspaceRoot);
      const opened = await ctx.server.registry.open(
        request.params.workspaceRoot,
        request.params.conversationId,
      );
      if (!ctx.negotiatedCapabilities.has('worktree') && opened.worktree !== undefined) {
        const { worktree: _omitted, ...legacy } = opened;
        return legacy as unknown as JsonValue;
      }
      return opened as unknown as JsonValue;
    }
    case 'session/list': {
      requireAbsolute(request.params.workspaceRoot);
      const cursor = request.params.cursor;
      const page =
        cursor === undefined ? 1 : /^[1-9][0-9]*$/.test(cursor) ? Number(cursor) : Number.NaN;
      const limit = request.params.limit ?? 20;
      if (!Number.isSafeInteger(page) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
        throw new Error('INVALID_PARAMS');
      const manager = new SessionManager({
        workspaceRoot: request.params.workspaceRoot,
        homeDirectory: ctx.server.options.homeDir,
      });
      const result = await manager.list(page, { pageSize: limit });
      // 标题源自首条用户消息，与历史/审批共用同一套凭据替换与单行化规则。
      const secrets = loadCredentialSecrets(
        request.params.workspaceRoot,
        ctx.server.options.homeDir,
      );
      const includeDelegation = hasV016Capability(ctx.negotiatedCapabilities);
      return {
        items: result.items.map((item) => {
          const parentTitle = item.delegation?.parentTitle
            ? sanitizeDisplayText(redactText(item.delegation.parentTitle, secrets), 200)
            : undefined;
          return {
            conversationId: item.conversationId,
            title: sanitizeDisplayText(redactText(item.title, secrets), 200) ?? '',
            ...(includeDelegation && item.delegation
              ? {
                  delegation: {
                    parentSessionId: item.delegation.parentSessionId,
                    ...(parentTitle ? { parentTitle } : {}),
                    taskName:
                      sanitizeDisplayText(redactText(item.delegation.taskName, secrets), 200) ?? '',
                  },
                }
              : {}),
          };
        }),
        cursor: page < result.pages ? String(page + 1) : null,
      };
    }
    case 'session/attach': {
      if (
        request.params.serverInstanceId &&
        request.params.serverInstanceId !== ctx.server.registry.serverInstanceId
      )
        throw new Error('RESYNC_REQUIRED');
      const entry = ctx.server.registry.get(request.params.sessionId);
      if (entry.active && !entry.live?.complete) throw new Error('RESYNC_REQUIRED');
      const includeRetry = ctx.negotiatedCapabilities.has('retry');
      const includeQuestion = ctx.negotiatedCapabilities.has('question');
      // 先捕获唯一可能失败的快照，再授予控制权；任何失败都不能让会话被本次连接占住。
      const page = ctx.pager.capture(entry.sessionId, {
        history: entry.resources.history(),
        live: entry.active
          ? projectLiveEventsForClient(
              entry.live?.rawEvents ?? [],
              {
                includeRetry,
                includeQuestion,
              },
              entry.live?.baseSeqByMask,
            )
          : [],
      });
      const newlyGranted = request.params.mode === 'control' && !entry.controller;
      try {
        const snapshot = ctx.server.registry.attach(
          request.params.sessionId,
          ctx.clientId,
          request.params.mode,
          ctx.server.pendingApprovals(entry.sessionId),
          { includeRetry, includeQuestion, capabilities: ctx.negotiatedCapabilities },
        );
        ctx.subscriptions.get(entry.sessionId)?.();
        ctx.subscriptions.set(
          entry.sessionId,
          entry.feed.subscribe((event) => ctx.getPeer().notify(event), {
            includeRetry,
            includeQuestion,
          }),
        );
        return { ...snapshot, ...page };
      } catch (error) {
        ctx.pager.forget(entry.sessionId);
        if (newlyGranted && entry.controller?.clientId === ctx.clientId)
          entry.controller = undefined;
        throw error;
      }
    }
    case 'session/snapshot': {
      if (!ctx.subscriptions.has(request.params.sessionId)) throw new Error('CONTROL_REQUIRED');
      if (request.params.cursor)
        return { ...ctx.pager.read(request.params.sessionId, request.params.cursor) };
      const entry = ctx.server.registry.get(request.params.sessionId);
      if (entry.active && !entry.live?.complete) throw new Error('RESYNC_REQUIRED');
      const includeRetry = ctx.negotiatedCapabilities.has('retry');
      const includeQuestion = ctx.negotiatedCapabilities.has('question');
      const page = ctx.pager.capture(entry.sessionId, {
        history: entry.resources.history(),
        live: entry.active
          ? projectLiveEventsForClient(
              entry.live?.rawEvents ?? [],
              {
                includeRetry,
                includeQuestion,
              },
              entry.live?.baseSeqByMask,
            )
          : [],
      });
      return {
        ...ctx.server.registry.snapshot(
          entry,
          ctx.clientId,
          ctx.server.pendingApprovals(entry.sessionId),
          {
            includeRetry,
            includeQuestion,
          },
        ),
        ...page,
      };
    }
    case 'session/detach': {
      ctx.subscriptions.get(request.params.sessionId)?.();
      ctx.subscriptions.delete(request.params.sessionId);
      ctx.pager.forget(request.params.sessionId);
      ctx.server.clearPendingQuestionsForSession(request.params.sessionId, ctx.clientId);
      // detach 控制者不能保留无人观察的写任务。
      await ctx.server.registry.disconnect(ctx.clientId, request.params.sessionId);
      return { detached: true };
    }
    case 'session/close': {
      // 先通过控制权与 idle 校验并完成关闭，再清理待答问题与订阅，避免关闭失败（如 SESSION_BUSY）误取消原轮次待答问题。
      await ctx.server.registry.close(request.params, ctx.clientId);
      ctx.server.clearPendingQuestionsForSession(request.params.sessionId);
      ctx.subscriptions.get(request.params.sessionId)?.();
      ctx.subscriptions.delete(request.params.sessionId);
      ctx.pager.forget(request.params.sessionId);
      ctx.server.approvals.get(request.params.sessionId)?.dispose();
      ctx.server.approvals.delete(request.params.sessionId);
      return { closed: true };
    }
    case 'run/start':
      if (request.params.references && request.params.references.length > 0) {
        ctx.requireCapability('references');
      }
      if (request.params.attachments && request.params.attachments.length > 0) {
        ctx.requireCapability('multimodal');
      }
      return ctx.server.registry.start(
        request.params,
        ctx.clientId,
        request.params.clientOperationId,
        request.params.input,
        request.params.references,
        request.params.attachments,
      );
    case 'media/stageBlob': {
      ctx.requireCapability('multimodal');
      const { base64, name, sourcePath, uploadId, chunkIndex, totalChunks } = request.params;
      const hasAnyChunkField =
        uploadId !== undefined || chunkIndex !== undefined || totalChunks !== undefined;
      let fullBase64 = base64;
      let finalName = name;
      let finalSourcePath = sourcePath;

      if (hasAnyChunkField) {
        if (
          uploadId === undefined ||
          chunkIndex === undefined ||
          totalChunks === undefined ||
          chunkIndex < 0 ||
          chunkIndex >= totalChunks ||
          totalChunks < 1 ||
          totalChunks > 64
        ) {
          throw new LocalHostError('INVALID_PARAMS');
        }
        ctx.server.pruneAllExpiredUploads();
        let pending = ctx.stagedUploads.get(uploadId);
        if (!pending) {
          if (ctx.stagedUploads.size >= MAX_PENDING_MEDIA_UPLOADS_PER_CLIENT) {
            throw new LocalHostError('RESOURCE_LIMIT');
          }
          pending = {
            chunks: new Array<string | undefined>(totalChunks),
            totalChunks,
            receivedCount: 0,
            totalChars: 0,
            name,
            sourcePath,
            createdAt: Date.now(),
          };
          ctx.stagedUploads.set(uploadId, pending);
        } else {
          if (pending.totalChunks !== totalChunks || pending.chunks[chunkIndex] !== undefined) {
            throw new LocalHostError('INVALID_PARAMS');
          }
          if (name !== undefined && pending.name === undefined) pending.name = name;
          if (sourcePath !== undefined && pending.sourcePath === undefined) {
            pending.sourcePath = sourcePath;
          }
        }
        if (
          pending.totalChars + base64.length > MAX_MEDIA_UPLOAD_BASE64_CHARS ||
          ctx.server.totalStagedUploadChars + base64.length > MAX_GLOBAL_STAGED_UPLOAD_CHARS
        ) {
          ctx.server.totalStagedUploadChars = Math.max(
            0,
            ctx.server.totalStagedUploadChars - pending.totalChars,
          );
          ctx.stagedUploads.delete(uploadId);
          ctx.server.stopUploadSweepTimerIfEmpty();
          throw new LocalHostError('RESOURCE_LIMIT');
        }
        pending.chunks[chunkIndex] = base64;
        pending.receivedCount += 1;
        pending.totalChars += base64.length;
        ctx.server.totalStagedUploadChars += base64.length;
        if (pending.receivedCount < pending.totalChunks) {
          ctx.server.ensureUploadSweepTimer();
          return {
            staged: false,
            uploadId,
            receivedChunks: pending.receivedCount,
            totalChunks: pending.totalChunks,
          } as unknown as JsonValue;
        }
        ctx.server.totalStagedUploadChars = Math.max(
          0,
          ctx.server.totalStagedUploadChars - pending.totalChars,
        );
        ctx.stagedUploads.delete(uploadId);
        ctx.server.stopUploadSweepTimerIfEmpty();
        fullBase64 = pending.chunks.join('');
        finalName = pending.name;
        finalSourcePath = pending.sourcePath;
      } else if (fullBase64.length > MAX_MEDIA_UPLOAD_BASE64_CHARS) {
        throw new LocalHostError('RESOURCE_LIMIT');
      }

      const staged = await ctx.server.blobStore.stageBase64(fullBase64, {
        name: finalName,
        sourcePath: finalSourcePath,
      });
      return {
        blobSha256: staged.blobSha256!,
        mediaType: staged.mediaType,
        byteLength: staged.byteLength,
        ...(staged.width !== undefined ? { width: staged.width } : {}),
        ...(staged.height !== undefined ? { height: staged.height } : {}),
        ...(staged.name !== undefined ? { name: staged.name } : {}),
        ...(staged.sourcePath !== undefined ? { sourcePath: staged.sourcePath } : {}),
      } as unknown as JsonValue;
    }
    case 'media/readBlob': {
      ctx.requireCapability('multimodal');
      const dataUrl = await ctx.server.readCachedBlobDataUrl(
        request.params.blobSha256,
        request.params.mediaType,
      );
      if (!dataUrl) {
        return { dataUrl: null } as unknown as JsonValue;
      }
      const { offset, limit } = request.params;
      if (offset !== undefined) {
        if (offset > dataUrl.length) {
          throw new LocalHostError('INVALID_PARAMS');
        }
        const chunkLimit = limit ?? DEFAULT_READ_BLOB_CHUNK_CHARS;
        const slice = dataUrl.slice(offset, offset + chunkLimit);
        const end = offset + slice.length;
        return {
          dataUrl: slice,
          totalLength: dataUrl.length,
          nextOffset: end < dataUrl.length ? end : null,
        } as unknown as JsonValue;
      }
      if (dataUrl.length <= SINGLE_FRAME_DATA_URL_MAX_CHARS) {
        return { dataUrl } as unknown as JsonValue;
      }
      const chunkLimit = limit ?? DEFAULT_READ_BLOB_CHUNK_CHARS;
      const slice = dataUrl.slice(0, chunkLimit);
      return {
        dataUrl: slice,
        totalLength: dataUrl.length,
        nextOffset: slice.length < dataUrl.length ? slice.length : null,
      } as unknown as JsonValue;
    }
    case 'session/setPermissionMode': {
      ctx.requireCapability('plan_mode');
      const p = request.params;
      if (p.permissionMode === 'plan') ctx.requireCapability('question');
      const entry = ctx.server.registry.control(p.sessionId, ctx.clientId, p);
      if (!entry.resources.setPlanMode) throw new Error('PROTOCOL_MISMATCH');
      if (entry.active) throw new Error('SESSION_BUSY');
      await entry.resources.setPlanMode(p.permissionMode);
      return { permissionMode: p.permissionMode };
    }
    case 'boards/list':
    case 'lsp/diagnosticsGet':
    case 'memory/indexStats':
    case 'memory/indexRebuild': {
      ctx.requireCapability(projectCaps[request.method]);
      const p = request.params;
      const entry = ctx.server.registry.control(p.sessionId, ctx.clientId, p);
      ctx.server.resolveTrustedWorkspace(entry.projectRoot);
      const home = ctx.server.options.homeDir ?? os.homedir();
      return projectSummary(request.method, entry, home, ctx.server.observability);
    }
    case 'run/steer': {
      ctx.requireCapability('queue_steer');
      const p = request.params;
      const entry = ctx.server.registry.control(p.sessionId, ctx.clientId, p);
      return {
        accepted:
          entry.active?.id === p.runId &&
          !!(await entry.resources.submitSteer?.(p.messageId, p.input)),
      };
    }
    case 'gtd/stateGet':
    case 'gtd/statePatch': {
      ctx.requireCapability('gtd_inbox');
      const ledger = new v0117HostApi.GtdLedgerService({
        homeDir: ctx.server.options.homeDir,
        logger: ctx.server.observability.logger,
      });
      if (request.method === 'gtd/stateGet') return ledger.getState() as unknown as JsonValue;
      const { sessionId, ...patch } = request.params;
      return { entry: ledger.patchSession(sessionId, patch) ?? null } as unknown as JsonValue;
    }
    case 'run/cancel':
      await ctx.server.registry.cancel(request.params, ctx.clientId, request.params.runId);
      return { cancellationRequested: true };
    case 'run/answerQuestion': {
      ctx.requireCapability('question');
      ctx.server.registry.control(request.params.sessionId, ctx.clientId, request.params);
      const pending = ctx.server.pendingQuestions
        .get(request.params.sessionId)
        ?.get(request.params.requestId);
      if (!pending || pending.clientId !== ctx.clientId) {
        throw new LocalHostError('INVALID_REQUEST');
      }
      pending.resolve(request.params.resolution);
      return { resolved: true };
    }
    case 'reference/candidates':
      return handleReferenceCandidates(
        ctx.server.v0116Ctx(ctx.requireCapability, ctx.clientId, ctx.subscriptions),
        request.params,
      );
    case 'reference/search':
      return handleReferenceSearch(
        ctx.server.v0116Ctx(ctx.requireCapability, ctx.clientId, ctx.subscriptions),
        request.params,
      );
    case 'reference/read':
      return handleReferenceRead(
        ctx.server.v0116Ctx(ctx.requireCapability, ctx.clientId, ctx.subscriptions),
        request.params,
      );
    case 'reference/readFile':
    case 'external/rename':
    case 'collaboration/start':
    case 'collaboration/get':
    case 'collaboration/report':
    case 'collaboration/resume':
    case 'collaboration/cancel':
      return handleV0116Method(
        ctx.server.v0116Ctx(ctx.requireCapability, ctx.clientId, ctx.subscriptions),
        request.method,
        request.params as never,
      );
    default:
      return ROUTE_UNHANDLED;
  }
}
