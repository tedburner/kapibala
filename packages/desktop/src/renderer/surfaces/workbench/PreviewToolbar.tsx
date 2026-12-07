import type { ReactNode } from 'react';
import { useI18n } from '../../i18n.js';
import { ActionMenu, Button, IconButton } from '../../ui/index.js';

const ZOOM_MIN = 50;
const ZOOM_MAX = 200;

/** 图片文档缩放控件入参：适应窗口切换与 25% 步进的放大/缩小。 */
export interface PreviewImageControlsProps {
  readonly fitContainer: boolean;
  readonly zoomPercent: number;
  readonly onToggleFit: () => void;
  readonly onZoomOut: () => void;
  readonly onZoomIn: () => void;
}

/** 图片文档缩放控件：与源码切换同级，仅由 `PreviewTab` 在图片模式注入。 */
export function PreviewImageControls({
  fitContainer,
  zoomPercent,
  onToggleFit,
  onZoomOut,
  onZoomIn,
}: PreviewImageControlsProps) {
  const { t } = useI18n();
  return (
    <div className="kpbl-wb-toolbar-group">
      <Button variant="ghost" size="xs" aria-pressed={fitContainer} onClick={onToggleFit}>
        {fitContainer ? t('preview.actualSize') : t('preview.fitWindow')}
      </Button>
      <IconButton
        size="xs"
        icon="minus-circle"
        aria-label={t('preview.zoomOutAria')}
        disabled={zoomPercent <= ZOOM_MIN}
        onClick={onZoomOut}
      />
      <span className="kpbl-wb-meta">
        {fitContainer ? t('preview.fitBadge') : `${zoomPercent}%`}
      </span>
      <IconButton
        size="xs"
        icon="plus"
        aria-label={t('preview.zoomInAria')}
        disabled={zoomPercent >= ZOOM_MAX}
        onClick={onZoomIn}
      />
    </div>
  );
}

/**
 * 预览工具条：文件选择器与次级本地服务入口。
 * `embedded` 模式用于文件工作区内部文档——切换文件由外层文档标签承担，
 * 因此隐藏选择器与「更多操作」菜单，只保留调用方注入的源码/缩放等查看动作。
 */
export function PreviewToolbar({
  paths,
  selectedPath,
  currentLabel,
  showUrl,
  onSelectFile,
  onToggleUrl,
  embedded = false,
  children,
}: {
  readonly paths: readonly string[];
  readonly selectedPath?: string;
  readonly currentLabel?: string;
  readonly showUrl: boolean;
  readonly onSelectFile: (path: string) => void;
  readonly onToggleUrl: () => void;
  readonly embedded?: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="kpbl-wb-toolbar">
      {!embedded && paths.length > 0 ? (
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
      {embedded ? null : (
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
      )}
    </div>
  );
}
