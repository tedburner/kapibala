import { useEffect, useRef } from 'react';
import {
  type SendShortcutPreference,
  shouldSubmitComposerKey,
} from '../../../shared/i18n/index.js';
import { useI18n } from '../../i18n.js';
import { Badge, Icon } from '../../ui/index.js';
import type { AtReferenceTab, ComposerCompletionEntry } from './composer-completion.js';

export {
  type AgentCatalogOption,
  type AtReferenceTab,
  type ComposerCompletionCatalogProps,
  type ComposerCompletionEntry,
  type ReferenceMessageHit,
  type ReferenceSessionCandidate,
  type SkillCatalogOption,
  type SlashCommandOption,
  buildCompletionEntries,
  resolveActiveTrigger,
  useCompletionPopoverState,
} from './composer-completion.js';

/** `ReferencePopover` 入参契约（017 §6.4.3 & 018 §5.3 R3.3）。 */
export interface ReferencePopoverProps {
  readonly mode: 'slash' | 'at';
  readonly atTab: AtReferenceTab;
  readonly entries: readonly ComposerCompletionEntry[];
  readonly activeIndex: number;
  readonly filesTruncated?: boolean;
  readonly skillsInstalled?: boolean;
  readonly skillsEmptyUnfiltered?: boolean;
  readonly loadingReferences?: boolean;
  readonly loadingAgents?: boolean;
  readonly onAtTabChange: (tab: AtReferenceTab) => void;
  readonly onAcceptIndex: (index: number) => void;
}

const AT_TABS: readonly {
  readonly id: AtReferenceTab;
  readonly icon: 'file-code' | 'file-text' | 'cpu';
  readonly labelKey: 'refPop.tabFiles' | 'refPop.tabSessions' | 'refPop.tabAgents';
}[] = [
  { id: 'files', icon: 'file-code', labelKey: 'refPop.tabFiles' },
  { id: 'sessions', icon: 'file-text', labelKey: 'refPop.tabSessions' },
  { id: 'agents', icon: 'cpu', labelKey: 'refPop.tabAgents' },
];

/** `/` 斜杠命令补全与 `@` 三模文件/会话/自定义代理引用浮层（`ReferencePopover`）。 */
export function ReferencePopover(props: ReferencePopoverProps) {
  const { t } = useI18n();
  const { mode, atTab, entries, activeIndex, onAtTabChange, onAcceptIndex } = props;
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

  return (
    <section className="kpbl-completion-popover" aria-label={t('refPop.atAria')}>
      <div className="kpbl-picker-head flex items-center justify-between gap-2">
        <div className="kpbl-segmented">
          {AT_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={atTab === tab.id}
              className="kpbl-segmented-item"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onAtTabChange(tab.id)}
            >
              <Icon name={tab.icon} size={13} />
              <span>{t(tab.labelKey)}</span>
            </button>
          ))}
        </div>
        <Badge>{t('refPop.atBadge')}</Badge>
      </div>

      <div ref={listRef} className="kpbl-completion-list">
        {atTab === 'files' ? (
          <>
            {props.filesTruncated ? (
              <p className="kpbl-field-hint px-2 py-0.5">{t('refPop.filesTruncated')}</p>
            ) : null}
            {entries.length === 0 ? (
              <p className="kpbl-field-hint px-2 py-1.5">
                {props.filesTruncated ? t('refPop.filesEmptyTruncated') : t('refPop.filesEmpty')}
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
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.label}</span>
                </button>
              ))
            )}
          </>
        ) : atTab === 'agents' ? (
          props.loadingAgents ? (
            <p className="kpbl-field-hint px-2 py-2">{t('refPop.agentsLoading')}</p>
          ) : entries.length === 0 ? (
            <p className="kpbl-field-hint px-2 py-1.5">{t('refPop.agentsEmpty')}</p>
          ) : (
            entries.map((entry, idx) =>
              entry.kind === 'agent' ? (
                <button
                  key={entry.key}
                  type="button"
                  aria-label={entry.label}
                  data-highlighted={idx === activeIndex ? 'true' : undefined}
                  className="kpbl-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onAcceptIndex(idx)}
                >
                  <span className="w-40 shrink-0 truncate font-mono text-xs">{entry.label}</span>
                  <span
                    className="min-w-0 flex-1 truncate text-left text-xs opacity-75"
                    title={entry.detail}
                  >
                    {entry.detail}
                  </span>
                </button>
              ) : null,
            )
          )
        ) : props.loadingReferences ? (
          <p className="kpbl-field-hint px-2 py-2">{t('refPop.sessionsLoading')}</p>
        ) : entries.length === 0 ? (
          <p className="kpbl-field-hint px-2 py-1.5">{t('refPop.sessionsEmpty')}</p>
        ) : (
          entries.map((entry, idx) =>
            entry.kind === 'session_ref' ? (
              <button
                key={entry.key}
                type="button"
                data-highlighted={idx === activeIndex ? 'true' : undefined}
                className="kpbl-option"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onAcceptIndex(idx)}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium">{entry.label}</span>
                  <span className="truncate text-xs opacity-75">{entry.detail}</span>
                </span>
              </button>
            ) : null,
          )
        )}
      </div>
    </section>
  );
}

/** 补全弹层打开时对键盘事件的纯函数动作裁决。 */
export type PopoverKeyAction = 'none' | 'prev' | 'next' | 'accept' | 'submit' | 'dismiss';

/**
 * 判定补全弹层激活期按键意图：
 * - `Shift+Enter` 恒返回 `none`，保证任何候选状态下都可正常换行；
 * - `Tab`（无修饰键）接受当前高亮候选，`Escape` 关闭弹层；
 * - 完全匹配的斜杠命令/技能仅在符合 `sendShortcut` 时返回 `submit`，避免绕过用户发送快捷键设置。
 */
export function resolvePopoverKeyAction(params: {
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
  if (params.entryCount <= 0) return 'none';
  if (params.key === 'ArrowDown') return 'next';
  if (params.key === 'ArrowUp') return 'prev';
  if (
    params.key === 'Tab' &&
    !params.shiftKey &&
    !params.metaKey &&
    !params.ctrlKey &&
    !params.altKey
  ) {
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
