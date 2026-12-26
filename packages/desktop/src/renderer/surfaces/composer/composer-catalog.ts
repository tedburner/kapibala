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

/**
 * 统一 Agent 候选目录项（合并自定义代理、原生模型 Profile 与外部运行时，027 §1.4）：
 * 通过 `kind + id` 消除同名歧义，并暴露 `restrictedReview` 无工具受限审查可用性。
 */
export interface AgentCatalogOption {
  readonly id?: string;
  readonly name: string;
  readonly description: string;
  readonly kind?: 'native' | 'custom_agent' | 'external';
  readonly mode?: 'subagent' | 'primary' | 'all';
  readonly role?: string;
  readonly restrictedReview?: boolean;
  readonly restrictedReviewReason?: string;
  readonly programmaticDispatch?: boolean;
}

/** 可引用历史会话候选（支持跨项目来源标识与快照截止锚点）。 */
export interface ReferenceSessionCandidate {
  readonly sessionId: string;
  readonly title: string;
  readonly lastActivityAt: number;
  readonly messageCount: number;
  readonly isDelegation?: boolean;
  readonly sourceProjectKey?: string;
  readonly projectName?: string;
  readonly isCurrentProject?: boolean;
  readonly branchId?: string;
  readonly untilRecordId?: string;
}

/** 历史消息全文检索命中项（支持跨项目来源标识）。 */
export interface ReferenceMessageHit {
  readonly sessionId: string;
  readonly title: string;
  readonly recordId: string;
  readonly branchId: string;
  readonly role: 'user' | 'assistant' | 'branch_summary';
  readonly snippet: string;
  readonly timestamp: number;
  readonly sourceProjectKey?: string;
  readonly projectName?: string;
  readonly isCurrentProject?: boolean;
}

/** `@` 综合补全弹层顶部分类标签（默认 `all` 综合结果，支持 `ArrowLeft/Right` 键盘切换）。 */
export type AtReferenceTab = 'all' | 'files' | 'sessions' | 'skills' | 'agents';

/** `@` 分类标签固定顺序（用于纯键盘左右循环切换）。 */
export const AT_REFERENCE_TAB_ORDER: readonly AtReferenceTab[] = [
  'all',
  'files',
  'sessions',
  'skills',
  'agents',
] as const;

/** 会话引用范围筛选：`trusted` 检索全部已授权项目，`current` 仅限当前项目。 */
export type ReferenceScopeFilter = 'trusted' | 'current';

/** 统一键盘与鼠标可选补全扁平项。 */
export type ComposerCompletionEntry =
  | {
      readonly kind: 'command' | 'skill';
      readonly key: string;
      readonly label: string;
      readonly detail: string;
      readonly insertText: string;
      readonly skillName?: string;
    }
  | {
      readonly kind: 'file';
      readonly key: string;
      readonly label: string;
      readonly insertText: string;
      readonly chip: ReferenceChip;
    }
  | {
      readonly kind: 'agent';
      readonly key: string;
      readonly label: string;
      readonly detail: string;
      readonly agentId: string;
      readonly agentName: string;
      readonly agentKind: 'native' | 'custom_agent' | 'external';
      readonly role?: string;
      readonly restrictedReview?: boolean;
      readonly restrictedReviewReason?: string;
    }
  | {
      readonly kind: 'session_ref';
      readonly key: string;
      readonly label: string;
      readonly detail: string;
      readonly projectName?: string;
      readonly isCrossProject?: boolean;
      readonly chip: ReferenceChip;
    };

/**
 * 纯键盘左右切换 `@` 补全分类标签（循环步进，不依赖 DOM 状态）。
 */
export function stepAtReferenceTab(current: AtReferenceTab, delta: -1 | 1): AtReferenceTab {
  const idx = AT_REFERENCE_TAB_ORDER.indexOf(current);
  const safeIdx = idx < 0 ? 0 : idx;
  return AT_REFERENCE_TAB_ORDER[
    (safeIdx + delta + AT_REFERENCE_TAB_ORDER.length) % AT_REFERENCE_TAB_ORDER.length
  ]!;
}

/**
 * 对历史会话标题做惰性转义，防止标题内的 `@` / `/` 在二次展示或回填时误触发补全解析。
 */
export function escapeInertReferenceTitle(title: string): string {
  return title.replaceAll('@', '＠').replaceAll('\n', ' ').trim();
}

function toSlashSkillEntry(s: SkillCatalogOption): ComposerCompletionEntry {
  return {
    kind: 'skill',
    key: `skill:${s.name}`,
    label: `/skill ${s.name}`,
    detail: s.description,
    insertText: `/skill ${s.name} `,
    skillName: s.name,
  };
}

