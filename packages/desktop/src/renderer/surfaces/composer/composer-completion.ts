import { useEffect, useMemo, useState } from 'react';
import type { ReferenceChip } from '../../stores/index.js';
import type {
  CollaborationIntentDraft,
  CollaborationReviewerOption,
} from './CollaborationIntentBar.js';
import type { PickerHarnessOption } from './ModelHarnessPicker.js';
import {
  AT_REFERENCE_TAB_ORDER,
  type AgentCatalogOption,
  type AtReferenceTab,
  type ComposerCompletionEntry,
  type ReferenceMessageHit,
  type ReferenceScopeFilter,
  type ReferenceSessionCandidate,
  type SkillCatalogOption,
  type SlashCommandOption,
  buildUnifiedCompletionEntries,
  escapeInertReferenceTitle,
  stepAtReferenceTab,
} from './composer-catalog.js';
import { isRasterImagePath } from './image-compress.js';

export {
  AT_REFERENCE_TAB_ORDER,
  type AgentCatalogOption,
  type AtReferenceTab,
  type ComposerCompletionEntry,
  type ReferenceMessageHit,
  type ReferenceScopeFilter,
  type ReferenceSessionCandidate,
  type SkillCatalogOption,
  type SlashCommandOption,
  buildUnifiedCompletionEntries,
  escapeInertReferenceTitle,
  stepAtReferenceTab,
};

/** 输入框共享的命令、技能、代理、文件与跨会话引用候选数据源契约。 */
export interface ComposerCompletionCatalogProps {
  readonly commands?: readonly SlashCommandOption[];
  readonly skills?: readonly SkillCatalogOption[];
  readonly skillsInstalled?: boolean;
  readonly agents?: readonly AgentCatalogOption[];
  readonly harnesses?: readonly PickerHarnessOption[];
  readonly files?: readonly string[];
  readonly filesTruncated?: boolean;
  readonly referenceCandidates?: readonly ReferenceSessionCandidate[];
  readonly referenceHits?: readonly ReferenceMessageHit[];
  readonly onLoadReferenceCandidates?: (
    ws: string,
    scope?: ReferenceScopeFilter,
  ) => Promise<readonly ReferenceSessionCandidate[]>;
  readonly onSearchReferences?: (
    ws: string,
    q: string,
    scope?: ReferenceScopeFilter,
  ) => Promise<readonly ReferenceMessageHit[]>;
}

/** 解析当前输入框草稿末尾激活的 `/` 或 `@` 触发器状态（纯函数，无副作用）。 */
export function resolveActiveTrigger(
  draft: string,
  allowSlashCommands: boolean,
):
  | { readonly mode: 'slash'; readonly query: string; readonly skillNameOnly: boolean }
  | { readonly mode: 'at'; readonly atIndex: number; readonly query: string }
  | null {
  if (allowSlashCommands) {
    const skillTail = /^\/skill\s+(\S*)$/.exec(draft);
    if (skillTail) {
      return { mode: 'slash', query: (skillTail[1] ?? '').toLowerCase(), skillNameOnly: true };
    }
    if (draft.startsWith('/') && !/\s/.test(draft)) {
      return { mode: 'slash', query: draft.slice(1).toLowerCase(), skillNameOnly: false };
    }
  }
  const atIndex = draft.lastIndexOf('@');
  if (atIndex >= 0 && (atIndex === 0 || /\s/.test(draft[atIndex - 1] ?? ''))) {
    const afterAt = draft.slice(atIndex + 1);
    if (!/\s/.test(afterAt)) return { mode: 'at', atIndex, query: afterAt };
  }
  return null;
}

/** 根据激活触发器与数据源构建保序候选数组（委托 `buildUnifiedCompletionEntries`）。 */
export function buildCompletionEntries(params: {
  readonly trigger: ReturnType<typeof resolveActiveTrigger>;
  readonly atTab: AtReferenceTab;
  readonly scopeFilter?: ReferenceScopeFilter;
  readonly commands: readonly SlashCommandOption[];
  readonly skills: readonly SkillCatalogOption[];
  readonly agents?: readonly AgentCatalogOption[];
  readonly files: readonly string[];
  readonly sessionCandidates: readonly ReferenceSessionCandidate[];
  readonly messageHits: readonly ReferenceMessageHit[];
}): ComposerCompletionEntry[] {
  return buildUnifiedCompletionEntries(params);
}

/**
 * 管理 `/` 与 `@` 综合补全状态、跨项目会话检索（含 IME 组合态防抖取消）与 Agent 目录聚合的内聚 Hook。
 */
