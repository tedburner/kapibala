import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { translateDesktop } from '../../shared/i18n/index.js';
import { InboxSection, WorkspaceTree } from '../surfaces/shell/index.js';
import { Badge, Button, EmptyState, IconButton, StatusDot } from '../ui/index.js';
import { RemoteComposerDock } from './RemoteComposerDock.js';
import { RemoteHeaderActions } from './RemoteHeaderActions.js';
import { RemoteRenameBar } from './RemoteRenameBar.js';
import { RemoteSwarmBadge } from './RemoteSwarmBadge.js';
import { RemoteThreadView, type RemoteTranslate } from './RemoteThreadView.js';
import { RemoteWorkbenchDrawer } from './RemoteWorkbenchDrawer.js';
import { createEmbeddedRemoteBridge } from './bridge.js';
import {
  projectRemotePickerOptions,
  projectRemoteSidebar,
  remoteSessionKey,
} from './remote-model.js';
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
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [renaming, setRenaming] = useState<{
    workspaceId: string;
    conversationId: string;
    title: string;
  } | null>(null);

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

  const banner =
    state.reason === 'PROTOCOL_VERSION_MISMATCH'
      ? t('remote.window.versionMismatch')
      : state.error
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
    () =>
      projectRemoteSidebar(
        state.workspaces,
        state.sessionsByWorkspace,
        state.externalSessionsByWorkspace,
      ),
    [state.workspaces, state.sessionsByWorkspace, state.externalSessionsByWorkspace],
  );
  const picker = useMemo(
    () =>
      projectRemotePickerOptions(
        state.models,
        state.providers,
        state.harnesses,
        state.externalSession && state.externalConfigOptions
          ? {
              harnessId: state.externalSession.harnessId,
              configOptions: state.externalConfigOptions,
            }
          : undefined,
      ),
    [
      state.models,
      state.providers,
      state.harnesses,
      state.externalSession,
      state.externalConfigOptions,
    ],
  );
  const effectiveModelId = state.selectedModelId ?? state.defaultModelId;
  const selectedModel = useMemo(
    () => picker.models.find((m) => m.id === effectiveModelId),
    [picker.models, effectiveModelId],
  );
  const activeSessionKey =
    state.workspaceId && state.conversationId
      ? remoteSessionKey(state.workspaceId, state.conversationId, 'native')
      : state.workspaceId && state.externalSessionId
        ? remoteSessionKey(state.workspaceId, state.externalSessionId, 'external')
        : null;
  const hasOpenSession = Boolean(state.conversationId || state.externalSessionId);
  const isDraft = state.draftMode || (!hasOpenSession && connected && state.workspaces.length > 0);
  const externalReadonly =
    state.activeSessionKind === 'external' &&
    Boolean(state.externalSession) &&
    !state.externalSession?.canContinue;
  const composerDisabled = isDraft
    ? !connected || state.workspaces.length === 0 || state.busy
    : !attached || state.busy || externalReadonly;
  const activeWorkspaceName =
    state.workspaces.find((ws) => ws.id === state.workspaceId)?.name ?? '';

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
          <span className="kpbl-rail-actions">
            <IconButton
              size="sm"
              icon="plus"
              aria-label={t('rail.newChat')}
              disabled={!connected || state.workspaces.length === 0}
              title={t('rail.newChat')}
              onClick={() => client.startNewSession()}
            />
          </span>
        </div>
        <div className="kpbl-rail-scroll">
          <InboxSection
            items={sidebar.inboxItems}
            activeSessionKey={activeSessionKey}
            onSelectSession={(sessionKey, workspaceId) => {
              if (sessionKey.startsWith('ext:')) {
                const sessionId = sessionKey.slice(`ext:${workspaceId}:`.length);
                if (sessionId) void client.selectExternalSession(sessionId, workspaceId);
              } else {
                const conversationId = sessionKey.slice(workspaceId.length + 1);
                if (conversationId) void client.selectSession(conversationId, workspaceId);
              }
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
              onNewInWorkspace={(space) => client.startNewSession(space.id)}
              onSelectSession={(node) => {
                if (node.kind === 'external') {
                  void client.selectExternalSession(node.id, node.workspaceId);
                } else {
                  void client.selectSession(node.id, node.workspaceId);
                }
              }}
              onRenameSession={(node) =>
                setRenaming({
                  workspaceId: node.workspaceId,
                  conversationId: node.id,
                  title: node.title,
                })
              }
              onTogglePinSession={(node) =>
                void client.pinSession(node.workspaceId, node.id, !node.pinned)
              }
              onArchiveSession={(node) => void client.archiveSession(node.workspaceId, node.id)}
              onDeleteSession={(node) =>
                void client.deleteSession(node.workspaceId, node.id, node.kind)
              }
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
          <RemoteHeaderActions
            t={t}
            embedded={embedded}
            connected={connected}
            connecting={state.phase === 'connecting'}
            workbenchAvailable={connected && Boolean(state.workspaceId)}
            workbenchOpen={workbenchOpen}
            onToggleWorkbench={() => setWorkbenchOpen((prev) => !prev)}
            onRetry={client.retry}
            onBackToLocal={onBackToLocal}
          />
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

        {renaming ? (
          <RemoteRenameBar
            workspaceId={renaming.workspaceId}
            conversationId={renaming.conversationId}
            title={renaming.title}
            t={t}
            onTitleChange={(value) =>
              setRenaming((prev) => (prev ? { ...prev, title: value } : null))
            }
            onConfirm={() => {
              void client.renameSession(
                renaming.workspaceId,
                renaming.conversationId,
                renaming.title.trim(),
              );
              setRenaming(null);
            }}
            onCancel={() => setRenaming(null)}
          />
        ) : null}

        {hasOpenSession || isDraft ? (
          <>
            {hasOpenSession ? (
              <div className="kpbl-remote-session-header">
                <span className="kpbl-remote-session-title">
                  {state.title ?? activeWorkspaceName}
                </span>
                <span className="kpbl-remote-header-actions">
                  {state.externalSession ? (
                    <Badge tone="info">{state.externalSession.harnessName}</Badge>
                  ) : null}
                  {attached &&
                    state.activeSessionKind !== 'external' &&
                    client.swarmSubscription &&
                    client.bridge && (
                      <RemoteSwarmBadge
                        key={client.swarmSubscription}
                        id={client.swarmSubscription}
                        bridge={client.bridge}
                      />
                    )}
                  {state.running ? (
                    <Badge tone="warning">{t('remote.window.running')}</Badge>
                  ) : null}
                </span>
              </div>
            ) : null}
            <div className="kpbl-remote-stage">
              {hasOpenSession ? (
                <RemoteThreadView
                  sessionKey={activeSessionKey ?? 'remote-session'}
                  harnessKind={state.activeSessionKind}
                  harnessLabel={state.externalSession?.harnessName}
                  messages={state.messages}
                  approvals={state.approvals}
                  externalApprovals={state.externalApprovals}
                  running={state.running}
                  hasRetry={Boolean(state.retryStatus)}
                  truncated={state.truncated}
                  busy={state.busy || !attached}
                  t={t}
                  onLoadEarlier={() => void client.loadEarlier()}
                  onReply={(approval, choice) => void client.reply(approval, choice)}
                  onReplyExternal={(id, optId, cancel) =>
                    void client.replyExternalApproval(id, optId, cancel)
                  }
                  onReport={() => client.dismissError()}
                />
              ) : (
                <div className="kpbl-remote-scroll">
                  <EmptyState
                    title={activeWorkspaceName || t('remote.window.emptyTitle')}
                    description={t('remote.window.composerPlaceholder')}
                  />
                </div>
              )}
            </div>
            <RemoteComposerDock
              bridge={client.bridge}
              activeSessionKey={activeSessionKey}
              workspaceId={state.workspaceId ?? null}
              spaces={sidebar.spaces}
              hasOpenSession={hasOpenSession}
              activeSessionKind={state.activeSessionKind}
              running={state.running}
              disabled={composerDisabled}
              externalReadonly={externalReadonly}
              readonlyLabel={t('remote.window.composerDisabled')}
              models={picker.models}
              providers={picker.providers}
              harnesses={picker.harnesses}
              selectedModel={selectedModel}
              selectedHarness={state.selectedHarness}
              permissionMode={state.permissionMode}
              todos={state.todos}
              retryStatus={state.retryStatus}
              worktreeBranch={state.worktreeBranch}
              onSelectModel={client.selectModel}
              onSelectHarness={client.selectHarness}
              onSelectWorkspace={(space) => client.startNewSession(space.id)}
              onChangePermissionMode={(mode) => void client.setPermissionMode(mode)}
              onSend={client.send}
              onCancel={() => void client.cancelRun()}
            />
          </>
        ) : (
          <EmptyState
            title={t('remote.window.emptyTitle')}
            description={t('remote.window.emptyDesc')}
          />
        )}
      </main>
      {workbenchOpen && connected && state.workspaceId ? (
        <RemoteWorkbenchDrawer
          bridge={client.bridge}
          workspaceId={state.workspaceId}
          conversationId={state.conversationId}
          externalSessionId={state.externalSessionId}
          onClose={() => setWorkbenchOpen(false)}
        />
      ) : null}
    </div>
  );
}
