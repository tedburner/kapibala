import type { ReactNode } from 'react';
import { useI18n } from '../../i18n.js';
import { Button, ModalDialog, TextArea, TextField } from '../../ui/index.js';

/** 创建主题笔记对话框；表单草稿由页面持有，宿主同名冲突时保留以便改名重试。 */
export function MemoryCreateNoteDialog({
  open,
  name,
  content,
  busy,
  error,
  onOpenChange,
  onNameChange,
  onContentChange,
  onCreate,
}: {
  readonly open: boolean;
  readonly name: string;
  readonly content: string;
  readonly busy: boolean;
  readonly error: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onNameChange: (name: string) => void;
  readonly onContentChange: (content: string) => void;
  readonly onCreate: () => void;
}) {
  const { t } = useI18n();
  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('memory.createTitle')}
      description={t('memory.createDesc')}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            {t('memory.cancel')}
          </Button>
          <Button variant="solid" disabled={busy || !name.trim()} onClick={onCreate}>
            {t('memory.createBtn')}
          </Button>
        </>
      }
    >
      <div className="kpbl-settings-stack">
        <TextField
          label={t('memory.fileNameLabel')}
          placeholder={t('memory.fileNamePlaceholder')}
          mono
          value={name}
          disabled={busy}
          onValueChange={onNameChange}
        />
        <TextArea
          label={t('memory.bodyLabel')}
          rows={10}
          mono
          value={content}
          disabled={busy}
          onValueChange={onContentChange}
        />
        {error ? (
          <p className="kpbl-field-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

/** 覆盖超预算主索引与删除主题笔记的双重危险确认弹窗。 */
export function MemoryDangerDialogs({
  confirmOverwrite,
  overwriteLines,
  overwriteBytes,
  pendingFile,
  busy,
  errorFeedback,
  onCloseOverwrite,
  onConfirmOverwrite,
  onCloseDelete,
  onConfirmDelete,
}: {
  readonly confirmOverwrite: boolean;
  readonly overwriteLines: string;
  readonly overwriteBytes: string;
  readonly pendingFile?: { readonly path: string; readonly lines: string; readonly bytes: string };
  readonly busy: boolean;
  readonly errorFeedback: ReactNode;
  readonly onCloseOverwrite: () => void;
  readonly onConfirmOverwrite: () => void;
  readonly onCloseDelete: () => void;
  readonly onConfirmDelete: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <ModalDialog
        open={confirmOverwrite}
        onOpenChange={(open) => {
          if (!open) onCloseOverwrite();
        }}
        title={t('memory.overwriteTitle')}
        description={t('memory.overwriteDesc', { lines: overwriteLines, bytes: overwriteBytes })}
        footer={
          <>
            <Button variant="outline" onClick={onCloseOverwrite}>
              {t('memory.cancel')}
            </Button>
            <Button variant="danger" disabled={busy} onClick={onConfirmOverwrite}>
              {t('memory.overwriteConfirm')}
            </Button>
          </>
        }
      >
        <p className="kpbl-field-hint">{t('memory.overwriteBody')}</p>
        {errorFeedback}
      </ModalDialog>

      <ModalDialog
        open={Boolean(pendingFile)}
        onOpenChange={(open) => {
          if (!open) onCloseDelete();
        }}
        title={t('memory.deleteTitle')}
        description={
          pendingFile
            ? t('memory.deleteDesc', {
                path: pendingFile.path,
                lines: pendingFile.lines,
                bytes: pendingFile.bytes,
              })
            : undefined
        }
        footer={
          <>
            <Button variant="outline" onClick={onCloseDelete}>
              {t('memory.cancel')}
            </Button>
            <Button variant="danger" disabled={busy} onClick={onConfirmDelete}>
              {t('memory.deleteConfirm')}
            </Button>
          </>
        }
      >
        <p className="kpbl-field-hint">{t('memory.deleteBody')}</p>
        {errorFeedback}
      </ModalDialog>
    </>
  );
}
