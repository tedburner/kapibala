import os from 'node:os';
import path from 'node:path';
import type { ImageMediaType } from '@kiturone/kapibala';
import type { BlobStore } from '@kiturone/kapibala-host/internal';
import { detectProjectRoot } from '@kiturone/kapibala-host/internal';
import type { JsonValue, WireRequest } from '@kiturone/kapibala-host/protocol';
import type { RpcPeer } from '@kiturone/kapibala-host/transport';
import type { RegisteredSession } from '../registry.js';
import type { LocalHostServer } from '../server.js';
import { createLocalHostCollaborationService } from './collaboration.js';
import { handleConfigResourcesRoute } from './config-resources.js';
import {
  type LocalHostConnectionContext,
  MEDIA_UPLOAD_TTL_MS,
  READ_BLOB_CACHE_MAX_ENTRIES,
  READ_BLOB_CACHE_TTL_MS,
  type ROUTE_UNHANDLED,
  loadAgentDirectory,
  requireAbsolute,
  resolveCanonicalProjectRoot,
} from './helpers.js';
import { handleSessionMediaRoute } from './session-media.js';
import { handleWorktreeExternalRoute } from './worktree-external.js';

/** 按方法名同步定位目标领域路由（零额外微任务跳转），避免停机与运行并发竞态。 */
export function dispatchLocalHostRoute(
  request: WireRequest,
  ctx: LocalHostConnectionContext,
): Promise<JsonValue | typeof ROUTE_UNHANDLED> {
  const m = request.method;
  if (
    m === 'ping' ||
    m.startsWith('session/') ||
    m.startsWith('run/') ||
    m.startsWith('media/') ||
    m === 'boards/list' ||
    m === 'lsp/diagnosticsGet' ||
    m === 'memory/indexStats' ||
    m === 'memory/indexRebuild' ||
    m.startsWith('gtd/') ||
    m.startsWith('reference/') ||
    m.startsWith('collaboration/') ||
    m === 'external/rename'
  ) {
    return handleSessionMediaRoute(request, ctx);
  }
  if (
    m.startsWith('checkpoint/') ||
    m.startsWith('worktree/') ||
    m.startsWith('watch/') ||
    m.startsWith('evidence/') ||
    m.startsWith('context/') ||
    m.startsWith('external/')
  ) {
    return handleWorktreeExternalRoute(request, ctx);
  }
  return handleConfigResourcesRoute(request, ctx);
}

/** 回收所有连接的超期在途分片并扣减全局预算；全部清空后自动停止清扫定时器。 */
export function pruneExpiredUploadsHelper(server: LocalHostServer): void {
  const now = Date.now();
  for (const uploads of server.clientStagedUploads) {
    for (const [key, item] of uploads) {
      if (now - item.createdAt > MEDIA_UPLOAD_TTL_MS) {
        server.totalStagedUploadChars = Math.max(
          0,
          server.totalStagedUploadChars - item.totalChars,
        );
        uploads.delete(key);
      }
    }
  }
  stopUploadSweepTimerHelper(server);
}

/** 在存在在途分片上传时启动 unref 周期清理定时器，防止断线前的残片常驻内存。 */
export function ensureUploadSweepTimerHelper(server: LocalHostServer): void {
  if (server.uploadSweepTimer) return;
  server.uploadSweepTimer = setInterval(
    () => pruneExpiredUploadsHelper(server),
    Math.floor(MEDIA_UPLOAD_TTL_MS / 2),
  );
  server.uploadSweepTimer.unref();
}

/** 全部在途分片清空后释放清扫定时器，避免空闲守护进程维持多余句柄。 */
export function stopUploadSweepTimerHelper(server: LocalHostServer): void {
  if (!server.uploadSweepTimer) return;
  for (const uploads of server.clientStagedUploads) {
    if (uploads.size > 0) return;
  }
  clearInterval(server.uploadSweepTimer);
  server.uploadSweepTimer = undefined;
}

