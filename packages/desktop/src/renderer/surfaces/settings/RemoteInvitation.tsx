import { QRCodeSVG } from 'qrcode.react';
import type { RemoteStatus } from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, Icon, TextField } from '../../ui/index.js';

interface RemoteInvitationProps {
  readonly compact: boolean;
  readonly enabled: boolean;
  readonly invitation: RemoteStatus['invitation'] | undefined;
  readonly inviteRemaining: number;
  readonly pending?: string;
  readonly copied?: string;
  readonly copyFailed: boolean;
  readonly onGenerate: () => void;
  readonly onCopy: (field: string, value: string) => Promise<void>;
}

/**
 * 远程配对二维码与邀请操作区：
 * - `compact` 模式服务底栏快捷弹窗，仅展示二维码、倒计时与一键复制；
 * - 设置页主卡采用左二维码 + 右两步引导布局，过期后停止展示二维码并就地给出重新生成入口，
 *   避免把完整长链接平铺在主视区造成视觉噪音（完整链接仍可在「高级」区核对）。
 */
export function RemoteInvitation({
  compact,
  enabled,
  invitation,
  inviteRemaining,
  pending,
  copied,
  copyFailed,
  onGenerate,
  onCopy,
}: RemoteInvitationProps) {
  const { t } = useI18n();
  const busy = Boolean(pending);
  const activeInvite = Boolean(invitation && inviteRemaining > 0);

  const inviteAction = (
    <Button
      variant={compact && activeInvite ? 'ghost' : 'solid'}
      size="sm"
      leadingIcon={invitation ? 'arrows-clockwise' : 'plus'}
      loading={pending === 'invite'}
      disabled={!enabled || busy}
      onClick={onGenerate}
    >
      {invitation ? t('remote.inviteRegenerate') : t('remote.inviteGenerate')}
    </Button>
  );

  const inviteQr =
    invitation && activeInvite ? (
      <QRCodeSVG
        value={invitation.uri}
        marginSize={compact ? 4 : 3}
        size={compact ? 184 : 172}
        level="M"
        aria-label={t('remote.scan')}
        role="img"
      />
    ) : null;

  if (compact) {
    return (
      <>
        {invitation && inviteQr ? (
          <div className="flex flex-col items-center gap-2">
            {inviteQr}
            <span className="kpbl-dialog-copy kpbl-tabular">
              {t('remote.inviteRemaining', { seconds: inviteRemaining })}
            </span>
            {copyFailed ? (
              <TextField aria-label={t('remote.inviteUri')} readOnly value={invitation.uri} />
            ) : null}
            <Button
              disabled={busy}
              leadingIcon={copied === 'uri' ? 'check' : 'copy'}
              onClick={() => void onCopy('uri', invitation.uri)}
            >
              {copied === 'uri' ? t('remote.copied') : t('remote.copyLink')}
            </Button>
          </div>
        ) : invitation ? (
          <p className="kpbl-dialog-copy">{t('remote.inviteExpired')}</p>
        ) : null}
        {inviteAction}
      </>
    );
  }

  return (
    <div className="kpbl-remote-pair-body">
      <div className="kpbl-remote-qr-frame" data-ready={Boolean(inviteQr)}>
        {inviteQr ? (
          inviteQr
        ) : (
          <>
            <Icon name="qr-code" size={32} />
            <span className="kpbl-remote-step-desc">
              {invitation ? t('remote.inviteExpired') : t('remote.inviteDesc')}
            </span>
            {inviteAction}
          </>
        )}
      </div>

      <div className="kpbl-remote-pair-guide">
        <ol className="kpbl-remote-steps">
          <li className="kpbl-remote-step">
            <span className="kpbl-remote-step-num" aria-hidden="true">
              1
            </span>
            <div className="kpbl-remote-step-copy">
              <span className="kpbl-remote-step-title">{t('remote.pairStep1')}</span>
              <p className="kpbl-remote-step-desc">{t('remote.inviteDesc')}</p>
            </div>
          </li>
          <li className="kpbl-remote-step">
            <span className="kpbl-remote-step-num" aria-hidden="true">
              2
            </span>
            <div className="kpbl-remote-step-copy">
              <span className="kpbl-remote-step-title">{t('remote.pairStep2')}</span>
              <p className="kpbl-remote-step-desc">{t('remote.pairStepHint')}</p>
            </div>
          </li>
        </ol>

        {invitation && activeInvite ? (
          <div className="kpbl-remote-invite-bar">
            <Badge tone="info" className="kpbl-tabular">
              {t('remote.inviteRemaining', { seconds: inviteRemaining })}
            </Badge>
            <span className="kpbl-remote-code-pill">
              <code>{invitation.code}</code>
              <Button
                variant="ghost"
                size="xs"
                leadingIcon={copied === 'code' ? 'check' : 'copy'}
                aria-label={`${t('remote.copy')} ${t('remote.inviteCode')}`}
                onClick={() => void onCopy('code', invitation.code)}
              >
                {copied === 'code' ? t('remote.copied') : t('remote.copy')}
              </Button>
            </span>
            <Button
              variant="outline"
              size="xs"
              leadingIcon={copied === 'uri' ? 'check' : 'copy'}
              disabled={busy}
              onClick={() => void onCopy('uri', invitation.uri)}
            >
              {copied === 'uri' ? t('remote.copied') : t('remote.copyLink')}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              leadingIcon="arrows-clockwise"
              loading={pending === 'invite'}
              disabled={!enabled || busy}
              onClick={onGenerate}
            >
              {t('remote.inviteRegenerate')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
