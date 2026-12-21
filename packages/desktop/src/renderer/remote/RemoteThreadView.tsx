import type { ViewMessage } from '@kiturone/kapibala-host/view-model';
import { useEffect, useMemo, useState } from 'react';
import type { TranslationKey } from '../../shared/i18n/index.js';
import type { RemoteApproval, RemoteExternalApproval } from '../../shared/remote-window.js';
import { type UnifiedThreadViewModel, buildUnifiedTurns } from '../adapters/index.js';
import { VirtualTurnList } from '../surfaces/thread/index.js';
import { Badge, Button } from '../ui/index.js';

/** 远程窗口的翻译函数形状；语言由主进程在绑定时下发，不依赖本机设置存储。 */
export type RemoteTranslate = (
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

export interface RemoteThreadViewProps {
  readonly sessionKey?: string;
  readonly harnessKind?: 'native' | 'external';
  readonly harnessLabel?: string;
  readonly messages: readonly ViewMessage[];
  readonly approvals: readonly RemoteApproval[];
  readonly externalApprovals?: readonly RemoteExternalApproval[];
  readonly running: boolean;
  readonly hasRetry?: boolean;
  readonly truncated: boolean;
  readonly busy: boolean;
  readonly t: RemoteTranslate;
  readonly onLoadEarlier: () => void;
  readonly onReply: (approval: RemoteApproval, choice: 'allow_once' | 'deny_once') => void;
  readonly onReplyExternal?: (approvalId: string, optionId?: string, cancel?: boolean) => void;
  readonly onReport: (message: string) => void;
}

/**
 * 远程会话流：直接复用本机 `buildUnifiedTurns` 与 `VirtualTurnList`，
 * 保持与本机一致的 760px 阅读轴、右对齐用户气泡、过程组折叠、流式自动贴底与一键回底按钮；
 * 待审批卡片固定贴合 760px 轴线展示于底部输入坞上方。
 */
export function RemoteThreadView({
  sessionKey = 'remote-session',
  harnessKind = 'native',
  harnessLabel,
  messages,
  approvals,
  externalApprovals = [],
  running,
  hasRetry = false,
  truncated,
  busy,
  t,
  onLoadEarlier,
  onReply,
  onReplyExternal,
  onReport,
}: RemoteThreadViewProps) {
  const hasPendingApprovals = approvals.length > 0 || externalApprovals.length > 0;
  const phase: UnifiedThreadViewModel['phase'] = hasPendingApprovals
    ? 'waiting_approval'
    : running
      ? 'running'
      : 'idle';

  const turns = useMemo(
    () =>
      buildUnifiedTurns(
        messages,
        {},
        {
          sessionKey,
          isIdleOrFailed: phase === 'idle',
          canRegenerateSession: false,
          canForkOrCheckpoint: false,
        },
      ),
    [messages, phase, sessionKey],
  );

  return (
    <div className="kpbl-remote-thread-shell">
      {truncated ? (
        <div className="kpbl-remote-thread-more">
          <Button variant="ghost" size="xs" loading={busy} onClick={onLoadEarlier}>
            {t('remote.window.loadEarlier')}
          </Button>
        </div>
      ) : null}
      <VirtualTurnList
        sessionKey={sessionKey}
        turns={turns}
        phase={phase}
        hasRetry={hasRetry}
        harnessKind={harnessKind}
        harnessLabel={harnessLabel}
        onReport={onReport}
      />
      {hasPendingApprovals ? (
        <RemoteApprovalList
          approvals={approvals}
          externalApprovals={externalApprovals}
          busy={busy}
          t={t}
          onReply={onReply}
          onReplyExternal={onReplyExternal}
        />
      ) : null}
    </div>
  );
}

/** 局部 1Hz 审批倒计时列表，避免每秒重渲染整棵远程窗口与消息树。 */
function RemoteApprovalList({
  approvals,
  externalApprovals,
  busy,
  t,
  onReply,
  onReplyExternal,
}: {
  readonly approvals: readonly RemoteApproval[];
  readonly externalApprovals: readonly RemoteExternalApproval[];
  readonly busy: boolean;
  readonly t: RemoteTranslate;
  readonly onReply: (approval: RemoteApproval, choice: 'allow_once' | 'deny_once') => void;
  readonly onReplyExternal?: (approvalId: string, optionId?: string, cancel?: boolean) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="kpbl-remote-approvals">
      {approvals.map((approval) => {
        const remaining = Math.max(0, Math.ceil((approval.expiresAt - now) / 1_000));
        return (
          <section key={approval.approvalId} className="kpbl-remote-approval" role="alert">
            <header className="kpbl-remote-approval-head">
              <Badge tone="warning">{t('remote.window.approvalTitle')}</Badge>
              <span className="kpbl-mono-inline">{approval.toolName}</span>
              <span className="kpbl-remote-message-state">
                {t('remote.window.approvalExpires', { seconds: remaining })}
              </span>
            </header>
            <p className="kpbl-remote-approval-body">{approval.description}</p>
            {approval.remoteSettleable ? (
              <div className="kpbl-remote-approval-actions">
                <Button
                  variant="solid"
                  size="sm"
                  disabled={busy || remaining <= 0}
                  onClick={() => onReply(approval, 'allow_once')}
                >
                  {t('remote.window.allowOnce')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || remaining <= 0}
                  onClick={() => onReply(approval, 'deny_once')}
                >
                  {t('remote.window.denyOnce')}
                </Button>
              </div>
            ) : (
              <p className="kpbl-remote-message-state">{t('remote.window.approvalLocalOnly')}</p>
            )}
          </section>
        );
      })}
      {externalApprovals.map((approval) => {
        const remaining = Math.max(0, Math.ceil((approval.expiresAt - now) / 1_000));
        return (
          <section key={approval.approvalId} className="kpbl-remote-approval" role="alert">
            <header className="kpbl-remote-approval-head">
              <Badge tone="warning">{t('remote.window.approvalTitle')}</Badge>
              <span className="kpbl-mono-inline">{approval.toolTitle}</span>
              <span className="kpbl-remote-message-state">
                {t('remote.window.approvalExpires', { seconds: remaining })}
              </span>
            </header>
            {approval.target ? <code className="kpbl-mono-inline">{approval.target}</code> : null}
            {approval.warning ? (
              <p className="kpbl-remote-approval-body">{approval.warning}</p>
            ) : null}
            <div className="kpbl-remote-approval-actions">
              {approval.options.map((opt) => (
                <Button
                  key={opt.optionId}
                  size="sm"
                  variant={opt.kind.includes('reject') ? 'outline' : 'solid'}
                  disabled={busy || remaining <= 0}
                  onClick={() => onReplyExternal?.(approval.approvalId, opt.optionId)}
                >
                  {opt.label}
                </Button>
              ))}
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onReplyExternal?.(approval.approvalId, undefined, true)}
              >
                {t('general.cancel')}
              </Button>
            </div>
          </section>
        );
      })}
    </div>
  );
}
