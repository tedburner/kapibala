import type { Output, Workspace } from '../../../shared/contracts.js';
import { type TimeFormatPreference, formatActivityTimestamp } from '../../../shared/i18n/index.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, SettingRow } from '../../ui/index.js';
import type { ArchivedWorkspaceGroup } from './ArchivesPage.js';

/** 按搜索关键词过滤各工作区下的已归档原生会话与外部代理会话。 */
export function filterArchivedWorkspaceGroups(
  groups: readonly ArchivedWorkspaceGroup[],
  query: string,
) {
  const kw = query.trim().toLowerCase();
  return groups
    .map(({ space, list, externalItems = [] }) => ({
      space,
      list,
      visibleItems: kw
        ? list.items.filter(
            (i) =>
              (i.title || '未命名对话').toLowerCase().includes(kw) ||
              space.name.toLowerCase().includes(kw),
          )
        : list.items,
      visibleExternalItems: kw
        ? externalItems.filter(
            (i) =>
              (i.title || i.harnessName).toLowerCase().includes(kw) ||
              i.harnessName.toLowerCase().includes(kw) ||
              space.name.toLowerCase().includes(kw),
          )
        : externalItems,
    }))
    .filter((g) => g.visibleItems.length > 0 || g.visibleExternalItems.length > 0);
}

/** `ArchivedExternalRows` 入参契约：展示指定工作区下已归档的外部代理会话列表并支持恢复与删除。 */
export interface ArchivedExternalRowsProps {
  readonly space: Workspace;
  readonly items: Output<'external.archived'>['items'];
  readonly timeFormat: TimeFormatPreference;
  readonly restoringId?: string;
  readonly onSetRestoringId: (id?: string) => void;
  readonly onMutated: () => void;
  readonly report?: (message: string) => void;
}

/** 渲染工作区分组下的已归档外部代理会话条目（拆分以保持 `ArchivesPage.tsx` ≤ 450 行）。 */
export function ArchivedExternalRows({
  space,
  items,
  timeFormat,
  restoringId,
  onSetRestoringId,
  onMutated,
  report,
}: ArchivedExternalRowsProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  return (
    <>
      {items.map((ext) => {
        const titleText =
          ext.title || (isEn ? `${ext.harnessName} Session` : `${ext.harnessName} 会话`);
        return (
          <SettingRow
            key={`ext:${ext.id}`}
            title={
              <span className="inline-flex items-center gap-2">
                <span>{titleText}</span>
                <Badge>{ext.harnessName}</Badge>
              </span>
            }
            description={
              <span className="kpbl-tabular">
                {formatActivityTimestamp(ext.updatedAt, timeFormat, locale)}
              </span>
            }
            control={
              <>
                <Button
                  variant="outline"
                  size="xs"
                  loading={restoringId === ext.id}
                  onClick={() => {
                    if (!window.kapibala?.external.unarchive) return;
                    onSetRestoringId(ext.id);
                    void window.kapibala.external
                      .unarchive({ workspaceId: space.id, sessionId: ext.id })
                      .then(() => onMutated())
                      .catch((err) =>
                        report?.(
                          err instanceof Error
                            ? err.message
                            : isEn
                              ? 'Failed to restore external session'
                              : '恢复外部会话失败',
                        ),
                      )
                      .finally(() => onSetRestoringId(undefined));
                  }}
                >
                  {t('archives.restoreBtn')}
                </Button>
                <Button
                  variant="danger"
                  size="xs"
                  disabled={restoringId === ext.id}
                  onClick={() => {
                    if (!window.kapibala?.external.delete) return;
                    void window.kapibala.external
                      .delete({ workspaceId: space.id, sessionId: ext.id })
                      .then(() => onMutated())
                      .catch((err) =>
                        report?.(
                          err instanceof Error
                            ? err.message
                            : isEn
                              ? 'Failed to delete external session'
                              : '删除外部会话失败',
                        ),
                      );
                  }}
                >
                  {t('rail.delete')}
                </Button>
              </>
            }
          />
        );
      })}
    </>
  );
}
