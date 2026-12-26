/**
 * @fileoverview LocalHostServer v0.1.16 RPC 处理器（跨项目引用、外部会话重命名与多 Agent 协作审查）。
 *
 * 独立拆出以维持 `local-host/server.ts` 存量行数防线（≤2279 行）。
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  CrossProjectSessionCatalog,
  SessionReferenceReader,
  computeProjectKey,
  isSamePath,
} from '@kiturone/kapibala';
import {
  type CollaborationReviewService,
  type CollaborationTarget,
  type ExternalSessionService,
  redactText,
  sanitizeDisplayText,
  v0116HostApi,
} from '@kiturone/kapibala-host/internal';
import type {
  JsonValue,
  RequestParams,
  WireCollaborationUpdateEvent,
} from '@kiturone/kapibala-host/protocol';

const {
  CollaborationError: CollaborationErrorCtor,
  CollaborationReviewService: CollaborationReviewServiceCtor,
  collectDualProjectSecrets,
  listVerifiedTrustedProjects,
  readTrustedProjectFileSnippet,
  resolveAuthorizedProjectForReference,
  runClaudeRestrictedReview,
  searchTrustedProjectSessions,
} = v0116HostApi;

const requestIdToRunId = new Map<string, string>();
const MAX_COLLAB_LIST_RUNS = 200;

function computeCheckpointSideGitDir(homeDir: string, canonicalRoot: string): string {
  const projectKey = computeProjectKey(canonicalRoot);
  const execHash = createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 16);
  return path.join(homeDir, '.kapibala', 'checkpoints', projectKey, execHash, 'git');
}

/** `LocalHostServer` 注入给 v0.1.16 处理器的最小上下文。 */
export interface LocalHostV0116Context {
  readonly external: ExternalSessionService;
  readonly resolveTrustedWorkspace: (workspaceRoot: string) => {
    readonly root: string;
    readonly home: string;
    readonly secrets: readonly string[];
  };
  readonly requireCapability: (capability: string) => void;
  readonly verifyExternalControl?: (sessionId: string) => void;
  readonly verifySessionControl?: (sessionId: string, isExternal?: boolean) => void;
  readonly broadcastCollaborationUpdate: (event: WireCollaborationUpdateEvent) => void;
  readonly getCollaborationService: (homeDir: string) => CollaborationReviewService;
}

/** 创建默认绑定受限 Claude 审查驱动的 `CollaborationReviewService`。 */
export function createLocalHostCollaborationService(params: {
  readonly homeDir: string;
  readonly external: ExternalSessionService;
  readonly onUpdate: (event: WireCollaborationUpdateEvent) => void;
}): CollaborationReviewService {
  return new CollaborationReviewServiceCtor({
    homeDir: params.homeDir,
    resolveProjectContext: (projectKey) => {
      const hit = listVerifiedTrustedProjects({ homeDir: params.homeDir }).find(
        (p) => p.projectKey === projectKey,
      );
      if (!hit) return undefined;
      return {
        projectRoot: hit.physicalRoot,
        executionRoot: hit.physicalRoot,
        sideGitDir: computeCheckpointSideGitDir(params.homeDir, hit.physicalRoot),
        knownSecrets: collectDualProjectSecrets({
          currentProjectRoot: hit.physicalRoot,
          homeDir: params.homeDir,
        }),
      };
    },
    onUpdate: (event) => {
      params.onUpdate({
        runId: event.runId,
        sessionId: event.sessionId,
        seq: event.seq,
        version: event.version,
        phase: event.phase,
        round: event.round,
        status: event.status,
        ...(event.pendingAction ? { pendingAction: event.pendingAction } : {}),
        ...(event.summary ? { summary: event.summary } : {}),
        timestamp: event.timestamp,
      });
    },
    runReviewer: async (req) => {
      await params.external.reclaimIdleSlotForReview().catch(() => {});
      const harness = params.external
        .listHarnesses()
        .harnesses.find((h) => h.id === req.run.reviewer.id);
      if (!harness || !harness.enabled || !harness.restrictedReview) {
        return {
          status: 'failed',
          reason: harness?.restrictedReviewReason ?? '审查者未启用或未通过无工具隔离门禁',
        };
      }
      const res = await runClaudeRestrictedReview({
        def: {
          id: harness.id,
          name: harness.name,
          transport: harness.transport,
          command: harness.command,
          args: harness.args,
          envFrom: harness.envFrom,
          enabled: harness.enabled,
        },
        prompt: req.prompt,
        signal: req.signal,
      });
      if (res.status === 'sandbox_violation') {
        return {
          status: 'sandbox_violation',
          reason: res.reason,
          durationMs: res.durationMs,
        };
      }
      if (res.status === 'timeout') {
        return { status: 'timeout', durationMs: res.durationMs };
      }
      if (res.status !== 'completed') {
        return {
          status: 'failed',
          reason: res.reason ?? '受限审查进程执行失败',
          durationMs: res.durationMs,
        };
      }
      return { status: 'completed', rawOutput: res.rawText, durationMs: res.durationMs };
    },
  });
}

