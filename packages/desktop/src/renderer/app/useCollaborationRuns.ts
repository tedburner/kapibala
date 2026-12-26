import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DesktopAPI,
  DesktopCollaborationFinding,
  DesktopCollaborationRun,
} from '../../shared/contracts.js';
import { useShellStore } from '../stores/index.js';
import type {
  ReferenceMessageHit,
  ReferenceScopeFilter,
  ReferenceSessionCandidate,
} from '../surfaces/composer/index.js';
import type {
  CollaborationCardRound,
  CollaborationCardRun,
  CollaborationCardStatus,
  CollaborationCardVerdict,
} from '../surfaces/thread/CollaborationReviewCard.js';
import type {
  DiffReviewFindingDisposition,
  DiffReviewFindingItem,
  DiffReviewFindingSeverity,
} from '../surfaces/workbench/DiffInlineCards.js';
import { failureMessage } from './desktop-helpers.js';
import type { useDesktopRuntime } from './useDesktopRuntime.js';

function mapSeverity(sev: DesktopCollaborationFinding['severity']): DiffReviewFindingSeverity {
  if (sev === 'blocker') return 'critical';
  return sev;
}

/**
 * 把 Host 运行状态映射为卡片状态。
 * `completed_with_findings` 表示轮数用尽后仍有未决问题，必须原样保留，不能并入 `completed`（即「审查通过」）。
 */
function mapStatus(status: DesktopCollaborationRun['status']): CollaborationCardStatus {
  switch (status) {
    case 'awaiting_fix_confirmation':
    case 'awaiting_user_decision':
    case 'snapshot_stale':
      return 'awaiting_confirmation';
    default:
      return status;
  }
}

function mapVerdict(
  verdict: NonNullable<DesktopCollaborationRun['rounds'][number]['verdict']> | undefined,
): CollaborationCardVerdict | undefined {
  if (!verdict) return undefined;
  if (verdict === 'needs_discussion') return 'inconclusive';
  return verdict;
}

/** 将协议层 `DesktopCollaborationFinding` 投影为 Diff/卡片共用视图项。 */
export function toDiffReviewFindingItem(
  finding: DesktopCollaborationFinding,
  round: number,
  reviewerLabel: string,
): DiffReviewFindingItem {
  return {
    id: finding.id,
    round,
    reviewerLabel,
    severity: mapSeverity(finding.severity),
    title: finding.title,
    body: finding.body,
    ...(finding.evidence ? { evidence: finding.evidence } : {}),
    ...(finding.suggestion ? { suggestion: finding.suggestion } : {}),
    ...(finding.userNote ? { userNote: finding.userNote } : {}),
    path: finding.path,
    side: finding.side === 'old' ? 'old' : 'new',
    startLine: finding.lineRange?.start ?? 0,
    endLine: finding.lineRange?.end ?? finding.lineRange?.start ?? 0,
    disposition: finding.disposition,
  };
}

/** 将 Host `DesktopCollaborationRun` 投影为时间线内联审查卡片视图数据。 */
export function projectCollaborationCardRun(run: DesktopCollaborationRun): CollaborationCardRun {
  const reviewerLabel = run.reviewer.label || run.reviewer.id;
  const executorLabel = run.executor.label || run.executor.id;
  const rounds: CollaborationCardRound[] = run.rounds.map((r) => {
    const roundFindings = run.findings
      .filter(
        (f) =>
          (f.lastSeenRound ?? f.firstSeenRound ?? run.currentRound) === r.round ||
          run.rounds.length === 1,
      )
      .map((f) => toDiffReviewFindingItem(f, r.round, reviewerLabel));
    return {
      round: r.round,
      status: r.status,
      ...(r.verdict ? { verdict: mapVerdict(r.verdict) } : {}),
      ...(r.coverage ? { coverage: r.coverage } : {}),
      ...(r.rawRedactedExcerpt ? { rawOutputSnippet: r.rawRedactedExcerpt } : {}),
      findings: roundFindings,
    };
  });

  if (rounds.length === 0 && run.findings.length > 0) {
    rounds.push({
      round: run.currentRound,
      status: run.status,
      findings: run.findings.map((f) =>
        toDiffReviewFindingItem(f, run.currentRound, reviewerLabel),
      ),
    });
  }

  return {
    runId: run.runId,
    version: run.version,
    status: mapStatus(run.status),
    reviewerLabel,
    executorLabel,
    currentRound: run.currentRound,
    maxRounds: run.maxRounds,
    treeStale: run.status === 'snapshot_stale' || run.pendingAction === 'resolve_stale_snapshot',
    ...(run.pendingReason ? { errorMessage: run.pendingReason } : {}),
    ...(run.anchorTurnId ? { anchorTurnId: run.anchorTurnId } : {}),
    rounds,
  };
}