export function useCompletionPopoverState(
  catalog: ComposerCompletionCatalogProps,
  draft: string,
  workspaceId: string | null | undefined,
  allowSlash: boolean,
  isComposing = false,
) {
  const [atTab, setAtTab] = useState<AtReferenceTab>('all');
  const [scopeFilter, setScopeFilter] = useState<ReferenceScopeFilter>('trusted');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [dismissedText, setDismissedText] = useState<string | null>(null);
  const [loadedCands, setLoadedCands] = useState<readonly ReferenceSessionCandidate[]>([]);
  const [searchedHits, setSearchedHits] = useState<readonly ReferenceMessageHit[]>([]);
  const [loadingRefs, setLoadingRefs] = useState(false);
  const [loadedAgents, setLoadedAgents] = useState<{
    workspaceId: string;
    items: readonly AgentCatalogOption[];
  }>();
  const [loadingAgents, setLoadingAgents] = useState(false);

  const rawTrigger = useMemo(() => resolveActiveTrigger(draft, allowSlash), [allowSlash, draft]);
  const activeTrigger = dismissedText === draft ? null : rawTrigger;

  useEffect(() => {
    if (dismissedText !== null && dismissedText !== draft) setDismissedText(null);
  }, [dismissedText, draft]);

  const { onLoadReferenceCandidates, onSearchReferences, skills = [] } = catalog;
  const needSessions = activeTrigger?.mode === 'at' && (atTab === 'all' || atTab === 'sessions');
  const activeQuery = activeTrigger?.mode === 'at' ? activeTrigger.query.trim() : '';

  useEffect(() => {
    if (!needSessions || !workspaceId || isComposing) return;
    let dead = false;
    const effectiveScope: ReferenceScopeFilter = activeQuery ? scopeFilter : 'current';
    if (!activeQuery || !onSearchReferences) setSearchedHits([]);

    const runQuery = () => {
      if (dead) return;
      setLoadingRefs(true);
      const p1 = onLoadReferenceCandidates
        ? onLoadReferenceCandidates(workspaceId, effectiveScope).then((r) => {
            if (!dead) setLoadedCands(r);
          })
        : null;
      const p2 =
        activeQuery && onSearchReferences
          ? onSearchReferences(workspaceId, activeQuery, scopeFilter).then((r) => {
              if (!dead) setSearchedHits(r);
            })
          : null;
      void Promise.allSettled([p1, p2]).finally(() => {
        if (!dead) setLoadingRefs(false);
      });
    };

    if (!activeQuery) {
      runQuery();
      return () => {
        dead = true;
      };
    }

    const timer = typeof window !== 'undefined' ? window.setTimeout(runQuery, 120) : undefined;
    if (timer === undefined) runQuery();
    return () => {
      dead = true;
      if (timer !== undefined && typeof window !== 'undefined') window.clearTimeout(timer);
    };
  }, [
    needSessions,
    activeQuery,
    scopeFilter,
    workspaceId,
    isComposing,
    onLoadReferenceCandidates,
    onSearchReferences,
  ]);

  const needAgents = activeTrigger?.mode === 'at' && (atTab === 'all' || atTab === 'agents');
  useEffect(() => {
    if (
      !needAgents ||
      !workspaceId ||
      catalog.agents !== undefined ||
      loadedAgents?.workspaceId === workspaceId ||
      typeof window === 'undefined' ||
      !window.kapibala?.resources?.readAgents
    ) {
      return;
    }
    let dead = false;
    setLoadingAgents(true);
    void window.kapibala.resources
      .readAgents(workspaceId)
      .then((snap) => {
        if (dead) return;
        const items: AgentCatalogOption[] = snap.agents
          .filter((a) => a.available && a.mode !== 'primary')
          .map((a) => ({
            id: a.name,
            name: a.name,
            description: a.description,
            kind: 'custom_agent',
            mode: a.mode,
            role: a.role,
            restrictedReview: false,
            restrictedReviewReason: '仅支持委派',
          }));
        setLoadedAgents({ workspaceId, items });
      })
      .catch(() => {
        if (!dead) setLoadedAgents({ workspaceId, items: [] });
      })
      .finally(() => {
        if (!dead) setLoadingAgents(false);
      });
    return () => {
      dead = true;
    };
  }, [needAgents, catalog.agents, loadedAgents?.workspaceId, workspaceId]);

  const effectiveAgents = useMemo<readonly AgentCatalogOption[]>(() => {
    const customAgents =
      catalog.agents ??
      (loadedAgents && loadedAgents.workspaceId === workspaceId ? loadedAgents.items : []);
    const existingKeys = new Set(
      customAgents.map((a) => `${a.kind ?? 'custom_agent'}:${a.id ?? a.name}`),
    );
    const harnessAgents: AgentCatalogOption[] = (catalog.harnesses ?? [])
      .filter((h) => !existingKeys.has(`external:${h.id}`))
      .map((h) => ({
        id: h.id,
        name: h.name,
        description: h.restrictedReview
          ? '支持受限代码审查'
          : (h.restrictedReviewReason ?? '外部代理'),
        kind: 'external' as const,
        restrictedReview: h.restrictedReview === true,
        ...(h.restrictedReviewReason ? { restrictedReviewReason: h.restrictedReviewReason } : {}),
      }));
    return [...harnessAgents, ...customAgents];
  }, [catalog.agents, catalog.harnesses, loadedAgents, workspaceId]);

  const entries = buildUnifiedCompletionEntries({
    trigger: activeTrigger,
    atTab,
    scopeFilter,
    commands: catalog.commands ?? [],
    skills,
    agents: effectiveAgents,
    files: catalog.files ?? [],
    sessionCandidates: catalog.referenceCandidates ?? loadedCands,
    messageHits: catalog.referenceHits ?? searchedHits,
  });
  const clampedIdx = Math.min(highlightIdx, Math.max(0, entries.length - 1));
  const showPopover = Boolean(activeTrigger);
  const popoverProps =
    showPopover && activeTrigger
      ? {
          mode: activeTrigger.mode,
          atTab,
          scopeFilter,
          entries,
          activeIndex: clampedIdx,
          filesTruncated: catalog.filesTruncated,
          skillsInstalled: catalog.skillsInstalled,
          skillsEmptyUnfiltered:
            activeTrigger.mode === 'slash' &&
            skills.length === 0 &&
            (draft === '/' || /^\/skill\s*$/.test(draft)),
          loadingReferences: loadingRefs,
          loadingAgents,
          onAtTabChange: (tab: AtReferenceTab) => {
            setAtTab(tab);
            setHighlightIdx(0);
          },
          onScopeFilterChange: (next: ReferenceScopeFilter) => {
            setScopeFilter(next);
            setHighlightIdx(0);
          },
        }
      : null;

  return {
    atTab,
    setAtTab,
    stepAtTab: (delta: -1 | 1) => {
      setAtTab((prev) => stepAtReferenceTab(prev, delta));
      setHighlightIdx(0);
    },
    highlightIdx: clampedIdx,
    setHighlightIdx,
    dismissTrigger: () => setDismissedText(draft),
    activeTrigger,
    entries,
    effectiveAgents,
    popoverProps,
  };
}

