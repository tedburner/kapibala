import { useRef } from 'react';
import { useI18n } from '../../i18n.js';
import { Button, ModalDialog } from '../../ui/index.js';

/**
 * 关闭仍含活跃 PTY Shell 进程的终端标签二次确认弹窗入参。
 */
export interface TerminalCloseConfirmDialogProps {
  readonly open: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/**
 * 工作台终端关闭二次确认弹窗：独立拆出以保障 `WorkbenchStage` 主组件行数收敛。
 */
export function TerminalCloseConfirmDialog({
  open,
  onCancel,
  onConfirm,
}: TerminalCloseConfirmDialogProps) {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  return (
    <ModalDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
      title={t('archives.terminalConfirmTitle')}
      description={t('archives.terminalConfirmDesc')}
      closeLabel={t('general.cancel')}
      initialFocusRef={cancelRef}
      footer={
        <>
          <Button ref={cancelRef} variant="outline" onClick={onCancel}>
            {t('general.cancel')}
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            {t('archives.terminalConfirmAction')}
          </Button>
        </>
      }
    />
  );
}
