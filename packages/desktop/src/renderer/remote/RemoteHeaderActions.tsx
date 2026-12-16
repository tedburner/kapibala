import { Button } from '../ui/index.js';
import type { RemoteTranslate } from './RemoteThreadView.js';
import { remoteWindowBridge } from './bridge.js';

export interface RemoteHeaderActionsProps {
  readonly t: RemoteTranslate;
  /** 主窗口内嵌模式显示「切回本机」，独立远程窗口显示「关闭」。 */
  readonly embedded: boolean;
  readonly connected: boolean;
  readonly connecting: boolean;
  readonly workbenchAvailable: boolean;
  readonly workbenchOpen: boolean;
  readonly onToggleWorkbench: () => void;
  readonly onRetry: () => void;
  readonly onBackToLocal: (() => void) | undefined;
}

/**
 * 远程窗口标题栏右侧操作区：工作台开关、重连与返回/关闭。
 * 前置约束：仅转发回调，不读取连接状态；是否可用由调用方通过布尔入参决定。
 */
export function RemoteHeaderActions({
  t,
  embedded,
  connected,
  connecting,
  workbenchAvailable,
  workbenchOpen,
  onToggleWorkbench,
  onRetry,
  onBackToLocal,
}: RemoteHeaderActionsProps) {
  return (
    <div className="kpbl-remote-header-actions">
      {workbenchAvailable ? (
        <Button variant={workbenchOpen ? 'solid' : 'ghost'} size="xs" onClick={onToggleWorkbench}>
          工作台
        </Button>
      ) : null}
      <Button variant="ghost" size="xs" disabled={connecting} onClick={onRetry}>
        {t('remote.window.retry')}
      </Button>
      {embedded ? (
        <Button variant="ghost" size="xs" onClick={onBackToLocal}>
          {t('remote.switchToLocal')}
        </Button>
      ) : (
        <Button variant="ghost" size="xs" onClick={() => remoteWindowBridge()?.close()}>
          {t('remote.window.close')}
        </Button>
      )}
    </div>
  );
}