/** 将统一 Agent 目录映射为协作条审查者选项列表。 */
export function toCollaborationReviewerOptions(
  agents: readonly AgentCatalogOption[],
): readonly CollaborationReviewerOption[] {
  return agents.map((a) => ({
    id: a.id ?? a.name,
    name: a.name,
    kind: a.kind ?? 'custom_agent',
    restrictedReview: a.restrictedReview === true,
    ...(a.restrictedReviewReason ? { restrictedReviewReason: a.restrictedReviewReason } : {}),
  }));
}

/** 提取已挂载引用胶囊中的去重跨项目来源名清单。 */
export function extractCrossProjectSources(chips: readonly ReferenceChip[]): readonly string[] {
  return Array.from(
    new Set(chips.map((c) => c.projectName).filter((n): n is string => Boolean(n?.trim()))),
  );
}

/**
 * 统一执行补全项接受动作：
 * - `@文件` 统一转为可移除 `ReferenceChip`（光栅图在原生会话中转为图片附件）；
 * - `@Agent` 在句首与句中行为完全统一，一律生成结构化 `CollaborationIntentDraft`；
 * - `@会话` 写入带跨项目与截止锚点的引用胶囊。
 */
export function applyComposerCompletionEntry(params: {
  readonly entry: ComposerCompletionEntry | undefined;
  readonly trigger: ReturnType<typeof resolveActiveTrigger>;
  readonly draft: string;
  readonly isExternalHarness: boolean;
  readonly updateDraft: (next: string) => void;
  readonly addChip: (chip: ReferenceChip) => void;
  readonly stageWorkspaceImage: (relativePath: string) => void | Promise<void>;
  readonly setCollabIntent: (intent: CollaborationIntentDraft | null) => void;
  readonly resetHighlight: () => void;
}): void {
  const { entry, trigger, draft, isExternalHarness } = params;
  if (!entry || !trigger) return;
  if (entry.kind === 'command' || entry.kind === 'skill') {
    params.updateDraft(
      trigger.mode === 'slash'
        ? entry.insertText
        : `${draft.slice(0, trigger.atIndex)}${entry.insertText}`,
    );
  } else if (entry.kind === 'file' && trigger.mode === 'at') {
    if (isRasterImagePath(entry.chip.target) && !isExternalHarness) {
      void params.stageWorkspaceImage(entry.chip.target);
    } else {
      params.addChip(entry.chip);
    }
    params.updateDraft(draft.slice(0, trigger.atIndex));
  } else if (entry.kind === 'agent' && trigger.mode === 'at') {
    params.setCollabIntent({
      action: entry.restrictedReview ? 'review_after_turn' : 'delegate_now',
      reviewerId: entry.agentId,
      reviewerName: entry.agentName,
      reviewerKind: entry.agentKind,
      scope: 'turn_delta',
      maxRounds: 3,
      autoFix: false,
    });
    params.updateDraft(draft.slice(0, trigger.atIndex));
  } else if (entry.kind === 'session_ref' && trigger.mode === 'at') {
    params.addChip(entry.chip);
    params.updateDraft(draft.slice(0, trigger.atIndex));
  }
  params.resetHighlight();
}