function toAtSkillEntry(s: SkillCatalogOption): ComposerCompletionEntry {
  return {
    kind: 'skill',
    key: `at-skill:${s.name}`,
    label: `@${s.name}`,
    detail: s.description,
    insertText: `/skill ${s.name} `,
    skillName: s.name,
  };
}

function buildFileEntries(files: readonly string[], query: string, limit: number) {
  return rankFileMatches(files, query.toLowerCase(), limit).map((item) => {
    const cleanPath = item.label;
    return {
      kind: 'file' as const,
      key: `file:${cleanPath}`,
      label: cleanPath,
      insertText: item.insert,
      chip: {
        id: `file:${cleanPath}`,
        kind: 'file' as const,
        label: cleanPath,
        target: cleanPath,
      },
    };
  });
}

function buildAgentEntries(agents: readonly AgentCatalogOption[], query: string, limit: number) {
  const q = query.trim().toLowerCase();
  return agents
    .filter(
      (agent) =>
        !q ||
        agent.name.toLowerCase().includes(q) ||
        agent.description.toLowerCase().includes(q) ||
        (agent.id ?? '').toLowerCase().includes(q),
    )
    .slice(0, limit)
    .map((agent) => {
      const agentKind = agent.kind ?? 'custom_agent';
      const agentId = agent.id ?? agent.name;
      return {
        kind: 'agent' as const,
        key: `agent:${agentKind}:${agentId}`,
        label: `@${agent.name}`,
        detail: agent.description || agent.role || agentKind,
        agentId,
        agentName: agent.name,
        agentKind,
        ...(agent.role ? { role: agent.role } : {}),
        ...(agent.restrictedReview !== undefined
          ? { restrictedReview: agent.restrictedReview }
          : {}),
        ...(agent.restrictedReviewReason
          ? { restrictedReviewReason: agent.restrictedReviewReason }
          : {}),
      };
    });
}

/**
 * 构建会话与消息引用候选：
 * - 空查询仅展示当前项目最近活跃会话；
 * - 输入关键词后按当前项目优先置顶，跨项目条目附带 `projectName` 徽标且**严禁预渲染正文 snippet**；
 * - 选定后冻结 `sourceProjectKey + branchId + untilRecordId`。
 */