/** 处理 `reference/candidates`（兼容同项目并支持 `cross_project_references` 跨项目检索）。 */
export async function handleReferenceCandidates(
  ctx: LocalHostV0116Context,
  params: RequestParams['reference/candidates'],
): Promise<JsonValue> {
  ctx.requireCapability('references');
  if (params.scope === 'trusted') ctx.requireCapability('cross_project_references');
  const { root, home, secrets } = ctx.resolveTrustedWorkspace(params.workspaceRoot);
  if (params.scope === 'trusted' || params.offset !== undefined || params.excludeSessionId) {
    const res = await searchTrustedProjectSessions({
      currentProjectRoot: root,
      homeDir: home,
      scope: params.scope ?? 'current',
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.offset !== undefined ? { offset: params.offset } : {}),
      ...(params.excludeSessionId ? { excludeSessionId: params.excludeSessionId } : {}),
    });
    return {
      items: res.items.map((item) => ({
        sessionId: item.sessionId,
        title: sanitizeDisplayText(redactText(item.title, secrets), 200) ?? '',
        lastActivityAt: item.lastActivityAt,
        messageCount: item.messageCount,
        ...(params.scope === 'trusted'
          ? {
              sourceProjectKey: item.sourceProjectKey,
              projectDisplayName: item.projectDisplayName,
            }
          : {}),
      })),
    };
  }
  const reader = new SessionReferenceReader({ homeDirectory: home });
  const candidates = await reader.listCandidates({
    projectRoot: root,
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
  });
  return {
    items: candidates.map((item) => ({
      sessionId: item.sessionId,
      title: sanitizeDisplayText(redactText(item.title, secrets), 200) ?? '',
      lastActivityAt: item.lastActivityAt,
      messageCount: item.messageCount,
      ...(item.delegation ? { isDelegation: true } : {}),
    })),
  };
}

