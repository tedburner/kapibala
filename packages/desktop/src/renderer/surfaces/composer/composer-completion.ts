import { useEffect, useMemo, useState } from 'react';
import { rankFileMatches } from '../../file-completion.js';
import type { ReferenceChip } from '../../stores/index.js';

/** 斜杠命令候选目录项。 */
export interface SlashCommandOption {
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
}

/** 技能候选目录项。 */
export interface SkillCatalogOption {
  readonly name: string;
  readonly description: string;
  readonly scope?: 'global' | 'project' | 'builtin';
}

/** 自定义代理候选目录项（`@` 补全与委派快捷入口）。 */
export interface AgentCatalogOption {
  readonly name: string;
  readonly description: string;
  readonly mode?: 'subagent' | 'primary' | 'all';
  readonly role?: string;
}

/** 同空间可引用历史会话候选（`reference.candidates`）。 */
export interface ReferenceSessionCandidate {
  readonly sessionId: string;
  readonly title: string;
  readonly lastActivityAt: number;
  readonly messageCount: number;
  readonly isDelegation?: boolean;
}

/** 同空间历史消息全文检索命中项（`reference.search`）。 */
export interface ReferenceMessageHit {
  readonly sessionId: string;
  readonly title: string;
  readonly recordId: string;
  readonly branchId: string;
  readonly role: 'user' | 'assistant' | 'branch_summary';
  readonly snippet: string;
  readonly timestamp: number;
}

/** 输入框共享的命令、技能、代理、文件与跨会话引用候选数据源契约。 */
export interface ComposerCompletionCatalogProps {
  readonly commands?: readonly SlashCommandOption[];
  readonly skills?: readonly SkillCatalogOption[];
  readonly skillsInstalled?: boolean;
  readonly agents?: readonly AgentCatalogOption[];
  readonly files?: readonly string[];
  readonly filesTruncated?: boolean;
  readonly referenceCandidates?: readonly ReferenceSessionCandidate[];
  readonly referenceHits?: readonly ReferenceMessageHit[];
  readonly onLoadReferenceCandidates?: (
    ws: string,
  ) => Promise<readonly ReferenceSessionCandidate[]>;
  readonly onSearchReferences?: (ws: string, q: string) => Promise<readonly ReferenceMessageHit[]>;
}

/** `@` 三模引用弹层的二级标签枚举（文件 / 会话与消息 / 自定义代理）。 */
export type AtReferenceTab = 'files' | 'sessions' | 'agents';

/** 统一键盘与鼠标可选补全扁平项。 */
export type ComposerCompletionEntry =
  | {
      readonly kind: 'command' | 'skill';
      readonly key: string;
      readonly label: string;
      readonly detail: string;
      readonly insertText: string;
    }
  | {
      readonly kind: 'file';
      readonly key: string;
      readonly label: string;
      readonly insertText: string;
    }
  | {
      readonly kind: 'agent';
      readonly key: string;
      readonly label: string;
      readonly detail: string;
      readonly agentName: string;
      readonly role?: string;
    }
  | {
      readonly kind: 'session_ref';
      readonly key: string;
      readonly label: string;
      readonly detail: string;
      readonly chip: ReferenceChip;
    };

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

const toSkillEntry = (s: SkillCatalogOption): ComposerCompletionEntry => ({
  kind: 'skill',
  key: `skill:${s.name}`,
  label: `/skill ${s.name}`,
  detail: s.description,
  insertText: `/skill ${s.name} `,
});