/** 带短时 LRU 缓存读取 Blob Data URL，使 `media/readBlob` 多次分片仅读盘并编码一次。 */
export async function readCachedBlobDataUrlHelper(
  blobStore: BlobStore,
  cache: Map<string, { dataUrl: string; expiresAt: number }>,
  blobSha256: string,
  mediaType: ImageMediaType,
): Promise<string | undefined> {
  const cacheKey = `${blobSha256}:${mediaType}`;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) {
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      return cached.dataUrl;
    }
    cache.delete(cacheKey);
  }
  const dataUrl = await blobStore.readDataUrl(blobSha256, mediaType);
  if (!dataUrl) return undefined;
  for (const [k, v] of cache) {
    if (v.expiresAt <= now) cache.delete(k);
  }
  while (cache.size >= READ_BLOB_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(cacheKey, { dataUrl, expiresAt: now + READ_BLOB_CACHE_TTL_MS });
  return dataUrl;
}

/** 统一停止 LocalHostServer 的上传清扫器、OAuth 回调监听、挂起审批/提问与活跃会话注册表。 */
export async function stopLocalHostResources(server: LocalHostServer): Promise<void> {
  if (server.uploadSweepTimer) {
    clearInterval(server.uploadSweepTimer);
    server.uploadSweepTimer = undefined;
  }
  server.readBlobCache.clear();
  for (const callback of server.activeOAuthCallbacks) {
    try {
      callback.close();
    } catch {
      /* 单个 OAuth 环回监听关闭失败不阻塞其余停机清理。 */
    }
  }
  server.activeOAuthCallbacks.clear();
  for (const approval of server.approvals.values()) approval.dispose();
  for (const sessionId of [...server.pendingQuestions.keys()]) {
    server.clearPendingQuestionsForSession(sessionId);
  }
  await Promise.all([server.registry.shutdown(), server.external.dispose()]);
}

/** 为单连接构造 `resolveConfigTarget` 与 `resolveAgentContext` 校验闭包。 */
export function createConnectionTargetResolvers(deps: {
  readonly server: LocalHostServer;
  readonly requireSubscribedSession: (sessionId: string) => RegisteredSession;
  readonly requireControlledSession: (params: {
    sessionId: string;
    streamEpoch?: string;
    controlEpoch?: string;
  }) => RegisteredSession;
  readonly requireCapability: (capability: string) => void;
}) {
  const { server, requireSubscribedSession, requireControlledSession, requireCapability } = deps;
  /**
   * 统一校验 `permissions/*`、`hooks/*`、`plugins/*` 的会话授权与项目信任边界：
   * - 提供 `sessionId` 时读需已订阅、写需活跃控制权；
   * - 项目级写操作（`scope === 'project'`、`approveProject`）或无会话指定 `workspaceRoot` 的写操作均强制复核 `resolveTrustedWorkspace`。
   */
  const resolveConfigTarget = (
    params: {
      readonly sessionId?: string;
      readonly streamEpoch?: string;
      readonly controlEpoch?: string;
      readonly workspaceRoot?: string;
      readonly projectRoot?: string;
    },
    mode: 'read' | 'write',
    options?: { readonly requireProjectTrust?: boolean },
  ): { readonly entry?: RegisteredSession; readonly targetRoot?: string } => {
    if (params.workspaceRoot !== undefined) requireAbsolute(params.workspaceRoot);
    if (params.projectRoot !== undefined) requireAbsolute(params.projectRoot);
    const entry = params.sessionId
      ? mode === 'write'
        ? requireControlledSession({
            sessionId: params.sessionId,
            streamEpoch: params.streamEpoch,
            controlEpoch: params.controlEpoch,
          })
        : requireSubscribedSession(params.sessionId)
      : undefined;
    const rawRoot =
      params.projectRoot ?? params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
    if (mode === 'write') {
      if (options?.requireProjectTrust) {
        if (!rawRoot) throw new Error('INVALID_PARAMS');
        return { entry, targetRoot: server.resolveTrustedWorkspace(rawRoot).root };
      }
      if (!params.sessionId && rawRoot !== undefined) {
        return { entry, targetRoot: server.resolveTrustedWorkspace(rawRoot).root };
      }
    }
    return { entry, targetRoot: resolveCanonicalProjectRoot(rawRoot) };
  };
  /** 统一校验 `agents/*` 能力、会话权限与目录装配；写操作 `agents/importRun` 必须持有控制权并在项目域复核信任。 */
  const resolveAgentContext = async (
    params: {
      readonly sessionId?: string;
      readonly streamEpoch?: string;
      readonly controlEpoch?: string;
      readonly workspaceRoot?: string;
    },
    options: { readonly write?: boolean; readonly projectScope?: boolean } = {},
  ) => {
    requireCapability('custom-agents');
    if (params.workspaceRoot !== undefined) requireAbsolute(params.workspaceRoot);
    const entry = params.sessionId
      ? options.write
        ? requireControlledSession({
            sessionId: params.sessionId,
            streamEpoch: params.streamEpoch,
            controlEpoch: params.controlEpoch,
          })
        : requireSubscribedSession(params.sessionId)
      : undefined;
    const rawRoot = params.workspaceRoot ?? entry?.projectRoot ?? entry?.workspaceRoot;
    const trustedRoot =
      options.write && options.projectScope
        ? server.resolveTrustedWorkspace(rawRoot ?? detectProjectRoot(process.cwd())).root
        : rawRoot;
    const homeDir = server.options.homeDir ?? os.homedir();
    const directory = await loadAgentDirectory({ homeDir, workspaceRoot: trustedRoot });
    const replacements: Array<readonly [string, string]> = [
      [directory.projectRoot, '<project>'],
      [path.join(homeDir, '.kapibala'), '<home>'],
    ];
    return { homeDir, directory, replacements };
  };
  return { resolveConfigTarget, resolveAgentContext };
}

