import { useEffect, useRef } from 'react';
import {
  type SendShortcutPreference,
  shouldSubmitComposerKey,
} from '../../../shared/i18n/index.js';
import { useI18n } from '../../i18n.js';
import { Badge, Icon, type IconName } from '../../ui/index.js';
import type {
  AtReferenceTab,
  ComposerCompletionEntry,
  ReferenceScopeFilter,
} from './composer-completion.js';

export {
  AT_REFERENCE_TAB_ORDER,
  type AgentCatalogOption,
  type AtReferenceTab,
  type ComposerCompletionCatalogProps,
  type ComposerCompletionEntry,
  type ReferenceMessageHit,
  type ReferenceScopeFilter,
  type ReferenceSessionCandidate,
  type SkillCatalogOption,
  type SlashCommandOption,
  buildCompletionEntries,
  buildUnifiedCompletionEntries,
  escapeInertReferenceTitle,
  resolveActiveTrigger,
  stepAtReferenceTab,
  useCompletionPopoverState,
} from './composer-completion.js';

/** `ReferencePopover` 入参契约（017 §6.4.3 & 027 §1.2/§2.2）。 */
export interface ReferencePopoverProps {
  readonly mode: 'slash' | 'at';
  readonly atTab: AtReferenceTab;
  readonly scopeFilter?: ReferenceScopeFilter;
  readonly entries: readonly ComposerCompletionEntry[];
  readonly activeIndex: number;
  readonly filesTruncated?: boolean;
  readonly skillsInstalled?: boolean;
  readonly skillsEmptyUnfiltered?: boolean;
  readonly loadingReferences?: boolean;
  readonly loadingAgents?: boolean;
  readonly onAtTabChange: (tab: AtReferenceTab) => void;
  readonly onScopeFilterChange?: (next: ReferenceScopeFilter) => void;
  readonly onAcceptIndex: (index: number) => void;
}

const AT_TABS: readonly {
  readonly id: AtReferenceTab;
  readonly icon: IconName;
  readonly labelZh: string;
  readonly labelEn: string;
}[] = [
  { id: 'all', icon: 'squares-four', labelZh: '综合', labelEn: 'All' },
  { id: 'files', icon: 'file-code', labelZh: '文件', labelEn: 'Files' },
  { id: 'sessions', icon: 'file-text', labelZh: '会话', labelEn: 'Sessions' },
  { id: 'skills', icon: 'sparkle', labelZh: '技能', labelEn: 'Skills' },
  { id: 'agents', icon: 'cpu', labelZh: 'Agent', labelEn: 'Agents' },
];

function entryKindBadge(entry: ComposerCompletionEntry, isEn: boolean): string {
  switch (entry.kind) {
    case 'file':
      return isEn ? 'File' : '文件';
    case 'session_ref':
      return entry.isCrossProject && entry.projectName
        ? entry.projectName
        : isEn
          ? 'Session'
          : '会话';
    case 'skill':
      return isEn ? 'Skill' : '技能';
    case 'agent':
      return entry.restrictedReview ? (isEn ? 'Reviewer' : '可审查') : 'Agent';
    default:
      return '';
  }
}