/** 根据激活触发器与数据源构建保序候选数组。 */
export function buildCompletionEntries(params: {
  readonly trigger: ReturnType<typeof resolveActiveTrigger>;
  readonly atTab: AtReferenceTab;
  readonly commands: readonly SlashCommandOption[];
  readonly skills: readonly SkillCatalogOption[];
  readonly agents?: readonly AgentCatalogOption[];
  readonly files: readonly string[];
  readonly sessionCandidates: readonly ReferenceSessionCandidate[];
  readonly messageHits: readonly ReferenceMessageHit[];
}): ComposerCompletionEntry[] {
  const {
    trigger,
    atTab,
    commands,
    skills,
    agents = [],
    files,
    sessionCandidates,
    messageHits,
  } = params;
  if (!trigger) return [];
  if (trigger.mode === 'slash') {
    if (trigger.skillNameOnly) {
      return skills
        .filter((s) => s.name.toLowerCase().startsWith(trigger.query))
        .slice(0, 8)
        .map(toSkillEntry);
    }
    const cmds: ComposerCompletionEntry[] = commands
      .filter((c) => c.name.toLowerCase().startsWith(trigger.query))
      .slice(0, 8)
      .map((c) => ({
        kind: 'command',
        key: `cmd:${c.name}`,
        label: `/${c.name}`,
        detail: c.description,
        insertText: `/${c.name} `,
      }));
    const sks = skills
      .filter(
        (s) =>
          s.name.toLowerCase().startsWith(trigger.query) ||
          s.description.toLowerCase().includes(trigger.query),
      )
      .slice(0, 8)
      .map(toSkillEntry);
    return [...cmds, ...sks];
  }
  if (atTab === 'files') {
    return rankFileMatches(files, trigger.query.toLowerCase(), 8).map((item) => ({
      kind: 'file' as const,
      key: `file:${item.label}`,
      label: item.label,
      insertText: item.insert,
    }));
  }
  if (atTab === 'agents') {
    const q = trigger.query.trim().toLowerCase();
    return agents
      .filter(
        (agent) =>
          !q || agent.name.toLowerCase().includes(q) || agent.description.toLowerCase().includes(q),
      )
      .slice(0, 8)
      .map((agent) => ({
        kind: 'agent' as const,
        key: `agent:${agent.name}`,
        label: `@${agent.name}`,
        detail: agent.description || agent.role || 'subagent',
        agentName: agent.name,
        ...(agent.role ? { role: agent.role } : {}),
      }));
  }
  const q = trigger.query.trim().toLowerCase();
  const sessItems: ComposerCompletionEntry[] = sessionCandidates
    .filter((c) => !q || c.title.toLowerCase().includes(q))
    .slice(0, 6)
    .map((c) => {
      const title = c.title || `会话 ${c.sessionId.slice(0, 8)}`;
      return {
        kind: 'session_ref' as const,
        key: `ref-sess:${c.sessionId}`,
        label: title,
        detail: `${c.isDelegation ? '↳ 委派 · ' : ''}${c.messageCount} 条消息`,
        chip: { id: `session:${c.sessionId}`, kind: 'session', label: title, target: c.sessionId },
      };
    });
  const hitItems: ComposerCompletionEntry[] = messageHits.slice(0, 6).map((hit) => ({
    kind: 'session_ref' as const,
    key: `ref-hit:${hit.sessionId}:${hit.recordId}`,
    label: `${hit.title || '会话'} · ${hit.role === 'user' ? '提问' : '回复'}`,
    detail: hit.snippet,
    chip: {
      id: `record:${hit.sessionId}:${hit.recordId}`,
      kind: 'session',
      label: `${hit.title || '会话'} #${hit.recordId.slice(0, 6)}`,
      target: `${hit.sessionId}#${hit.recordId}@${hit.branchId}`,
      preview: hit.snippet,
    },
  }));
  return [...sessItems, ...hitItems];
}

/** 管理 `/` 与 `@` 补全状态、自定义代理列表及异步跨会话引用检索的内聚 Hook。 */
export function useCompletionPopoverState(
  catalog: ComposerCompletionCatalogProps,
  draft: string,
  workspaceId: string | null | undefined,
  allowSlash: boolean,
) {
  const [atTab, setAtTab] = useState<AtReferenceTab>('files');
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
  useEffect(() => {
    if (activeTrigger?.mode !== 'at' || atTab !== 'sessions' || !workspaceId) return;
    let dead = false;
    setLoadingRefs(true);
    const q = activeTrigger.query.trim();
    if (!q || !onSearchReferences) setSearchedHits([]);
    const p1 = onLoadReferenceCandidates
      ? onLoadReferenceCandidates(workspaceId).then((r) => {
          if (!dead) setLoadedCands(r);
        })
      : null;
    const p2 =
      q && onSearchReferences
        ? onSearchReferences(workspaceId, q).then((r) => {
            if (!dead) setSearchedHits(r);
          })
        : null;
    void Promise.allSettled([p1, p2]).finally(() => {
      if (!dead) setLoadingRefs(false);
    });
    return () => {
      dead = true;
    };
  }, [activeTrigger, atTab, workspaceId, onLoadReferenceCandidates, onSearchReferences]);

  useEffect(() => {
    if (
      activeTrigger?.mode !== 'at' ||
      atTab !== 'agents' ||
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
            name: a.name,
            description: a.description,
            mode: a.mode,
            role: a.role,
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
  }, [activeTrigger, atTab, catalog.agents, loadedAgents?.workspaceId, workspaceId]);

  const effectiveAgents =
    catalog.agents ??
    (loadedAgents && loadedAgents.workspaceId === workspaceId ? loadedAgents.items : []);

  const entries = buildCompletionEntries({
    trigger: activeTrigger,
    atTab,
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
        }
      : null;

  return {
    highlightIdx: clampedIdx,
    setHighlightIdx,
    dismissTrigger: () => setDismissedText(draft),
    activeTrigger,
    entries,
    popoverProps,
  };
}
