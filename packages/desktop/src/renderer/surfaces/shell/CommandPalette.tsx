import type { ViewExternalHarness } from '@kiturone/kapibala-host/view-model';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { rankCommandMatches } from '../../command-match.js';
import { useI18n } from '../../i18n.js';
import type { SettingsTabId, WorkspaceHierarchyNode } from '../../stores/index.js';
import { Badge, Icon, type IconName, Kbd, ModalDialog, SearchField } from '../../ui/index.js';
import { buildSettingsNavItems } from '../settings/settings-helpers.js';

/** 命令面板可执行候选条目。 */
export interface CommandPaletteActionItem {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly shortcut?: string;
  readonly icon: IconName;
  /** 固定动作复用图标控件；会话与外部代理的名称必须直接出现在行内。 */
  readonly compact?: boolean;
  readonly keywords?: string;
  /** 该条已由宿主检索命中（远程会话）；本地无匹配时保留并垫底，避免否定服务端结果。 */
  readonly prefiltered?: boolean;
  readonly onSelect: () => void;
}

/**
 * `CommandPalette` 入参契约（017 §6.8 & §7）：
 * 封装原生 `ModalDialog`（可访问名 `命令面板`，`closedBy="any"`）与命令搜索组合框，
 * 统一提供运行中/最近会话检索、快速新建外部代理会话、分栏切换与设置分组直达。
 */
export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly platform?: 'darwin' | 'win32' | 'linux';
  readonly recentSessions?: readonly WorkspaceHierarchyNode[];
  readonly enabledHarnesses?: readonly Pick<ViewExternalHarness, 'id' | 'name' | 'transport'>[];
  readonly canToggleWorkbench?: boolean;
  /** 查询宿主原生会话历史；近期外部会话由面板在本地匹配。 */
  readonly onSearchSessions?: (query: string) => Promise<readonly WorkspaceHierarchyNode[]>;
  readonly onSelectSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onLaunchExternalHarness?: (harnessId: string) => void;
  readonly onNewConversation?: () => void;
  readonly onOpenInbox?: () => void;
  readonly onOpenAutomations?: () => void;
  readonly onOpenInsights?: () => void;
  readonly onToggleRail?: () => void;
  readonly onToggleWorkbench?: () => void;
  readonly onOpenSettingsTab?: (tab: SettingsTabId) => void;
}

const SETTINGS_KEYWORDS: Readonly<Record<SettingsTabId, string>> = {
  general: 'general theme dark light language font size 常规 外观 主题 语言 字体 字号',
  providers: 'model provider api key 模型 密钥 服务商',
  routing: 'routing default 路由 默认模型',
  pool: 'pool failover balance models.dev vision bridge 额度池 余额 视觉桥',
  agents: 'agent subagent fork custom 自定义代理 子代理',
  skills: 'skills skill 技能 能力包',
  mcp: 'mcp server stdio http 工具服务',
  plugins: 'plugin plugins bundle agents 插件 插件包 扩展',
  external: 'external acp claude codex pi antigravity opencode 外部代理',
  memory: 'memory MEMORY.md 记忆',
  hooks: 'hooks lifecycle 钩子 生命周期',
  lsp: 'lsp diagnostics lint 代码诊断 类型检查',
  channels: 'feishu lark slack bot channel bridge 飞书 机器人 通道',
  permissions: 'permission approval trust 权限 审批 信任',
  privacy: 'privacy redact mask pii secret fail-closed 隐私 脱敏 占位符',
  archives: 'archive worktree 归档 恢复 查看 工作树',
  diagnostics: 'diagnostics logs 诊断 状态 日志',
  remote: 'remote access lan pairing invite device fingerprint 远程 访问 局域网 配对 邀请 设备',
};

/**
 * 全局 `⌘K` 命令面板：搜索框保持键盘焦点，上下方向键循环高亮，Enter 执行当前选项。
 */
