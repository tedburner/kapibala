import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { translateDesktop } from '../../shared/i18n/index.js';
import { InboxSection, WorkspaceTree } from '../surfaces/shell/index.js';
import { Badge, Button, EmptyState, StatusDot } from '../ui/index.js';
import { RemoteComposer } from './RemoteComposer.js';
import type { RemoteTranslate } from './RemoteThreadView.js';
import { RemoteThreadView } from './RemoteThreadView.js';
import { createEmbeddedRemoteBridge, remoteWindowBridge } from './bridge.js';
import { projectRemoteSidebar, remoteSessionKey } from './remote-model.js';
import { useRemoteClient } from './useRemoteClient.js';

export interface RemoteWindowAppProps {
  /** 传入时以主窗口内嵌模式附着该主机；缺省时作为独立远程窗口运行。 */
  readonly hostId?: string;
  readonly platform?: 'darwin' | 'win32' | 'linux';
  readonly onBackToLocal?: () => void;
  readonly hostSwitcher?: ReactNode | ((hostName?: string) => ReactNode);
  readonly railFooter?: ReactNode;
}

/**
 * 远程主机视图组件（同时服务于主窗口内嵌切换与独立远程窗口）。
 *
 * 前置约束：
 * - 数据全部来自绑定主机的投影，视图里没有任何本机会话、终端或工作台入口；
 * - 主窗口内嵌模式切回本机时仅释放端口与订阅，不关闭后台连接。
 */