/** 构造跨项目引用与受限审查 RPC 所需的连接级上下文。 */
export function buildCollaborationRouteContext(
  server: LocalHostServer,
  requireCapability: (cap: string) => void,
  clientId: string,
  subscriptions: ReadonlyMap<string, () => void>,
) {
  return {
    external: server.external,
    resolveTrustedWorkspace: server.resolveTrustedWorkspace.bind(server),
    requireCapability,
    verifyExternalControl: (sessionId: string) => {
      const isLive = server.external
        .listSessions()
        .some(
          (s) =>
            s.id === sessionId &&
            (s.status === 'running' || s.status === 'idle' || s.status === 'waiting_approval'),
        );
      if (isLive) server.attachOrVerifyExternalController(sessionId, clientId);
    },
    verifySessionControl: (sessionId: string, isExternal?: boolean) => {
      if (isExternal) {
        server.attachOrVerifyExternalController(sessionId, clientId);
        return;
      }
      try {
        server.registry.get(sessionId);
      } catch {
        return;
      }
      if (!subscriptions.has(sessionId)) throw new Error('CONTROL_REQUIRED');
    },
    broadcastCollaborationUpdate: (event: Parameters<RpcPeer['notifyCollaboration']>[0]) => {
      for (const [id, peer] of server.peers) {
        if (server.peerCapabilities.get(id)?.has('collaboration_review')) {
          peer.notifyCollaboration(event);
        }
      }
    },
    getCollaborationService: (homeDir: string) => {
      let svc = server.collaborationServices.get(homeDir);
      if (!svc) {
        svc = createLocalHostCollaborationService({
          homeDir,
          external: server.external,
          onUpdate: (event) => {
            for (const [id, peer] of server.peers) {
              if (server.peerCapabilities.get(id)?.has('collaboration_review')) {
                peer.notifyCollaboration(event);
              }
            }
          },
        });
        server.collaborationServices.set(homeDir, svc);
      }
      return svc;
    },
  };
}