/** 处理 `reference/search`（支持同项目与跨可信项目两阶段检索）。 */
export async function handleReferenceSearch(
  ctx: LocalHostV0116Context,
  params: RequestParams['reference/search'],
): Promise<JsonValue> {
  ctx.requireCapability('references');
  if (params.scope === 'trusted') ctx.requireCapability('cross_project_references');
  const { root, home, secrets } = ctx.resolveTrustedWorkspace(params.workspaceRoot);
  if (params.scope === 'trusted') {
    const res = await searchTrustedProjectSessions({
      currentProjectRoot: root,
      homeDir: home,
      query: params.query,
      scope: 'trusted',
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.offset !== undefined ? { offset: params.offset } : {}),
      ...(params.excludeSessionId ? { excludeSessionId: params.excludeSessionId } : {}),
    });
    return {
      hits: res.items.map((item) => ({
        sessionId: item.sessionId,
        title: sanitizeDisplayText(redactText(item.title, secrets), 200) ?? '',
        recordId: item.latestRecordId ?? item.sessionId,
        branchId: item.branchId,
        role: 'user' as const,
        snippet: item.isCurrentProject
          ? (sanitizeDisplayText(redactText(item.snippet ?? '', secrets), 400) ?? '')
          : '',
        timestamp: item.lastActivityAt,
        sourceProjectKey: item.sourceProjectKey,
        projectDisplayName: item.projectDisplayName,
      })),
    };
  }
  const rawQuery = params.query;
  const sanitizedQuery = rawQuery.trim().startsWith('re:')
    ? rawQuery
    : rawQuery.replace(/\bproject:\S+/gi, '').trim();
  if (!sanitizedQuery) return { hits: [] };
  const catalog = new CrossProjectSessionCatalog({ homeDirectory: home });
  const searchResult = await catalog.search(sanitizedQuery, {
    project: root,
    limit: params.limit ?? 20,
  });
  const matchedHits = searchResult.hits.filter((hit) => isSamePath(hit.projectRoot, root));
  if (matchedHits.length === 0) return { hits: [] };
  const reader = new SessionReferenceReader({ homeDirectory: home });
  const uniqueIds = [...new Set(matchedHits.map((hit) => hit.conversationId))];
  const titleBySession = new Map<string, string>();
  await Promise.all(
    uniqueIds.map(async (sessionId) => {
      try {
        const meta = await reader.read({ projectRoot: root, sessionId, limit: 1 });
        const title = meta.title
          ? sanitizeDisplayText(redactText(meta.title, secrets), 200)
          : undefined;
        titleBySession.set(sessionId, title ?? sessionId.slice(0, 8));
      } catch {
        titleBySession.set(sessionId, sessionId.slice(0, 8));
      }
    }),
  );
  return {
    hits: matchedHits.map((hit) => ({
      sessionId: hit.conversationId,
      title: titleBySession.get(hit.conversationId) ?? hit.conversationId.slice(0, 8),
      recordId: hit.recordId,
      branchId: hit.branchId,
      role: hit.role,
      snippet: sanitizeDisplayText(redactText(hit.snippet, secrets), 400) ?? '',
      timestamp: hit.timestamp,
    })),
  };
}

/** 处理 `reference/read`（支持跨项目 `sourceProjectKey` 与 `untilRecordId` 冻结截止锚点）。 */
export async function handleReferenceRead(
  ctx: LocalHostV0116Context,
  params: RequestParams['reference/read'],
): Promise<JsonValue> {
  ctx.requireCapability('references');
  if (params.sourceProjectKey || params.untilRecordId) {
    ctx.requireCapability('cross_project_references');
  }
  const { root, home, secrets } = ctx.resolveTrustedWorkspace(params.workspaceRoot);
  const authorized = params.sourceProjectKey
    ? resolveAuthorizedProjectForReference({
        currentProjectRoot: root,
        sourceProjectKey: params.sourceProjectKey,
        homeDir: home,
      })
    : undefined;
  const targetRoot = authorized ? authorized.physicalRoot : root;
  const reader = new SessionReferenceReader({ homeDirectory: home });
  const readResult = await reader.read({
    projectRoot: targetRoot,
    sessionId: params.sessionId,
    ...(params.recordIds ? { recordIds: params.recordIds } : {}),
    ...(params.branchId !== undefined ? { branchId: params.branchId } : {}),
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
    ...(params.untilRecordId ? { untilRecordId: params.untilRecordId } : {}),
  });
  const title = readResult.title
    ? sanitizeDisplayText(redactText(readResult.title, secrets), 200)
    : undefined;
  return {
    sessionId: readResult.sessionId,
    ...(title ? { title } : {}),
    branchId: readResult.branchId,
    records: readResult.records.map((rec) => ({
      recordId: rec.recordId,
      role: rec.role,
      branchId: rec.branchId,
      timestamp: rec.timestamp,
      text: redactText(rec.text, secrets),
      truncated: rec.truncated,
    })),
    ...(readResult.partial ? { partial: readResult.partial } : {}),
  };
}

