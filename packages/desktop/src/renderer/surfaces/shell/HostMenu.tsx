import { useRef, useState } from 'react';
import { type RemoteHostSummary, formatShortFingerprint } from '../../../shared/remote-window.js';
import { useI18n } from '../../i18n.js';
import { useShellStore } from '../../stores/index.js';
import {
  AnchoredPopover,
  Button,
  Icon,
  IconButton,
  ModalDialog,
  StatusDot,
  TextField,
} from '../../ui/index.js';
import { RemoteAccessPage } from '../settings/RemoteAccessPage.js';
import { phaseLabelKey, phaseStatus, useRemoteHosts } from '../settings/useRemoteHosts.js';

function transportLabelKey(
  host: RemoteHostSummary,
): 'remote.transportRelay' | 'remote.transportTailnet' | 'remote.transportLan' | undefined {
  if (host.transport === 'relay') return 'remote.transportRelay';
  if (host.transport === 'tailnet') return 'remote.transportTailnet';
  if (host.transport === 'lan') return 'remote.transportLan';
  if (host.hasRelay) return 'remote.transportRelay';
  return undefined;
}

/**
 * 本机与已配对远端主机在当前窗口内直接切换，不再弹出独立窗口；
 * 还在配对的候选只展示状态，不能作为已授权的主机切换。
 */
function HostList({ onClose, onAdd }: { onClose: () => void; onAdd: () => void }) {
  const { t } = useI18n();
  const activeHostId = useShellStore((s) => s.activeHostId);
  const { list, loading, error, pending } = useRemoteHosts();
  return (
    <section aria-label={t('rail.hosts')}>
      <button
        type="button"
        className="kpbl-menu-item kpbl-host-local"
        onClick={() => {
          useShellStore.getState().selectHost(null);
          onClose();
        }}
      >
        <Icon name="desktop" />
        <span className="flex-1 text-left">{t('rail.localHost')}</span>
        {activeHostId === null ? <Icon name="check" size={14} /> : null}
      </button>
      {loading ? <div className="kpbl-option-group">{t('remote.loading')}</div> : null}
      {error ? (
        <p role="alert" className="kpbl-field-error">
          {error}
        </p>
      ) : null}
      {list.hosts.map((host) => {
        const transportKey = transportLabelKey(host);
        const selected = activeHostId === host.hostId;
        return (
          <button
            key={host.hostId}
            type="button"
            className="kpbl-menu-item"
            title={host.name}
            disabled={host.provisional || !!pending}
            onClick={() => {
              useShellStore.getState().selectHost(host.hostId);
              onClose();
            }}
          >
            <Icon name="hard-drives" className="shrink-0" />
            <span className="kpbl-host-item-body">
              <span className="truncate">{host.name}</span>
              {transportKey ? <span className="kpbl-host-item-sub">{t(transportKey)}</span> : null}
            </span>
            <StatusDot status={phaseStatus(host)} label={t(phaseLabelKey(host))} showLabel />
            {selected ? <Icon name="check" size={14} className="shrink-0" /> : null}
          </button>
        );
      })}
      <hr className="kpbl-menu-sep" />
      <div className="flex items-center gap-1">
        <button type="button" className="kpbl-menu-item flex-1" onClick={onAdd}>
          <Icon name="plus" />
          {t('rail.addHost')}
        </button>
        <IconButton
          size="sm"
          icon="gear"
          aria-label={t('rail.remoteSettings')}
          onClick={() => {
            onClose();
            useShellStore.getState().openSettings('remote');
          }}
        />
      </div>
    </section>
  );
}

/** 每次从底栏打开都从选择页开始，切换方式时卸载上一页的输入和订阅。 */
function AddHostDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [method, setMethod] = useState<'link' | 'invite'>();
  const first = useRef<HTMLButtonElement>(null);
  const back = (
    <Button variant="ghost" leadingIcon="arrow-left" onClick={() => setMethod(undefined)}>
      {t('remote.back')}
    </Button>
  );
  if (method === 'link') return <PairHostDialog onClose={onClose} back={back} />;
  if (method === 'invite') {
    return (
      <ModalDialog
        key="invite"
        open
        title={t('remote.inviteDevice')}
        onOpenChange={onClose}
        closeLabel={t('remote.hostsClose')}
        footer={
          <>
            {back}
            <Button
              leadingIcon="gear"
              onClick={() => {
                onClose();
                useShellStore.getState().openSettings('remote');
              }}
            >
              {t('rail.remoteSettings')}
            </Button>
          </>
        }
      >
        <RemoteAccessPage inviteOnly />
      </ModalDialog>
    );
  }
  return (
    <ModalDialog
      open
      className="kpbl-host-methods"
      title={t('remote.addConnection')}
      initialFocusRef={first}
      onOpenChange={onClose}
      closeLabel={t('remote.hostsClose')}
    >
      <button
        type="button"
        ref={first}
        className="kpbl-host-method"
        onClick={() => setMethod('link')}
      >
        <Icon name="clipboard-text" size={20} />
        <span>
          {t('remote.pasteLink')}
          <span className="kpbl-dialog-desc">{t('remote.pasteLinkHint')}</span>
        </span>
      </button>
      <button type="button" className="kpbl-host-method" onClick={() => setMethod('invite')}>
        <Icon name="qr-code" size={20} />
        <span>
          {t('remote.inviteDevice')}
          <span className="kpbl-dialog-desc">{t('remote.inviteDeviceHint')}</span>
        </span>
      </button>
    </ModalDialog>
  );
}

