import type { ReactNode } from 'react';
import { useI18n } from '../../i18n.js';
import { ActionMenu, IconButton } from '../../ui/index.js';

/** 文件选择器和次级本地服务入口。文件后缀由预览层解释，选择器只使用文件路径。 */
export function PreviewToolbar({
  paths,
  selectedPath,
  currentLabel,
  showUrl,
  onSelectFile,
  onToggleUrl,
  children,
}: {
  readonly paths: readonly string[];
  readonly selectedPath?: string;
  readonly currentLabel?: string;
  readonly showUrl: boolean;
  readonly onSelectFile: (path: string) => void;
  readonly onToggleUrl: () => void;
  readonly children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="kpbl-wb-toolbar">
      {paths.length > 0 ? (
        <select
          aria-label={t('preview.fileAria')}
          className="kpbl-preview-file-select"
          value={showUrl ? '' : (selectedPath ?? '')}
          onChange={(event) => onSelectFile(event.currentTarget.value)}
        >
          {showUrl || !selectedPath ? (
            <option value="" disabled>
              {showUrl ? t('preview.loopbackIframeTitle') : (currentLabel ?? t('preview.fileAria'))}
            </option>
          ) : null}
          {paths.map((path) => (
            <option key={path} value={path}>
              {path}
            </option>
          ))}
        </select>
      ) : null}
      {children}
      <ActionMenu
        label={t('preview.moreActions')}
        items={[
          {
            id: 'local-server',
            label: t(showUrl ? 'preview.closeLocalServer' : 'preview.openLocalServer'),
            icon: 'globe',
            onSelect: onToggleUrl,
          },
        ]}
        renderTrigger={({ toggle, 'aria-expanded': expanded, 'aria-haspopup': hasPopup }) => (
          <IconButton
            icon="dots-three"
            size="sm"
            className="kpbl-preview-more"
            aria-label={t('preview.moreActions')}
            aria-expanded={expanded}
            aria-haspopup={hasPopup}
            onClick={toggle}
          />
        )}
      />
    </div>
  );
}
