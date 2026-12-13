import { QRCodeSVG } from 'qrcode.react';
import type { RemoteStatus } from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import { Button, SettingRow, SettingSection, TextField } from '../../ui/index.js';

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
 * 两种布局都只展示主进程已签发的邀请，过期后停止显示二维码。
 * 底栏默认隐藏完整链接，仅在剪贴板写入失败时提供手动复制。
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
  const inviteAction = (
    <Button
      variant={compact && inviteRemaining > 0 ? 'ghost' : 'solid'}
      size="sm"
      leadingIcon="plus"
      loading={pending === 'invite'}
      disabled={!enabled || busy}
      onClick={onGenerate}
    >
      {invitation ? t('remote.inviteRegenerate') : t('remote.inviteGenerate')}
    </Button>
  );
  const inviteQr =
    invitation && inviteRemaining > 0 ? (
      <QRCodeSVG
        value={invitation.uri}
        marginSize={4}
        size={compact ? 184 : 224}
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
    <SettingSection
      title={t('remote.inviteSection')}
      description={t('remote.inviteDesc')}
      actions={inviteAction}
    >
      {invitation ? (
        <>
          {inviteRemaining > 0 ? <SettingRow title={t('remote.scan')} control={inviteQr} /> : null}
          <SettingRow
            title={t('remote.inviteCode')}
            description={
              inviteRemaining > 0
                ? t('remote.inviteRemaining', { seconds: inviteRemaining })
                : t('remote.inviteExpired')
            }
            control={
              <span className="kpbl-row-title-line">
                <code className="kpbl-dialog-mono-box">{invitation.code}</code>
                <Button
                  variant="ghost"
                  size="xs"
                  leadingIcon={copied === 'code' ? 'check' : 'copy'}
                  onClick={() => void onCopy('code', invitation.code)}
                >
                  {copied === 'code' ? t('remote.copied') : t('remote.copy')}
                </Button>
              </span>
            }
          />
          <SettingRow
            align="start"
            title={t('remote.inviteUri')}
            description={<code className="kpbl-mono-inline">{invitation.uri}</code>}
            control={
              <Button
                variant="ghost"
                size="xs"
                leadingIcon={copied === 'uri' ? 'check' : 'copy'}
                onClick={() => void onCopy('uri', invitation.uri)}
              >
                {copied === 'uri' ? t('remote.copied') : t('remote.copy')}
              </Button>
            }
          />
        </>
      ) : (
        <SettingRow
          title={t('remote.inviteGenerate')}
          description={enabled ? t('remote.inviteDesc') : t('remote.inviteRequiresSharing')}
        />
      )}
    </SettingSection>
  );
}
