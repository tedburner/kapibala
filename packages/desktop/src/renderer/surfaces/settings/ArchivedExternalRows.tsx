import { useRef, useState } from 'react';
import type { Output, Workspace } from '../../../shared/contracts.js';
import { type TimeFormatPreference, formatActivityTimestamp } from '../../../shared/i18n/index.js';
import { useI18n } from '../../i18n.js';
import { useSettingsStore } from '../../stores/index.js';
import { Badge, Button, SettingRow } from '../../ui/index.js';
import { ExternalSessionDeleteDialog, type ExternalSessionDeleteTarget } from '../dialogs/index.js';
import { ArchivePreviewModal, type ArchivedPreviewTarget } from './ArchivePreviewModal.js';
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
  const [preview, setPreview] = useState<ArchivedPreviewTarget>();
  const [data, setData] = useState<Output<'session.readArchived'>>();
  const [error, setError] = useState('');
  const generation = useRef(0);
  const closePreview = () => {
    generation.current++;
    setPreview(undefined);
  };
  const restore = async (sessionId: string) => {
    onSetRestoringId(sessionId);
    try {
      await window.kapibala.external.unarchive({ workspaceId: space.id, sessionId });
      closePreview();
      onMutated();
    } catch (err) {
      report?.(err instanceof Error ? err.message : isEn ? 'Restore failed' : '恢复失败');
    } finally {
      onSetRestoringId(undefined);
    }
  };
  /** 仅请求已保存的投影，不启动外部进程。关闭或切换目标后忽略迟到响应。 */
  const inspect = async (conversationId: string, title: string) => {
    const seq = ++generation.current;
    setPreview({ space, conversationId, title });
    setError('');
    setData(undefined);
    try {
      const snap = await window.kapibala.external.snapshot({
        workspaceId: space.id,
        sessionId: conversationId,
      });
      if (seq !== generation.current) return;
      const messages: Output<'session.readArchived'>['items'] = [];
      for (const message of snap.messages) {
        if (message.role !== 'assistant' && message.role !== 'user') continue;
        messages.push({
          id: message.id,
          role: message.role,
          timestamp: 0,
          text: message.blocks
            .filter((block) => block.kind === 'text')
            .map((block) => block.text)
            .join('\n'),
          toolSummaries: message.blocks.flatMap(({ tool }) =>
            tool
              ? [
                  {
                    name: tool.displayName || tool.name,
                    summary: tool.invocation,
                    isError: tool.status === 'failed',
                  },
                ]
              : [],
          ),
        });
      }
      setData({
        conversationId,
        title,
        archived: true,
        lastActivityAt: snap.session.updatedAt,
        messageCount: messages.length,
        truncated: !!snap.truncatedArchive,
        items: messages,
      });
    } catch (err) {
      if (seq === generation.current)
        setError(err instanceof Error ? err.message : isEn ? 'Preview failed' : '预览失败');
    }
  };
  const [target, setTarget] = useState<ExternalSessionDeleteTarget>();
  const [deleting, setDeleting] = useState(false);
  const confirmDelete = useSettingsStore((s) => s.confirmations.deleteSession);
  const remove = async (item: ExternalSessionDeleteTarget) => {
    if (deleting) return;
    setDeleting(true);
    try {
      await window.kapibala.external.delete({
        workspaceId: item.workspaceId,
        sessionId: item.sessionId,
      });
      setTarget(undefined);
      onMutated();
    } catch (err) {
      report?.(err instanceof Error ? err.message : isEn ? 'Delete failed' : '删除失败');
    } finally {
      setDeleting(false);
    }
  };
  return (
    <>
      <ArchivePreviewModal
        target={preview}
        preview={data}
        loading={!!preview && !data && !error}
        error={error}
        restoring={!!preview && restoringId === preview.conversationId}
        onClose={closePreview}
        onRestoreOnly={(item) => void restore(item.conversationId)}
        report={report}
      />
      <ExternalSessionDeleteDialog
        target={target}
        busy={deleting}
        onCancel={() => setTarget(undefined)}
        onConfirm={() => {
          if (target) void remove(target);
        }}
      />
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
                <Button variant="outline" size="xs" onClick={() => void inspect(ext.id, titleText)}>
                  {t('archives.viewBtn')}
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  loading={restoringId === ext.id}
                  onClick={() => void restore(ext.id)}
                >
                  {t('archives.restoreBtn')}
                </Button>
                <Button
                  variant="danger"
                  size="xs"
                  disabled={deleting || restoringId === ext.id}
                  onClick={() => {
                    const target = {
                      workspaceId: space.id,
                      sessionId: ext.id,
                      harnessName: ext.harnessName,
                      title: titleText,
                    };
                    if (confirmDelete) setTarget(target);
                    else void remove(target);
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