/** 处理 `reference/readFile`、`external/rename` 与 `collaboration/*` 新增 v0.1.16 方法。 */
export async function handleV0116Method(
  ctx: LocalHostV0116Context,
  method:
    | 'reference/readFile'
    | 'external/rename'
    | 'collaboration/start'
    | 'collaboration/get'
    | 'collaboration/report'
    | 'collaboration/resume'
    | 'collaboration/cancel',
  params: RequestParams[typeof method],
): Promise<JsonValue> {
  if (method === 'reference/readFile') {
    ctx.requireCapability('cross_project_references');
    const p = params as RequestParams['reference/readFile'];
    const { root, home, secrets } = ctx.resolveTrustedWorkspace(p.workspaceRoot);
    const snippet = readTrustedProjectFileSnippet({
      currentProjectRoot: root,
      homeDir: home,
      ...(p.sourceProjectKey ? { sourceProjectKey: p.sourceProjectKey } : {}),
      relativePath: p.relativePath,
      ...(p.startLine !== undefined ? { startLine: p.startLine } : {}),
      ...(p.endLine !== undefined ? { endLine: p.endLine } : {}),
      extraSecrets: secrets,
    });
    return snippet as unknown as JsonValue;
  }
  if (method === 'external/rename') {
    ctx.requireCapability('external-session');
    const p = params as RequestParams['external/rename'];
    ctx.verifyExternalControl?.(p.sessionId);
    return (await ctx.external.renameSession({
      sessionId: p.sessionId,
      title: p.title,
    })) as unknown as JsonValue;
  }

  ctx.requireCapability('collaboration_review');
  const workspaceRoot = (params as { workspaceRoot: string }).workspaceRoot;
  const { root, home, secrets } = ctx.resolveTrustedWorkspace(workspaceRoot);
  const projectKey = computeProjectKey(root);
  const service = ctx.getCollaborationService(home);

  if (method === 'collaboration/start') {
    const p = params as RequestParams['collaboration/start'];
    ctx.verifySessionControl?.(p.sessionId, p.isExternal);
    if (p.autoFix === true) {
      throw new CollaborationErrorCtor(
        'COLLABORATION_INVALID_STATE',
        'LocalHost collaboration/start does not support autoFix without a bound fix dispatcher',
      );
    }
    if (p.requestId) {
      const existingId = requestIdToRunId.get(`${projectKey}:${p.requestId}`);
      if (existingId) {
        const existingRun = service.getRun(projectKey, existingId);
        if (existingRun) return { run: existingRun } as unknown as JsonValue;
      }
    }
    const target: CollaborationTarget =
      p.target.kind === 'commit'
        ? {
            kind: 'commit',
            commitSha: p.target.commitSha,
            ...(p.target.parentSha ? { parentSha: p.target.parentSha } : {}),
          }
        : p.target.kind === 'reply_advisory'
          ? {
              kind: 'reply_advisory',
              ...(p.target.turnId ? { turnId: p.target.turnId } : {}),
              ...(p.target.messageId ? { messageId: p.target.messageId } : {}),
              replyText: p.target.replyText ?? '',
            }
          : p.target.kind === 'turn_delta'
            ? {
                kind: 'turn_delta',
                turnId: p.target.turnId ?? 'current',
                baselineTree: p.target.baselineTree ?? '',
                ...(p.target.snapshotTree ? { snapshotTree: p.target.snapshotTree } : {}),
                ...(p.target.skippedUntrackedFiles
                  ? { skippedUntrackedFiles: p.target.skippedUntrackedFiles }
                  : {}),
              }
            : {
                kind: 'uncommitted_changes',
                ...(p.target.baselineTree ? { baselineTree: p.target.baselineTree } : {}),
                ...(p.target.snapshotTree ? { snapshotTree: p.target.snapshotTree } : {}),
                ...(p.target.skippedUntrackedFiles
                  ? { skippedUntrackedFiles: p.target.skippedUntrackedFiles }
                  : {}),
              };
    const run = await service.startRun({
      projectKey,
      sessionId: p.sessionId,
      ...(p.anchorTurnId ? { anchorTurnId: p.anchorTurnId } : {}),
      projectRoot: root,
      executionRoot: root,
      sideGitDir: computeCheckpointSideGitDir(home, root),
      executor: { kind: p.isExternal ? 'external' : 'native', id: p.sessionId },
      reviewer: p.reviewer,
      target,
      taskSummary: p.taskSummary ?? '代码审查',
      ...(p.mode ? { mode: p.mode } : {}),
      ...(p.maxRounds !== undefined ? { maxRounds: p.maxRounds } : {}),
      ...(p.multiReviewCount !== undefined ? { multiReviewCount: p.multiReviewCount } : {}),
      autoFix: false,
      requireChecksPassed: p.requireChecksPassed !== false,
      knownSecrets: secrets,
    });
    if (p.requestId) {
      requestIdToRunId.set(`${projectKey}:${p.requestId}`, run.runId);
      if (requestIdToRunId.size > 500) {
        const firstKey = requestIdToRunId.keys().next().value;
        if (firstKey) requestIdToRunId.delete(firstKey);
      }
    }
    return { run } as unknown as JsonValue;
  }

  if (method === 'collaboration/get') {
    const p = params as RequestParams['collaboration/get'];
    if (p.runId) {
      const run = service.getRun(projectKey, p.runId) ?? null;
      if (run && p.afterSeq !== undefined && run.seq <= p.afterSeq) {
        return { run: null } as unknown as JsonValue;
      }
      return { run } as unknown as JsonValue;
    }
    const runs = service.ledger
      .listRuns(projectKey)
      .filter(
        (r) =>
          (!p.sessionId || r.sessionId === p.sessionId) &&
          (p.afterSeq === undefined || r.seq > p.afterSeq),
      )
      .slice(0, MAX_COLLAB_LIST_RUNS);
    return { run: runs[0] ?? null, runs } as unknown as JsonValue;
  }

  if (method === 'collaboration/report') {
    const p = params as RequestParams['collaboration/report'];
    const res = service.getRoundReport(projectKey, p.runId, p.round, {
      ...(p.cursor !== undefined ? { cursor: p.cursor } : {}),
      ...(p.limit !== undefined ? { limit: p.limit } : {}),
    });
    if (!res) {
      throw new CollaborationErrorCtor(
        'COLLABORATION_REPORT_NOT_FOUND',
        `Collaboration report not found for ${p.runId} round ${p.round}`,
      );
    }
    return {
      runId: p.runId,
      round: p.round,
      report: { ...res.report, findings: [...res.findingsPage] },
      ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
      totalFindings: res.totalFindings,
    } as unknown as JsonValue;
  }

  if (method === 'collaboration/resume') {
    const p = params as RequestParams['collaboration/resume'];
    const existing = service.getRun(projectKey, p.runId);
    if (existing) {
      ctx.verifySessionControl?.(existing.sessionId, existing.executor.kind === 'external');
    }
    const run =
      p.action === 'update_finding_dispositions'
        ? await service.updateFindingDispositions({
            projectKey,
            runId: p.runId,
            expectedVersion: p.expectedVersion,
            updates: p.findingDispositions ?? [],
          })
        : await service.resumeRun({
            projectKey,
            runId: p.runId,
            expectedVersion: p.expectedVersion,
            action: p.action,
            ...(p.findingDispositions ? { findingDispositions: p.findingDispositions } : {}),
            ...(p.selectedFindingIds ? { selectedFindingIds: p.selectedFindingIds } : {}),
          });
    return { run } as unknown as JsonValue;
  }

  const p = params as RequestParams['collaboration/cancel'];
  const existing = service.getRun(projectKey, p.runId);
  if (existing) {
    ctx.verifySessionControl?.(existing.sessionId, existing.executor.kind === 'external');
  }
  const run = await service.cancelRun(projectKey, p.runId);
  return { run } as unknown as JsonValue;
}