/** `/` 斜杠命令补全与 `@` 综合多模引用浮层（支持 `ArrowLeft/Right` 纯键盘切换分类与跨项目筛选）。 */
export function ReferencePopover(props: ReferencePopoverProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const {
    mode,
    atTab,
    scopeFilter = 'trusted',
    entries,
    activeIndex,
    onAtTabChange,
    onScopeFilterChange,
    onAcceptIndex,
  } = props;
  const listRef = useRef<HTMLDivElement>(null);
  const activeKey = entries[activeIndex]?.key;
  useEffect(() => {
    if (!activeKey || props.loadingReferences || props.loadingAgents) return;
    const options = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
    listRef.current?.querySelector('[data-highlighted="true"]')?.scrollIntoView(options);
  }, [activeKey, props.loadingAgents, props.loadingReferences]);

  if (mode === 'slash') {
    const cmds = entries.flatMap((entry, idx) =>
      entry.kind === 'command' ? [{ entry, idx }] : [],
    );
    const sks = entries.flatMap((entry, idx) => (entry.kind === 'skill' ? [{ entry, idx }] : []));
    return (
      <section className="kpbl-completion-popover" aria-label={t('refPop.slashAria')}>
        {entries.length === 0 && !props.skillsEmptyUnfiltered ? (
          <p className="kpbl-field-hint px-2 py-1.5">{t('refPop.slashEmpty')}</p>
        ) : (
          <>
            <div ref={listRef} className="kpbl-completion-list">
              {(
                [
                  [t('refPop.groupCommands'), cmds],
                  [t('refPop.groupSkills'), sks],
                ] as const
              ).map(([title, items]) =>
                items.length === 0 ? null : (
                  <div key={title}>
                    <div className="kpbl-option-group">
                      {title}（{items.length}）
                    </div>
                    {items.map(({ entry, idx }) => (
                      <button
                        key={entry.key}
                        type="button"
                        data-highlighted={idx === activeIndex ? 'true' : undefined}
                        className="kpbl-option"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onAcceptIndex(idx)}
                      >
                        <span className="w-40 shrink-0 truncate font-mono text-xs">
                          {entry.label}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-left text-xs opacity-75"
                          title={entry.detail}
                        >
                          {entry.detail}
                        </span>
                      </button>
                    ))}
                  </div>
                ),
              )}
              {props.skillsEmptyUnfiltered ? (
                <p className="kpbl-field-hint px-2 py-1">
                  {props.skillsInstalled
                    ? t('refPop.skillsDisabledHint')
                    : t('refPop.skillsMissingHint')}
                </p>
              ) : null}
            </div>
            <p className="kpbl-field-hint kpbl-completion-footer px-2 pt-1">
              {t('refPop.footerHint')}
            </p>
          </>
        )}
      </section>
    );
  }

  const showScopeToggle = (atTab === 'all' || atTab === 'sessions') && Boolean(onScopeFilterChange);
  const isLoading =
    (atTab === 'sessions' && props.loadingReferences) ||
    (atTab === 'agents' && props.loadingAgents);

  return (
    <section className="kpbl-completion-popover" aria-label={t('refPop.atAria')}>
      <div className="kpbl-picker-head flex flex-wrap items-center justify-between gap-2">
        <div
          className="kpbl-segmented"
          role="tablist"
          aria-label={isEn ? 'Mention categories' : '引用分类'}
        >
          {AT_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={atTab === tab.id}
              aria-pressed={atTab === tab.id}
              className="kpbl-segmented-item"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onAtTabChange(tab.id)}
            >
              <Icon name={tab.icon} size={13} />
              <span>{isEn ? tab.labelEn : tab.labelZh}</span>
            </button>
          ))}
        </div>

        <div className="inline-flex items-center gap-1.5">
          {showScopeToggle ? (
            <button
              type="button"
              className="kpbl-segmented-item text-xs"
              aria-pressed={scopeFilter === 'current'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() =>
                onScopeFilterChange?.(scopeFilter === 'current' ? 'trusted' : 'current')
              }
            >
              {isEn ? 'Current project only' : '仅当前项目'}
            </button>
          ) : null}
          <Badge>{isEn ? '←/→ Tabs' : '←/→ 切分类'}</Badge>
        </div>
      </div>

      <div ref={listRef} className="kpbl-completion-list">
        {(atTab === 'files' || atTab === 'all') && props.filesTruncated ? (
          <p className="kpbl-field-hint px-2 py-0.5">{t('refPop.filesTruncated')}</p>
        ) : null}

        {isLoading ? (
          <p className="kpbl-field-hint px-2 py-2">
            {atTab === 'agents' ? t('refPop.agentsLoading') : t('refPop.sessionsLoading')}
          </p>
        ) : entries.length === 0 ? (
          <p className="kpbl-field-hint px-2 py-1.5">
            {atTab === 'files'
              ? props.filesTruncated
                ? t('refPop.filesEmptyTruncated')
                : t('refPop.filesEmpty')
              : atTab === 'agents'
                ? t('refPop.agentsEmpty')
                : atTab === 'sessions'
                  ? t('refPop.sessionsEmpty')
                  : isEn
                    ? 'No matching files, sessions, skills, or agents.'
                    : '未找到匹配的文件、会话、技能或 Agent。'}
          </p>
        ) : (
          entries.map((entry, idx) => (
            <button
              key={entry.key}
              type="button"
              aria-label={entry.label}
              data-highlighted={idx === activeIndex ? 'true' : undefined}
              className="kpbl-option"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onAcceptIndex(idx)}
            >
              <span className="flex min-w-0 flex-1 flex-col text-left">
                <span className="truncate font-mono text-xs font-medium">{entry.label}</span>
                {'detail' in entry && entry.detail ? (
                  <span className="truncate text-xs opacity-75" title={entry.detail}>
                    {entry.detail}
                  </span>
                ) : null}
              </span>
              <Badge
                tone={
                  entry.kind === 'session_ref' && entry.isCrossProject
                    ? 'warning'
                    : entry.kind === 'agent' && entry.restrictedReview
                      ? 'success'
                      : 'neutral'
                }
              >
                {entryKindBadge(entry, isEn)}
              </Badge>
            </button>
          ))
        )}
      </div>
    </section>
  );
}