function buildSessionEntries(params: {
  readonly sessionCandidates: readonly ReferenceSessionCandidate[];
  readonly messageHits: readonly ReferenceMessageHit[];
  readonly query: string;
  readonly scopeFilter: ReferenceScopeFilter;
  readonly limit: number;
}): ComposerCompletionEntry[] {
  const { sessionCandidates, messageHits, query, scopeFilter, limit } = params;
  const q = query.trim().toLowerCase();

  const filteredCandidates = sessionCandidates.filter((c) => {
    const isCurrent = c.isCurrentProject !== false;
    if (scopeFilter === 'current' && !isCurrent) return false;
    if (!q) return isCurrent;
    return (
      c.title.toLowerCase().includes(q) ||
      (c.projectName ?? '').toLowerCase().includes(q) ||
      c.sessionId.toLowerCase().includes(q)
    );
  });

  // 当前项目置顶，其余按最近活跃时间降序排列。
  const sortedCandidates = [...filteredCandidates].sort((a, b) => {
    const aCur = a.isCurrentProject !== false ? 0 : 1;
    const bCur = b.isCurrentProject !== false ? 0 : 1;
    if (aCur !== bCur) return aCur - bCur;
    return b.lastActivityAt - a.lastActivityAt;
  });

  const seenSessionIds = new Set<string>();
  const sessItems: ComposerCompletionEntry[] = [];
  for (const c of sortedCandidates.slice(0, limit)) {
    seenSessionIds.add(`${c.sourceProjectKey ?? 'current'}:${c.sessionId}`);
    const isCross = c.isCurrentProject === false;
    const safeTitle = escapeInertReferenceTitle(c.title || `会话 ${c.sessionId.slice(0, 8)}`);
    const detailParts = [
      c.isDelegation ? '↳ 委派' : '',
      isCross && c.projectName ? c.projectName : '',
      `${c.messageCount} 条消息`,
    ].filter(Boolean);
    sessItems.push({
      kind: 'session_ref',
      key: `ref-sess:${c.sourceProjectKey ?? 'cur'}:${c.sessionId}`,
      label: safeTitle,
      detail: detailParts.join(' · '),
      ...(c.projectName ? { projectName: c.projectName } : {}),
      ...(isCross ? { isCrossProject: true } : {}),
      chip: {
        id: `session:${c.sourceProjectKey ?? 'cur'}:${c.sessionId}`,
        kind: 'session',
        label: safeTitle,
        target: c.sessionId,
        ...(c.sourceProjectKey ? { sourceProjectKey: c.sourceProjectKey } : {}),
        ...(c.projectName ? { projectName: c.projectName } : {}),
        ...(c.branchId ? { branchId: c.branchId } : {}),
        ...(c.untilRecordId ? { untilRecordId: c.untilRecordId } : {}),
      },
    });
  }

  if (!q) return sessItems;

  // 正文命中按会话聚合，跨项目结果隐藏 snippet（隐私最小披露原则，027 §2.2）。
  const hitItems: ComposerCompletionEntry[] = [];
  const sortedHits = [...messageHits]
    .filter((h) => scopeFilter !== 'current' || h.isCurrentProject !== false)
    .sort((a, b) => {
      const aCur = a.isCurrentProject !== false ? 0 : 1;
      const bCur = b.isCurrentProject !== false ? 0 : 1;
      if (aCur !== bCur) return aCur - bCur;
      return b.timestamp - a.timestamp;
    });

  for (const hit of sortedHits) {
    if (hitItems.length >= limit) break;
    const dedupKey = `${hit.sourceProjectKey ?? 'current'}:${hit.sessionId}`;
    const isCross = hit.isCurrentProject === false;
    if (isCross && seenSessionIds.has(dedupKey)) continue;
    seenSessionIds.add(dedupKey);
    const safeTitle = escapeInertReferenceTitle(hit.title || '会话');
    hitItems.push({
      kind: 'session_ref',
      key: `ref-hit:${hit.sourceProjectKey ?? 'cur'}:${hit.sessionId}:${hit.recordId}`,
      label: isCross ? safeTitle : `${safeTitle} · ${hit.role === 'user' ? '提问' : '回复'}`,
      detail: isCross
        ? hit.projectName
          ? `${hit.projectName} · 命中内容`
          : '跨项目命中'
        : hit.snippet,
      ...(hit.projectName ? { projectName: hit.projectName } : {}),
      ...(isCross ? { isCrossProject: true } : {}),
      chip: {
        id: `record:${hit.sourceProjectKey ?? 'cur'}:${hit.sessionId}:${hit.recordId}`,
        kind: 'session',
        label: `${safeTitle} #${hit.recordId.slice(0, 6)}`,
        target: `${hit.sessionId}#${hit.recordId}@${hit.branchId}`,
        ...(!isCross ? { preview: hit.snippet } : {}),
        ...(hit.sourceProjectKey ? { sourceProjectKey: hit.sourceProjectKey } : {}),
        ...(hit.projectName ? { projectName: hit.projectName } : {}),
        branchId: hit.branchId,
        untilRecordId: hit.recordId,
      },
    });
  }

  return [...sessItems, ...hitItems].slice(0, limit * 2);
}

/**
 * 综合补全聚合入口（027 §1.2 / §2.2）：
 * - `/` 触发器：保序输出命令与技能；
 * - `@` 触发器：默认 `all` 聚合文件/会话/技能/Agent，支持按分类 Tab 聚焦与「仅当前项目」筛选。
 */
export function buildUnifiedCompletionEntries(params: {
  readonly trigger:
    | { readonly mode: 'slash'; readonly query: string; readonly skillNameOnly: boolean }
    | { readonly mode: 'at'; readonly atIndex: number; readonly query: string }
    | null;
  readonly atTab: AtReferenceTab;
  readonly scopeFilter?: ReferenceScopeFilter;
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
    scopeFilter = 'trusted',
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
        .map(toSlashSkillEntry);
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
      .map(toSlashSkillEntry);
    return [...cmds, ...sks];
  }

  const q = trigger.query.trim().toLowerCase();
  if (atTab === 'files') return buildFileEntries(files, trigger.query, 8);
  if (atTab === 'agents') return buildAgentEntries(agents, trigger.query, 8);
  if (atTab === 'skills') {
    return skills
      .filter(
        (s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
      )
      .slice(0, 8)
      .map(toAtSkillEntry);
  }
  if (atTab === 'sessions') {
    return buildSessionEntries({
      sessionCandidates,
      messageHits,
      query: trigger.query,
      scopeFilter,
      limit: 6,
    });
  }

  // `all` 综合结果：按文件、会话、技能、Agent 分组混合，单项上限防止挤占首屏。
  const fileEntries = buildFileEntries(files, trigger.query, 4);
  const sessionEntries = buildSessionEntries({
    sessionCandidates,
    messageHits,
    query: trigger.query,
    scopeFilter,
    limit: 3,
  }).slice(0, 4);
  const skillEntries = skills
    .filter(
      (s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    )
    .slice(0, 3)
    .map(toAtSkillEntry);
  const agentEntries = buildAgentEntries(agents, trigger.query, 4);

  return [...fileEntries, ...sessionEntries, ...skillEntries, ...agentEntries];
}