/**
 * 邀请链接只在弹窗挂载期间保存。关闭弹窗不撤销已发出的配对请求，
 * 再次打开主机列表可查看对端确认结果，失败时仍可用原链接重试。
 */
function PairHostDialog({ onClose, back }: { onClose: () => void; back: React.ReactNode }) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const { list, link, setLink, target, pairingBusy, pending, error, run, pair } = useRemoteHosts();
  const connected = target?.phase === 'connected' && !target.provisional;
  const waiting = !!pending || pairingBusy;
  return (
    <ModalDialog
      open
      title={t('remote.pasteLink')}
      description={connected ? undefined : t('remote.hostsAddHint')}
      initialFocusRef={inputRef}
      onOpenChange={onClose}
      closeLabel={t('remote.hostsClose')}
      footer={
        <>
          {back}
          {connected ? (
            <Button
              variant="solid"
              loading={!!pending}
              onClick={() => {
                useShellStore.getState().selectHost(target.hostId);
                onClose();
              }}
            >
              {t('remote.hostsOpen')}
            </Button>
          ) : (
            <Button
              variant="solid"
              disabled={waiting || !link.trim()}
              loading={waiting}
              onClick={pair}
            >
              {t('remote.hostsPair')}
            </Button>
          )}
        </>
      }
    >
      <div className="kpbl-dialog-stack">
        {!connected ? (
          <TextField
            ref={inputRef}
            label={t('remote.inviteUri')}
            value={link}
            placeholder="kapibala://pair?…"
            autoComplete="off"
            spellCheck={false}
            disabled={waiting}
            onValueChange={setLink}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) pair();
            }}
          />
        ) : null}
        {target ? (
          <output className="kpbl-row-title-line">
            <span className="truncate">{target.name}</span>
            <StatusDot status={phaseStatus(target)} label={t(phaseLabelKey(target))} showLabel />
            {target.reason ? t('remote.hostsReason', { reason: target.reason }) : null}
          </output>
        ) : null}
        {target?.phase === 'pairing' && list.deviceFingerprint ? (
          <div className="kpbl-row-subline">
            <span>{t('remote.pairingFingerprint')}</span>
            <code className="kpbl-mono-inline">
              {formatShortFingerprint(list.deviceFingerprint)}
            </code>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="kpbl-field-error">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

/** 仅在浮层或表单可见时订阅主机状态；支持底栏图标与顶栏胶囊两种触发形态。 */
export function HostMenu({
  variant = 'icon',
  label,
}: {
  readonly variant?: 'icon' | 'pill';
  readonly label?: string;
} = {}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <AnchoredPopover
        open={open}
        onOpenChange={setOpen}
        placement={variant === 'pill' ? 'bottom-start' : 'top-start'}
        className="kpbl-host-popover"
        trigger={
          variant === 'pill' ? (
            <button
              ref={trigger}
              type="button"
              className="kpbl-host-pill kpbl-no-drag"
              aria-label={t('rail.hosts')}
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              <span className="truncate">{label ?? t('rail.localHost')}</span>
              <Icon name="caret-down" size={12} />
            </button>
          ) : (
            <IconButton
              ref={trigger}
              size="sm"
              icon="hard-drives"
              aria-label={t('rail.hosts')}
              aria-expanded={open}
              active={open}
              className={open ? undefined : 'kpbl-tip'}
              title=""
              data-tooltip={t('rail.hosts')}
              data-tip-side="top"
              onClick={() => setOpen(!open)}
            />
          )
        }
      >
        <HostList
          onClose={() => setOpen(false)}
          onAdd={() => {
            setOpen(false);
            trigger.current?.focus();
            setAdding(true);
          }}
        />
      </AnchoredPopover>
      {adding ? <AddHostDialog onClose={() => setAdding(false)} /> : null}
    </>
  );
}