/** 补全弹层打开时对键盘事件的纯函数动作裁决。 */
export type PopoverKeyAction =
  | 'none'
  | 'prev'
  | 'next'
  | 'tab_prev'
  | 'tab_next'
  | 'accept'
  | 'submit'
  | 'dismiss';

/**
 * 判定补全弹层激活期按键意图：
 * - `Shift+Enter` 恒返回 `none`，保证任何候选状态下都可正常换行；
 * - `@` 弹层中 `ArrowLeft/ArrowRight`（无修饰键）纯键盘切换分类标签；
 * - `Tab`（无修饰键）接受当前高亮候选，`Escape` 关闭弹层；
 * - 完全匹配的斜杠命令/技能仅在符合 `sendShortcut` 时返回 `submit`，避免绕过用户发送快捷键设置。
 */
export function resolvePopoverKeyAction(params: {
  readonly mode?: 'slash' | 'at';
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey?: boolean;
  readonly isComposing?: boolean;
  readonly entryCount: number;
  readonly highlighted?: {
    readonly kind: ComposerCompletionEntry['kind'];
    readonly insertText?: string;
  };
  readonly draft: string;
  readonly sendShortcut: SendShortcutPreference;
}): PopoverKeyAction {
  if (params.isComposing) return 'none';
  if (params.key === 'Escape') return 'dismiss';
  const noMod = !params.shiftKey && !params.metaKey && !params.ctrlKey && !params.altKey;
  if (params.mode === 'at' && noMod) {
    if (params.key === 'ArrowLeft') return 'tab_prev';
    if (params.key === 'ArrowRight') return 'tab_next';
  }
  if (params.entryCount <= 0) return 'none';
  if (params.key === 'ArrowDown') return 'next';
  if (params.key === 'ArrowUp') return 'prev';
  if (params.key === 'Tab' && noMod) {
    return 'accept';
  }
  if (params.key === 'Enter' && !params.shiftKey) {
    const cur = params.highlighted;
    const exactCmd =
      (cur?.kind === 'command' || cur?.kind === 'skill') &&
      typeof cur.insertText === 'string' &&
      cur.insertText.trim() === params.draft.trim();
    if (exactCmd) {
      return shouldSubmitComposerKey(
        {
          key: params.key,
          shiftKey: params.shiftKey,
          metaKey: params.metaKey,
          ctrlKey: params.ctrlKey,
          isComposing: false,
        },
        params.sendShortcut,
      )
        ? 'submit'
        : 'none';
    }
    if (!params.metaKey && !params.ctrlKey && !params.altKey) return 'accept';
  }
  return 'none';
}