export function RemoteWindowApp({
  hostId,
  platform,
  onBackToLocal,
  hostSwitcher,
  railFooter,
}: RemoteWindowAppProps = {}) {
  const embedded = Boolean(hostId);
  const embeddedBridge = useMemo(
    () => (hostId ? createEmbeddedRemoteBridge(hostId) : undefined),
    [hostId],
  );
  useEffect(() => {
    return () => {
      embeddedBridge?.close();
    };
  }, [embeddedBridge]);
  const client = useRemoteClient(embeddedBridge, hostId);
  const { state } = client;
  const resolvedPlatform =
    platform ??
    (typeof document !== 'undefined' && document.documentElement.dataset.platform === 'darwin'
      ? 'darwin'
      : 'win32');
  const isMac = resolvedPlatform === 'darwin';
  const locale = state.binding?.locale ?? 'zh-CN';
  const t = useMemo<RemoteTranslate>(
    () => (key, params) => translateDesktop(locale, key, params),
    [locale],
  );
  const [now, setNow] = useState(() => Date.now());

  // 倒计时只在存在待审批时启动：没有审批就不需要每秒重绘整棵树。
  useEffect(() => {
    if (state.approvals.length === 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [state.approvals.length]);

  const connected = state.phase === 'connected';
  const attached = state.attached && connected && !state.loading;
  // `idle` 表示主进程刚建好窗口、尚未发起握手；对用户来说它与「正在连接」无差别。
  const displayed = state.phase === 'idle' ? 'connecting' : state.phase;
  const phaseLabel =
    displayed === 'connected'
      ? t('remote.window.phaseConnected')
      : displayed === 'pairing'
        ? t('remote.window.phasePairing')
        : displayed === 'connecting'
          ? t('remote.window.phaseConnecting')
          : t('remote.window.phaseFailed');
  const statusDot =
    displayed === 'connected'
      ? 'success'
      : displayed === 'failed'
        ? 'danger'
        : displayed === 'pairing'
          ? 'warning'
          : 'running';

  const banner = state.error
    ? t('remote.window.error', { code: state.error })
    : state.phase === 'failed'
      ? state.reason === 'INVITATION_INVALID' ||
        state.reason === 'DEVICE_REVOKED' ||
        state.reason === 'REMOTE_UNAUTHORIZED'
        ? t('remote.pairAgain')
        : t('remote.window.failed', { reason: state.reason ?? 'HOST_UNAVAILABLE' })
      : state.phase === 'pairing'
        ? t('remote.window.pairing')
        : undefined;

  const transportLabel =
    state.phase === 'connected' && state.transport
      ? t(
          state.transport === 'relay'
            ? 'remote.transportRelay'
            : state.transport === 'tailnet'
              ? 'remote.transportTailnet'
              : 'remote.transportLan',
        )
      : undefined;

  const sidebar = useMemo(
    () => projectRemoteSidebar(state.workspaces, state.sessionsByWorkspace),
    [state.workspaces, state.sessionsByWorkspace],
  );
  const activeSessionKey =
    state.workspaceId && state.conversationId
      ? remoteSessionKey(state.workspaceId, state.conversationId)
      : null;

  return (
    <div className="kpbl-app-shell kpbl-remote-root">
      <aside className="kpbl-nav-rail kpbl-remote-rail">
        <div data-macos-inset={isMac ? 'true' : undefined} className="kpbl-rail-topbar kpbl-drag">
          {hostSwitcher ? (
            typeof hostSwitcher === 'function' ? (
              hostSwitcher(state.binding?.hostName)
            ) : (
              hostSwitcher
            )
          ) : (
            <span className="kpbl-rail-brand">
              <span className="kpbl-rail-wordmark">{t('remote.window.title')}</span>
            </span>
          )}
        </div>
        <div className="kpbl-rail-scroll">
          <InboxSection
            items={sidebar.inboxItems}
            activeSessionKey={activeSessionKey}
            onSelectSession={(sessionKey, workspaceId) => {
              const conversationId = sessionKey.slice(workspaceId.length + 1);
              if (conversationId) void client.selectSession(conversationId, workspaceId);
            }}
          />
          {sidebar.spaces.length === 0 ? (
            <p className="kpbl-remote-empty-hint">{t('remote.window.noWorkspace')}</p>
          ) : (
            <WorkspaceTree
              spaces={sidebar.spaces}
              hierarchies={sidebar.hierarchies}
              historiesByWorkspace={sidebar.historiesByWorkspace}
              activeWorkspaceId={state.workspaceId}
              activeSessionKey={activeSessionKey}
              expandedWorkspaces={state.expandedWorkspaces}
              onToggleWorkspace={client.toggleWorkspace}
              onSelectWorkspace={(space) => client.toggleWorkspace(space.id)}
              onSelectSession={(node) => void client.selectSession(node.id, node.workspaceId)}
              onPageChange={(space, page) => client.changeWorkspacePage(space.id, page)}
            />
          )}
        </div>
        {railFooter ? <div className="kpbl-rail-footer">{railFooter}</div> : null}
      </aside>

      <main className="kpbl-shell-main">
        <header className="kpbl-remote-header">
          <div className="kpbl-remote-header-title">
            <StatusDot status={statusDot} label={phaseLabel} />
            <strong>{state.binding?.hostName ?? t('remote.window.unknownHost')}</strong>
            <span className="kpbl-remote-message-state">
              {transportLabel ? `${phaseLabel} · ${transportLabel}` : phaseLabel}
            </span>
          </div>
          <div className="kpbl-remote-header-actions">
            <Button
              variant="ghost"
              size="xs"
              disabled={state.phase === 'connecting'}
              onClick={client.retry}
            >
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
        </header>

        {banner ? (
          <div className="kpbl-settings-banner" data-tone="danger" role="alert">
            <span>{banner}</span>
            {state.error ? (
              <Button variant="ghost" size="xs" onClick={client.dismissError}>
                {t('remote.window.dismiss')}
              </Button>
            ) : null}
          </div>
        ) : null}

        {state.conversationId ? (
          <>
            <div className="kpbl-remote-session-header">
              <span className="kpbl-remote-session-title">{state.title}</span>
              {state.running ? <Badge tone="warning">{t('remote.window.running')}</Badge> : null}
            </div>
            <div className="kpbl-remote-scroll">
              <RemoteThreadView
                messages={state.messages}
                approvals={state.approvals}
                running={state.running}
                truncated={state.truncated}
                busy={state.busy || !attached}
                now={now}
                t={t}
                onLoadEarlier={() => void client.loadEarlier()}
                onReply={(approval, choice) => void client.reply(approval, choice)}
                onReport={() => client.dismissError()}
              />
            </div>
            <RemoteComposer
              key={JSON.stringify([state.workspaceId, state.conversationId, state.confirmed])}
              hostLabel={
                state.binding?.hostName
                  ? transportLabel
                    ? `${t('remote.composerHost', { name: state.binding.hostName })} · ${transportLabel}`
                    : t('remote.composerHost', { name: state.binding.hostName })
                  : undefined
              }
              models={state.models}
              defaultModelId={state.defaultModelId}
              disabled={!attached}
              busy={state.busy}
              t={t}
              onSend={client.send}
            />
          </>
        ) : (
          <EmptyState
            title={t('remote.window.emptyTitle')}
            description={t('remote.window.emptyDesc')}
          />
        )}
      </main>
    </div>
  );
}
