import type { ViewMessage } from '@kiturone/kapibala-host/view-model';
import type { TranslationKey } from '../../shared/i18n/index.js';
import type { RemoteApproval, RemoteExternalApproval } from '../../shared/remote-window.js';
import { MessageMarkdown } from '../message-markdown.js';
import { Badge, Button } from '../ui/index.js';

/** 远程窗口的翻译函数形状；语言由主进程在绑定时下发，不依赖本机设置存储。 */
export type RemoteTranslate = (
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

export interface RemoteThreadViewProps {
  readonly messages: readonly ViewMessage[];
  readonly approvals: readonly RemoteApproval[];
  readonly externalApprovals?: readonly RemoteExternalApproval[];
  readonly running: boolean;
  readonly truncated: boolean;
  readonly busy: boolean;
  readonly now: number;
  readonly t: RemoteTranslate;
  readonly onLoadEarlier: () => void;
  readonly onReply: (approval: RemoteApproval, choice: 'allow_once' | 'deny_once') => void;
  readonly onReplyExternal?: (approvalId: string, optionId?: string, cancel?: boolean) => void;
  readonly onReport: (message: string) => void;
}

/**
 * 远程会话流：消息、工具块与待审批卡片（同时支持原生审批与外部 ACP 代理多选项审批）。
 * 前置约束：正文只来自主机投影；本地图片、文件预览与工作台入口一律不提供——
 *   这些能力需要本机文件系统，远程窗口没有对应授权。
 * 失败边界：图片块只渲染占位说明，不发起任何本机读取。
 */
export function RemoteThreadView({
  messages,
  approvals,
  externalApprovals = [],
  running,
  truncated,
  busy,
  now,
  t,
  onLoadEarlier,
  onReply,
  onReplyExternal,
  onReport,
}: RemoteThreadViewProps) {
  return (
    <div className="kpbl-remote-thread">
      {truncated ? (
        <div className="kpbl-remote-thread-more">
          <Button variant="ghost" size="xs" loading={busy} onClick={onLoadEarlier}>
            {t('remote.window.loadEarlier')}
          </Button>
        </div>
      ) : null}
      {messages.map((message) => (
        <article key={message.id} data-role={message.role} className="kpbl-remote-message">
          <header className="kpbl-remote-message-head">
            <Badge>
              {message.role === 'user' ? t('remote.window.user') : t('remote.window.host')}
            </Badge>
            {message.state === 'streaming' ? (
              <span className="kpbl-remote-message-state">{t('remote.window.streaming')}</span>
            ) : null}
            {message.turnMeta?.modelLabel ? (
              <span className="kpbl-remote-message-state">{message.turnMeta.modelLabel}</span>
            ) : null}
          </header>
          {message.blocks.map((block) => {
            if (block.kind === 'tool')
              return (
                <div key={block.id} className="kpbl-remote-tool">
                  <Badge tone="neutral">
                    {block.tool?.verb ?? t('remote.window.tool')} ·{' '}
                    {block.tool?.displayName ?? block.tool?.name ?? ''}
                  </Badge>
                  {block.tool?.chip ? (
                    <code className="kpbl-mono-inline">{block.tool.chip}</code>
                  ) : null}
                </div>
              );
            if (block.kind === 'image')
              return (
                <p key={block.id} className="kpbl-remote-message-state">
                  {t('remote.window.imagePlaceholder')}
                </p>
              );
            if (block.skillName)
              return (
                <Badge key={block.id} tone="info">
                  {block.skillName}
                </Badge>
              );
            if (block.kind === 'thinking')
              return (
                <details key={block.id} className="kpbl-remote-thinking">
                  <summary>{t('remote.window.thinking')}</summary>
                  <p>{block.text}</p>
                </details>
              );
            return (
              <MessageMarkdown
                key={block.id}
                text={block.text}
                streaming={
                  block.state === 'streaming' || (running && message.state === 'streaming')
                }
                report={onReport}
              />
            );
          })}
        </article>
      ))}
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
