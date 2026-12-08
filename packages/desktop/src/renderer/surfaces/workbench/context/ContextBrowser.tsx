import {
  VIEW_CONTEXT_CATEGORY_ORDER,
  type ViewContextBrowserItem,
  type ViewContextCategoryKey,
  type ViewContextInspection,
} from '@kiturone/kapibala-host/view-model';
import { useMemo, useState } from 'react';
import { useI18n } from '../../../i18n.js';
import { Badge, EmptyState, Icon, SearchField, Segmented } from '../../../ui/index.js';
import { ImageAttachmentGallery } from '../../thread/ImageAttachmentGallery.js';
import { CATEGORY_CHART_VARS, formatContextTokens } from './context-format.js';

/**
 * `ContextBrowser` 入参契约：
 * 承载第 5 卡「上下文内容浏览器」，支持「分类模式」（8 类折叠分组 + 工具 Schema 排序检索）
 * 与「DNA 模式」（按注入先后逆序平铺的时间流解剖），以及「全量 / 比前轮」增量筛选。
 */
export interface ContextBrowserProps {
  readonly inspection: ViewContextInspection;
}

function BrowserEntryRow({
  item,
  expanded,
  categoryText,
  showCategoryBadge,
  prunedText,
  onToggle,
}: {
  readonly item: ViewContextBrowserItem;
  readonly expanded: boolean;
  readonly categoryText: string;
  readonly showCategoryBadge: boolean;
  readonly prunedText: string;
  readonly onToggle: () => void;
}) {
  return (
    <li className="kpbl-context-entry">
      <button
        type="button"
        aria-expanded={expanded}
        className="kpbl-context-entry-btn kpbl-tabular"
        onClick={onToggle}
      >
        <span className="inline-flex min-w-0 flex-1 items-center gap-2">
          <Icon name={expanded ? 'caret-down' : 'caret-right'} size={12} />
          <span
            aria-hidden="true"
            className="kpbl-context-legend-swatch"
            style={{ backgroundColor: CATEGORY_CHART_VARS[item.category] }}
          />
          {showCategoryBadge ? (
            <Badge tone="neutral" className="kpbl-context-dna-cat">
              {categoryText}
            </Badge>
          ) : null}
          <span className="truncate font-medium" title={item.title}>
            {item.title}
          </span>
          {item.sourceTag ? <Badge tone="info">{item.sourceTag}</Badge> : null}
          {item.pruned ? <Badge tone="warning">{prunedText}</Badge> : null}
        </span>
        <span className="kpbl-context-entry-tokens">
          {formatContextTokens(item.tokens)} tok ({Math.round(item.shareRatio * 100)}%)
        </span>
      </button>
      {expanded && (item.preview || item.attachment) ? (
        <div>
          {item.attachment ? (
            <div className="kpbl-context-entry-media">
              <ImageAttachmentGallery images={[item.attachment]} compact />
            </div>
          ) : null}
          {item.preview ? <pre className="kpbl-context-entry-preview">{item.preview}</pre> : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * 上下文内容解剖浏览器（分类折叠分组 / DNA 逆序时间流 + 工具 Schema 体积排序）。
 */
export function ContextBrowser({ inspection }: ContextBrowserProps) {
  const { t } = useI18n();
  const [mode, setMode] = useState<'category' | 'dna'>('category');
  const [scope, setScope] = useState<'all' | 'latest'>('all');
  const [toolQuery, setToolQuery] = useState('');
  const [toolSort, setToolSort] = useState<'tokens' | 'name'>('tokens');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({ tools: true });
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});

  const categoryLabel = (key: ViewContextCategoryKey) => t(`context.cat.${key}` as const);

  const scopedItems = useMemo(
    () =>
      scope === 'latest'
        ? inspection.browserItems.filter((item) => Boolean(item.isNewInLatestTurn))
        : inspection.browserItems,
    [inspection.browserItems, scope],
  );

  const dnaItems = useMemo(
    () => [...scopedItems].sort((a, b) => b.sequence - a.sequence),
    [scopedItems],
  );

  const filteredTools = useMemo(() => {
    const keyword = toolQuery.trim().toLowerCase();
    const list = keyword
      ? inspection.toolSchemas.filter(
          (tool) =>
            tool.name.toLowerCase().includes(keyword) ||
            tool.source.toLowerCase().includes(keyword),
        )
      : [...inspection.toolSchemas];
    return list.sort((a, b) =>
      toolSort === 'tokens'
        ? b.tokens - a.tokens || a.name.localeCompare(b.name)
        : a.name.localeCompare(b.name),
    );
  }, [inspection.toolSchemas, toolQuery, toolSort]);

  const toggleGroup = (key: string) =>
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  const toggleItem = (id: string) => setExpandedItems((prev) => ({ ...prev, [id]: !prev[id] }));
  const hasVisibleBrowserContent =
    scopedItems.length > 0 ||
    (mode === 'category' && scope === 'all' && inspection.toolSchemas.length > 0);

  return (
    <section className="kpbl-context-card" aria-label={t('context.browserCardTitle')}>
      <header className="kpbl-context-card-header">
        <h3 className="kpbl-context-card-title">{t('context.browserCardTitle')}</h3>
        <div className="inline-flex flex-wrap items-center gap-2">
          <Segmented
            size="sm"
            aria-label={t('context.browserModeAria')}
            value={mode}
            onValueChange={setMode}
            options={[
              { value: 'category', label: t('context.browserModeCategory') },
              { value: 'dna', label: t('context.browserModeDna') },
            ]}
          />
          <Segmented
            size="sm"
            aria-label={t('context.browserScopeAria')}
            value={scope}
            onValueChange={setScope}
            options={[
              { value: 'all', label: t('context.browserScopeAll') },
              { value: 'latest', label: t('context.browserScopeLatest') },
            ]}
          />
        </div>
      </header>

      {!hasVisibleBrowserContent ? (
        <EmptyState icon="magnifying-glass" title={t('context.browserEmpty')} />
      ) : mode === 'dna' ? (
        <ul className="kpbl-context-entry-list">
          {dnaItems.map((item) => (
            <BrowserEntryRow
              key={item.id}
              item={item}
              expanded={Boolean(expandedItems[item.id])}
              categoryText={categoryLabel(item.category)}
              showCategoryBadge={true}
              prunedText={t('context.prunedBadge')}
              onToggle={() => toggleItem(item.id)}
            />
          ))}
        </ul>
      ) : (
        <div className="kpbl-context-groups">
          {VIEW_CONTEXT_CATEGORY_ORDER.map((catKey) => {
            const catSummary = inspection.categories.find((c) => c.key === catKey);
            const itemsInCat = scopedItems.filter((item) => item.category === catKey);
            const hasToolsPanel =
              catKey === 'tools' && inspection.toolSchemas.length > 0 && scope === 'all';
            if (itemsInCat.length === 0 && !hasToolsPanel) return null;
            const isOpen = Boolean(expandedGroups[catKey]);
            return (
              <div key={catKey} className="kpbl-context-group">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  className="kpbl-context-group-header kpbl-tabular"
                  onClick={() => toggleGroup(catKey)}
                >
                  <span className="inline-flex items-center gap-2">
                    <Icon name={isOpen ? 'caret-down' : 'caret-right'} size={12} />
                    <span
                      aria-hidden="true"
                      className="kpbl-context-legend-swatch"
                      style={{ backgroundColor: CATEGORY_CHART_VARS[catKey] }}
                    />
                    <span className="font-medium">{categoryLabel(catKey)}</span>
                    <Badge tone="neutral">
                      {hasToolsPanel ? inspection.toolSchemas.length : itemsInCat.length}
                    </Badge>
                  </span>
                  <span>
                    {formatContextTokens(catSummary?.tokens ?? 0)} tok (
                    {Math.round((catSummary?.ratio ?? 0) * 100)}%)
                  </span>
                </button>

                {isOpen ? (
                  <div className="kpbl-context-group-body">
                    {hasToolsPanel ? (
                      <div className="kpbl-context-tools-panel">
                        <div className="kpbl-context-tools-toolbar">
                          <SearchField
                            aria-label={t('context.toolSearchAria')}
                            placeholder={t('context.toolSearchPlaceholder')}
                            value={toolQuery}
                            onChange={(e) => setToolQuery(e.target.value)}
                            onClear={() => setToolQuery('')}
                          />
                          <Segmented
                            size="sm"
                            aria-label={t('context.toolSortAria')}
                            value={toolSort}
                            onValueChange={setToolSort}
                            options={[
                              { value: 'tokens', label: t('context.toolSortTokens') },
                              { value: 'name', label: t('context.toolSortName') },
                            ]}
                          />
                        </div>
                        {filteredTools.length === 0 ? (
                          <p className="kpbl-context-muted-hint">{t('context.browserEmpty')}</p>
                        ) : (
                          <ul className="kpbl-context-entry-list kpbl-tabular">
                            {filteredTools.map((tool) => (
                              <li key={tool.name} className="kpbl-context-tool-row">
                                <span className="inline-flex min-w-0 items-center gap-2">
                                  <span className="truncate font-mono text-xs" title={tool.name}>
                                    {tool.name}
                                  </span>
                                  <Badge tone={tool.source === 'builtin' ? 'neutral' : 'info'}>
                                    {tool.source}
                                  </Badge>
                                </span>
                                <span className="kpbl-context-entry-tokens">
                                  {formatContextTokens(tool.tokens)} tok
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ) : (
                      <ul className="kpbl-context-entry-list">
                        {itemsInCat.map((item) => (
                          <BrowserEntryRow
                            key={item.id}
                            item={item}
                            expanded={Boolean(expandedItems[item.id])}
                            categoryText={categoryLabel(item.category)}
                            showCategoryBadge={false}
                            prunedText={t('context.prunedBadge')}
                            onToggle={() => toggleItem(item.id)}
                          />
                        ))}
                      </ul>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