export function CommandPalette({
  open,
  onOpenChange,
  platform = 'win32',
  recentSessions = [],
  enabledHarnesses = [],
  canToggleWorkbench = false,
  onSearchSessions,
  onSelectSession,
  onLaunchExternalHarness,
  onNewConversation,
  onOpenInbox,
  onOpenAutomations,
  onOpenInsights,
  onToggleRail,
  onToggleWorkbench,
  onOpenSettingsTab,
}: CommandPaletteProps) {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState('');
  const [activeItemId, setActiveItemId] = useState<string>();
  const [remoteResult, setRemoteResult] = useState<{
    query: string;
    items: readonly WorkspaceHierarchyNode[] | null;
  }>();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);
  const mod = platform === 'darwin' ? '⌘' : 'Ctrl+';
  const trimmedQuery = query.trim();
  const currentResult = remoteResult?.query === trimmedQuery ? remoteResult : undefined;
  const remoteSessions = currentResult?.items;

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveItemId(undefined);
      setRemoteResult(undefined);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !trimmedQuery || !onSearchSessions) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      void onSearchSessions(trimmedQuery)
        .then((items) => {
          if (!cancelled) setRemoteResult({ query: trimmedQuery, items });
        })
        .catch(() => {
          if (!cancelled) setRemoteResult({ query: trimmedQuery, items: null });
        });
    }, 80);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, trimmedQuery, onSearchSessions]);

  const allItems = useMemo<readonly CommandPaletteActionItem[]>(() => {
    const entries: CommandPaletteActionItem[] = [];
    const recent = recentSessions.slice(0, 12);
    const remoteKeys = new Set(remoteSessions?.map((session) => session.sessionKey));
    // 宿主只查原生历史；返回后仍须保留近期外部会话并继续按本地关键词过滤。
    const sessionSource = remoteSessions
      ? [
          ...remoteSessions,
          ...recent.filter(
            (session) => session.kind === 'external' && !remoteKeys.has(session.sessionKey),
          ),
        ]
      : recent;

    for (const session of sessionSource) {
      entries.push({
        id: `session:${session.sessionKey}`,
        group: t('palette.groupRecent'),
        label: session.title,
        subtitle: session.harnessLabel,
        badge: session.statusText,
        icon: session.kind === 'external' ? 'plugs-connected' : 'file-text',
        keywords: `${session.title} ${session.harnessLabel ?? ''} ${session.worktree?.branch ?? ''}`,
        prefiltered: remoteKeys.has(session.sessionKey),
        onSelect: () => onSelectSession?.(session),
      });
    }

    for (const harness of enabledHarnesses) {
      entries.push({
        id: `harness:${harness.id}`,
        group: t('palette.groupExternal'),
        label: locale === 'en' ? `New ${harness.name} Chat` : `新建 ${harness.name} 会话`,
        badge: harness.transport.toUpperCase(),
        icon: 'plugs-connected',
        keywords: `${harness.name} ${harness.transport} external 新建 代理`,
        onSelect: () => onLaunchExternalHarness?.(harness.id),
      });
    }

    if (onNewConversation) {
      entries.push({
        id: 'cmd:new-conversation',
        group: t('palette.groupActions'),
        label: t('rail.newChat'),
        shortcut: `${mod}N`,
        icon: 'plus',
        compact: true,
        keywords: 'new chat launchpad 新建对话 启动台',
        onSelect: onNewConversation,
      });
    }
    if (canToggleWorkbench && onToggleWorkbench) {
      entries.push({
        id: 'cmd:toggle-workbench',
        group: t('palette.groupActions'),
        label: t('header.toggleWorkbenchAria'),
        shortcut: `${mod}J`,
        icon: 'split-horizontal',
        compact: true,
        keywords: 'workbench split diff preview files terminal 工作台 分栏',
        onSelect: onToggleWorkbench,
      });
    }
    if (onOpenInbox) {
      entries.push({
        id: 'cmd:open-inbox',
        group: t('palette.groupActions'),
        label: locale === 'en' ? 'Inbox' : '待办收件箱',
        icon: 'archive',
        compact: true,
        keywords: 'inbox gtd triage waiting approval 收件箱 待办 分诊',
        onSelect: onOpenInbox,
      });
    }
    if (onOpenAutomations) {
      entries.push({
        id: 'cmd:open-automations',
        group: t('palette.groupActions'),
        label: t('rail.automationsLabel'),
        icon: 'alarm',
        compact: true,
        keywords: 'automations cron schedule tasks 自动化 定时任务 巡检',
        onSelect: onOpenAutomations,
      });
    }
    if (onOpenInsights) {
      entries.push({
        id: 'cmd:open-insights',
        group: t('palette.groupActions'),
        label: t('rail.insightsLabel'),
        icon: 'pulse',
        compact: true,
        keywords: 'insights stats usage cost tokens 洞察 统计 费用 用量',
        onSelect: onOpenInsights,
      });
    }
    if (onToggleRail) {
      entries.push({
        id: 'cmd:toggle-rail',
        group: t('palette.groupActions'),
        label: t('rail.toggle'),
        shortcut: `${mod}B`,
        icon: 'sidebar',
        compact: true,
        keywords: 'sidebar rail 侧栏 导航',
        onSelect: onToggleRail,
      });
    }

    if (onOpenSettingsTab) {
      for (const sec of buildSettingsNavItems(locale)) {
        entries.push({
          id: `settings:${sec.id}`,
          group: t('palette.groupSettings'),
          label: t('palette.gotoSettings', { label: sec.label }),
          shortcut: sec.id === 'general' ? `${mod},` : undefined,
          icon: sec.icon,
          compact: true,
          keywords: SETTINGS_KEYWORDS[sec.id],
          onSelect: () => onOpenSettingsTab(sec.id),
        });
      }
    }

    return entries;
  }, [
    canToggleWorkbench,
    enabledHarnesses,
    locale,
    mod,
    onLaunchExternalHarness,
    onNewConversation,
    onOpenInbox,
    onOpenAutomations,
    onOpenInsights,
    onOpenSettingsTab,
    onSelectSession,
    onToggleRail,
    onToggleWorkbench,
    recentSessions,
    remoteSessions,
    t,
  ]);

  const filteredItems = useMemo(() => rankCommandMatches(allItems, query), [allItems, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, CommandPaletteActionItem[]>();
    for (const item of filteredItems) {
      const list = map.get(item.group) ?? [];
      list.push(item);
      map.set(item.group, list);
    }
    return [...map.entries()];
  }, [filteredItems]);
  const orderedItems = useMemo(() => grouped.flatMap(([, items]) => items), [grouped]);
  const activeIndex = Math.max(
    0,
    orderedItems.findIndex((item) => item.id === activeItemId),
  );
  const activeItem = orderedItems[activeIndex];
  const activeOptionId = activeItem ? `${listId}-${activeItem.id}` : undefined;
  let emptyMessage = t('palette.empty');
  if (trimmedQuery && onSearchSessions && !currentResult) {
    emptyMessage = t('palette.searching');
  } else if (remoteSessions === null) {
    emptyMessage = t('palette.searchFailed');
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: 结果排序或选项改变后，将对应高亮滚入视口。
  useEffect(() => {
    if (!open || !activeOptionId) return;
    const options = { block: 'nearest', container: 'nearest' } as const;
    activeOptionRef.current?.scrollIntoView(options);
  }, [open, activeOptionId, orderedItems]);

  const executeItem = (item: CommandPaletteActionItem | undefined) => {
    if (!item) return;
    onOpenChange(false);
    item.onSelect();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || orderedItems.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveItemId(orderedItems[(activeIndex + 1) % orderedItems.length]?.id);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveItemId(
        orderedItems[(activeIndex - 1 + orderedItems.length) % orderedItems.length]?.id,
      );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      executeItem(activeItem);
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('palette.title')}
      closedBy="any"
      width="lg"
      initialFocusRef={inputRef}
      closeLabel={t('general.cancel')}
    >
      <SearchField
        ref={inputRef}
        role="combobox"
        aria-label={t('palette.searchAria')}
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={orderedItems.length > 0}
        aria-activedescendant={activeOptionId}
        placeholder={t('palette.searchPlaceholder')}
        value={query}
        onValueChange={(next) => {
          if (next.trim() !== trimmedQuery) setRemoteResult(undefined);
          setQuery(next);
          setActiveItemId(undefined);
        }}
        onKeyDown={handleKeyDown}
      />

      <div
        id={listId}
        // biome-ignore lint/a11y/useSemanticElements: 组合框列表包含会话名称、状态与动作图标，需要自定义选项承载富内容。
        role="listbox"
        tabIndex={-1}
        aria-label={locale === 'en' ? 'Command palette results' : '命令面板结果'}
        className={orderedItems.length ? 'kpbl-palette-results' : undefined}
        hidden={!orderedItems.length}
      >
        {grouped.map(([groupTitle, entries], groupIndex) => (
          <div
            key={groupTitle}
            // biome-ignore lint/a11y/useSemanticElements: 列表框按检索结果类型分组，分组不属于表单字段。
            role="group"
            aria-labelledby={`${listId}-group-${groupIndex}`}
            className="flex flex-col gap-1"
          >
            <div id={`${listId}-group-${groupIndex}`} className="kpbl-section-heading">
              <span>{groupTitle}</span>
            </div>
            <div className={entries[0]?.compact ? 'kpbl-palette-grid' : 'kpbl-palette-list'}>
              {entries.map((item) => {
                const highlighted = item.id === activeItem?.id;
                const accessibleName = [item.label, item.subtitle, item.badge, item.shortcut]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <button
                    key={item.id}
                    id={`${listId}-${item.id}`}
                    ref={highlighted ? activeOptionRef : undefined}
                    type="button"
                    // biome-ignore lint/a11y/useSemanticElements: 选项以按钮支持点击执行，键盘焦点由组合框维护。
                    role="option"
                    tabIndex={-1}
                    aria-label={accessibleName}
                    aria-selected={highlighted}
                    data-highlighted={highlighted ? 'true' : undefined}
                    className={item.compact ? 'kpbl-palette-tile' : 'kpbl-palette-row'}
                    onMouseEnter={() => setActiveItemId(item.id)}
                    onClick={() => executeItem(item)}
                  >
                    <Icon name={item.icon} size={16} />
                    {item.compact ? null : (
                      <>
                        <span className="kpbl-palette-row-label">
                          <span className="truncate">{item.label}</span>
                          {item.subtitle ? (
                            <span className="kpbl-palette-row-subtitle truncate">
                              {item.subtitle}
                            </span>
                          ) : null}
                        </span>
                        {item.badge ? <Badge>{item.badge}</Badge> : null}
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {orderedItems.length === 0 ? (
        <output
          className="block py-6 text-center text-xs"
          style={{ color: 'var(--kpbl-ink-subtle)' }}
        >
          {emptyMessage}
        </output>
      ) : null}
      {orderedItems.some((item) => item.compact) ? (
        <div className="kpbl-palette-selection" aria-hidden="true">
          {activeItem?.compact ? (
            <>
              <span className="truncate">{activeItem.label}</span>
              {activeItem.shortcut ? <Kbd>{activeItem.shortcut}</Kbd> : null}
            </>
          ) : null}
        </div>
      ) : null}
    </ModalDialog>
  );
}