/**
 * 订阅当前活跃会话的协作审查运行状态，向时间线 `CollaborationReviewCard` 与右侧 `DiffTab` 提供统一数据与双向处置回调。
 */
export function useCollaborationRuns(api: DesktopAPI, rt: ReturnType<typeof useDesktopRuntime>) {
  const [runsById, setRunsById] = useState<Readonly<Record<string, DesktopCollaborationRun>>>({});
  const [busyRunId, setBusyRunId] = useState<string | null>(null);

  const activeWorkspaceId =
    rt.activeExternal?.workspaceId ?? rt.opened?.workspaceId ?? rt.workspace?.id;
  const activeSessionId = rt.activeExternal?.sessionId ?? rt.opened?.sessionId;
  const activeSessionKey = rt.activeThread?.sessionKey ?? null;

  useEffect(() => {
    if (!activeWorkspaceId || !activeSessionId || !api.collaboration?.get) {
      setRunsById({});
      return;
    }
    let cancelled = false;
    void api.collaboration
      .get({ workspaceId: activeWorkspaceId, sessionId: activeSessionId })
      .then((res) => {
        if (cancelled) return;
        const list = res.runs ?? (res.run ? [res.run] : []);
        const next: Record<string, DesktopCollaborationRun> = {};
        for (const item of list) next[item.runId] = item;
        setRunsById(next);
      })
      .catch(() => {
        if (!cancelled) setRunsById({});
      });
    return () => {
      cancelled = true;
    };
  }, [api, activeWorkspaceId, activeSessionId]);

  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const inFlightRunIdsRef = useRef(new Set<string>());

  useEffect(() => {
    let cancelled = false;
    const off = api.onEvent((event) => {
      if (event.type !== 'collaboration.updated') return;
      if (event.sessionId !== activeSessionId) return;
      if (event.run) {
        const updated = event.run;
        setRunsById((prev) => {
          const existing = prev[updated.runId];
          if (existing && existing.seq > updated.seq) return prev;
          return { ...prev, [updated.runId]: updated };
        });
      } else if (activeWorkspaceId && api.collaboration?.get) {
        void api.collaboration
          .get({ workspaceId: activeWorkspaceId, runId: event.event.runId })
          .then((res) => {
            if (cancelled || !res.run) return;
            const fetched = res.run;
            if (fetched.sessionId !== activeSessionId) return;
            setRunsById((prev) => {
              const existing = prev[fetched.runId];
              if (existing && existing.seq > fetched.seq) return prev;
              return { ...prev, [fetched.runId]: fetched };
            });
          })
          .catch(() => {});
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [api, activeSessionId, activeWorkspaceId]);

  const rawRuns = useMemo(
    () => Object.values(runsById).sort((a, b) => a.createdAt - b.createdAt),
    [runsById],
  );
  const cardRuns = useMemo(() => rawRuns.map(projectCollaborationCardRun), [rawRuns]);
  const latestRawRun = rawRuns.at(-1);

  const diffReviewFindings = useMemo<readonly DiffReviewFindingItem[]>(() => {
    if (!latestRawRun) return [];
    const reviewerLabel = latestRawRun.reviewer.label || latestRawRun.reviewer.id;
    return latestRawRun.findings.map((f) =>
      toDiffReviewFindingItem(f, f.lastSeenRound ?? latestRawRun.currentRound, reviewerLabel),
    );
  }, [latestRawRun]);

  const mutateRun = useCallback(
    async (
      runId: string,
      fn: (run: DesktopCollaborationRun) => Promise<{ run: DesktopCollaborationRun }>,
    ) => {
      const target = runsById[runId];
      if (!target || !activeWorkspaceId || inFlightRunIdsRef.current.has(runId)) return;
      inFlightRunIdsRef.current.add(runId);
      setBusyRunId(runId);
      try {
        const res = await fn(target);
        if (activeSessionIdRef.current !== res.run.sessionId) return;
        setRunsById((prev) => {
          const existing = prev[res.run.runId];
          if (existing && existing.seq > res.run.seq) return prev;
          return { ...prev, [res.run.runId]: res.run };
        });
      } catch (err) {
        rt.setError(failureMessage(err));
      } finally {
        inFlightRunIdsRef.current.delete(runId);
        setBusyRunId((cur) => (cur === runId ? null : cur));
      }
    },
    [activeWorkspaceId, rt, runsById],
  );

  const handleJumpToDiffFinding = useCallback(
    (finding: DiffReviewFindingItem, checkpointOrdinal?: number) => {
      if (!activeSessionKey) return;
      useShellStore.getState().openWorkbenchTab(activeSessionKey, {
        kind: 'diff',
        targetKey: finding.path,
        payload: {
          filePath: finding.path,
          ...(checkpointOrdinal !== undefined ? { turnOrdinal: checkpointOrdinal } : {}),
          focusLine: { side: finding.side, line: Math.max(1, finding.startLine) },
        },
      });
    },
    [activeSessionKey],
  );

  const handleDispositionFinding = useCallback(
    (
      runId: string,
      findingId: string,
      disposition: DiffReviewFindingDisposition,
      userNote?: string,
    ) => {
      if (!activeWorkspaceId || !api.collaboration?.resume) return;
      const action =
        disposition === 'accepted'
          ? 'adopt'
          : disposition === 'dismissed_by_user'
            ? 'dismiss'
            : 'reopen';
      void mutateRun(runId, (run) =>
        api.collaboration.resume({
          workspaceId: activeWorkspaceId,
          runId: run.runId,
          expectedVersion: run.version,
          action: 'update_finding_dispositions',
          findingDispositions: [
            { findingId, action, ...(userNote !== undefined ? { userNote } : {}) },
          ],
        }),
      );
    },
    [activeWorkspaceId, api, mutateRun],
  );

  const handleDiffDispositionFinding = useCallback(
    (findingId: string, disposition: DiffReviewFindingDisposition, userNote?: string) => {
      if (!latestRawRun) return;
      handleDispositionFinding(latestRawRun.runId, findingId, disposition, userNote);
    },
    [handleDispositionFinding, latestRawRun],
  );

  const handleSendFix = useCallback(
    (runId: string, mode: 'send_fix' | 'send_fix_on_latest_tree') => {
      if (!activeWorkspaceId || !api.collaboration?.resume) return;
      void mutateRun(runId, (run) =>
        api.collaboration.resume({
          workspaceId: activeWorkspaceId,
          runId: run.runId,
          expectedVersion: run.version,
          action: mode,
        }),
      );
    },
    [activeWorkspaceId, api, mutateRun],
  );

  const handleReReviewLatest = useCallback(
    (runId: string) => {
      if (!activeWorkspaceId || !api.collaboration?.resume) return;
      void mutateRun(runId, (run) =>
        api.collaboration.resume({
          workspaceId: activeWorkspaceId,
          runId: run.runId,
          expectedVersion: run.version,
          action: 're_review_latest_tree',
        }),
      );
    },
    [activeWorkspaceId, api, mutateRun],
  );

  const handleRetryInvalidRound = useCallback(
    (runId: string) => {
      if (!activeWorkspaceId || !api.collaboration?.resume) return;
      void mutateRun(runId, (run) =>
        api.collaboration.resume({
          workspaceId: activeWorkspaceId,
          runId: run.runId,
          expectedVersion: run.version,
          action: 'retry_invalid_round',
        }),
      );
    },
    [activeWorkspaceId, api, mutateRun],
  );

  const handleCancelRun = useCallback(
    (runId: string) => {
      if (!activeWorkspaceId || !api.collaboration?.cancel) return;
      void mutateRun(runId, (run) =>
        api.collaboration.cancel({ workspaceId: activeWorkspaceId, runId: run.runId }),
      );
    },
    [activeWorkspaceId, api, mutateRun],
  );

  const loadReferenceCandidates = useCallback(
    async (
      wsId: string,
      scope?: ReferenceScopeFilter,
    ): Promise<readonly ReferenceSessionCandidate[]> =>
      (
        await api.reference.candidates({ workspaceId: wsId, ...(scope ? { scope } : {}) })
      ).items.map((item) => ({
        ...item,
        ...(item.projectDisplayName ? { projectName: item.projectDisplayName } : {}),
        ...(item.latestRecordId ? { untilRecordId: item.latestRecordId } : {}),
      })),
    [api],
  );

  const searchReferences = useCallback(
    async (
      wsId: string,
      query: string,
      scope?: ReferenceScopeFilter,
    ): Promise<readonly ReferenceMessageHit[]> =>
      (
        await api.reference.search({ workspaceId: wsId, query, ...(scope ? { scope } : {}) })
      ).hits.map((hit) => ({
        sessionId: hit.sessionId,
        title: hit.title,
        recordId: hit.recordId ?? hit.latestRecordId ?? hit.sessionId,
        branchId: hit.branchId,
        role: hit.role ?? 'assistant',
        snippet: hit.snippet ?? '',
        timestamp: hit.timestamp ?? hit.lastActivityAt ?? 0,
        ...(hit.sourceProjectKey ? { sourceProjectKey: hit.sourceProjectKey } : {}),
        ...(hit.projectDisplayName ? { projectName: hit.projectDisplayName } : {}),
        ...(hit.isCurrentProject !== undefined ? { isCurrentProject: hit.isCurrentProject } : {}),
      })),
    [api],
  );

  return {
    cardRuns,
    busyRunId,
    diffReviewFindings,
    loadReferenceCandidates,
    searchReferences,
    openReferenceFile: (chip: {
      readonly target: string;
      readonly isCrossProject?: boolean;
      readonly sourceProjectKey?: string;
    }) => {
      if (!activeSessionKey) return;
      if (chip.isCrossProject) return;
      const lineMatch = /#L(\d+)(?:-L(\d+))?$/.exec(chip.target);
      const startLine = lineMatch?.[1] ? Number.parseInt(lineMatch[1], 10) : undefined;
      const endLine = lineMatch?.[2] ? Number.parseInt(lineMatch[2], 10) : startLine;
      useShellStore.getState().openWorkbenchDocument(activeSessionKey, {
        kind: 'file',
        path: chip.target.replace(/#L\d+(?:-L\d+)?$/, ''),
        ...(startLine !== undefined ? { payload: { startLine, endLine } } : {}),
      });
    },
    stackProps: {
      runs: cardRuns,
      busyRunId,
      onJumpToDiffFinding: handleJumpToDiffFinding,
      onDispositionFinding: handleDispositionFinding,
      onSendFix: handleSendFix,
      onReReviewLatest: handleReReviewLatest,
      onRetryInvalidRound: handleRetryInvalidRound,
      onCancelRun: handleCancelRun,
    },
    handleJumpToDiffFinding,
    handleDispositionFinding,
    handleDiffDispositionFinding,
    handleSendFix,
    handleReReviewLatest,
    handleRetryInvalidRound,
    handleCancelRun,
  };
}
