import { useI18n } from '../../i18n.js';
import type { WorkbenchPanelKind } from '../../stores/index.js';
import { Icon, Kbd } from '../../ui/index.js';
import { WORKBENCH_CATALOG, workbenchShortcutLabel } from './workbench-catalog.js';

/** 起始页入参：点击任一目录项即等价于从 `+` 菜单打开对应面板。 */
export interface WorkbenchStartPageProps {
  readonly onSelect: (kind: WorkbenchPanelKind) => void;
}

/**
 * 工作台起始页：无工具标签激活时的空白态，用与 `+` 菜单同源的目录
 * 提供「打开文件 / 查看变更 / 新建终端 / 聚焦上下文 / 会话诊断」五个入口。
 */
export function WorkbenchStartPage({ onSelect }: WorkbenchStartPageProps) {
  const { t } = useI18n();
  return (
    <section aria-label={t('workbench.startTitle')} className="kpbl-wb-start">
      <div className="kpbl-wb-start-head">
        <h2 className="kpbl-wb-start-title">{t('workbench.startTitle')}</h2>
        <p className="kpbl-wb-start-desc">{t('workbench.startDesc')}</p>
      </div>
      <div className="kpbl-wb-start-list">
        {WORKBENCH_CATALOG.map((entry) => (
          <button
            key={entry.kind}
            type="button"
            className="kpbl-wb-start-item"
            onClick={() => onSelect(entry.kind)}
          >
            <span className="kpbl-wb-start-icon">
              <Icon name={entry.icon} size={16} />
            </span>
            <span className="kpbl-wb-start-copy">
              <span className="kpbl-wb-start-label">{t(entry.labelKey)}</span>
              <span className="kpbl-wb-start-item-desc">{t(entry.descriptionKey)}</span>
            </span>
            <Kbd>{workbenchShortcutLabel(entry.kind)}</Kbd>
          </button>
        ))}
      </div>
    </section>
  );
}
