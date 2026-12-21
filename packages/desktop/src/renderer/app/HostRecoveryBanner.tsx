import { Button } from '../ui/index.js';

/** 顶部错误横幅语义分级：`recovery` 仅用于宿主断连/失步，`config` 用于模型/鉴权配置，`notice` 用于普通输入校验。 */
export type ErrorBannerKind = 'recovery' | 'config' | 'notice';

/** 按错误来源与文本分类顶部横幅动作，避免把普通命令提示误导为「核查并重新连接」。 */
export function classifyErrorBannerKind(
  message: string,
  isHostFactError: boolean,
): ErrorBannerKind {
  if (isHostFactError) return 'recovery';
  if (
    /(?:Host|宿主|Daemon|连接|断开|重连|失步|超时|TRANSPORT|UNAVAILABLE|CONTROL_CLOSED)/i.test(
      message,
    )
  ) {
    return 'recovery';
  }
  if (/(?:密钥|模型|鉴权|API\s*key|401|UNAUTHORIZED|provider)/i.test(message)) {
    return 'config';
  }
  return 'notice';
}

/** 顶部错误/恢复横幅（保留 `role="alert"` 门禁契约），按 `kind` 分级展示对应动作。 */
export function HostRecoveryBanner({
  message,
  kind = 'recovery',
  hasOpenSession,
  onRefreshRun,
  onResync,
  onOpenSettings,
  onReconnect,
  onDismiss,
}: {
  readonly message: string;
  readonly kind?: ErrorBannerKind;
  readonly hasOpenSession: boolean;
  readonly onRefreshRun: () => void;
  readonly onResync: () => void;
  readonly onOpenSettings: () => void;
  readonly onReconnect: () => void;
  readonly onDismiss?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5 text-xs"
      style={{
        borderColor: 'var(--kpbl-line-default)',
        backgroundColor: 'var(--kpbl-status-warning-soft)',
        color: 'var(--kpbl-ink-strong)',
      }}
    >
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {kind === 'recovery' && hasOpenSession ? (
        <>
          <Button size="xs" variant="outline" onClick={onRefreshRun}>
            查询运行状态
          </Button>
          <Button size="xs" variant="outline" onClick={onResync}>
            重新同步
          </Button>
        </>
      ) : null}
      {kind === 'recovery' || kind === 'config' ? (
        <Button size="xs" variant="ghost" onClick={onOpenSettings}>
          检查设置
        </Button>
      ) : null}
      {kind === 'recovery' ? (
        <Button size="xs" variant="ghost" onClick={onReconnect}>
          核查并重新连接
        </Button>
      ) : null}
      {kind !== 'recovery' && onDismiss ? (
        <Button size="xs" variant="ghost" onClick={onDismiss}>
          关闭
        </Button>
      ) : null}
    </div>
  );
}
