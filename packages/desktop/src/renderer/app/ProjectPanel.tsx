import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DesktopAPI, Output, Params } from '../../shared/contracts.js';
import { useI18n } from '../i18n.js';
import { useShellStore } from '../stores/index.js';
import { BoardsStage } from '../surfaces/boards/BoardsStage.js';
import { PlanApprovalCard } from '../surfaces/thread/PlanApprovalCard.js';
import { LspDiagnosticsPanel } from '../surfaces/workbench/LspDiagnosticsPanel.js';
import { Button, Switch } from '../ui/index.js';
import { BotsPanel } from './BotsPanel.js';
import { SwarmDelivery, refreshSwarmDelivery } from './SwarmDelivery.js';
import { TeamsPanel } from './TeamsPanel.js';
import { HostRecoveryBanner, classifyErrorBannerKind, failureMessage } from './desktop-helpers.js';

type Action = Params<'project.tools'>['action'];
type View = Output<'project.tools'>;

/** 工作区变更由外层 key 隔离。通知比动作响应先到时仅安装最新投影，重建统计独立保留。 */
export function ProjectPanel({
  api,
  workspaceId,
  sessionId,
  swarmScope,
  open,
  modeChanged,
}: {
  api: DesktopAPI;
  workspaceId: string;
  sessionId?: string;
  swarmScope?: { branchId: string; sessionKey: string };
  open: (id: string) => void;
  modeChanged: (mode: NonNullable<View['mode']>) => void;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState<'boards' | 'diagnostics' | 'memory' | 'bots' | 'teams'>();
  const [view, setView] = useState<View>();
  const [memory, setMemory] = useState<View['memory']>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const onMode = useRef(modeChanged);
  onMode.current = modeChanged;
  const run = useCallback(
    async (action: Action, settled = false): Promise<boolean> => {
      if (!api.projectTools) return false;
      const token = ++revision.current;
      if (action.type !== 'read') {
        setBusy(true);
        setError('');
      }
      try {
        const result = await api.projectTools({ workspaceId, sessionId, action });
        if (result.memory) setMemory(result.memory);
        if (token === revision.current) setView(result);
        if (settled && result.mode) onMode.current(result.mode);
        return true;
      } catch {
        setError('操作未完成，请检查项目授权、运行状态和工作树配置。');
        return false;
      } finally {
        if (action.type !== 'read') setBusy(false);
      }
    },
    [api, workspaceId, sessionId],
  );
  useEffect(() => {
    const off = api.onEvent((event) => {
      if (event.type === 'project.changed' && event.workspaceId === workspaceId)
        void run({ type: 'read' });
      if (
        event.type === 'run.changed' &&
        event.receipt.sessionId === sessionId &&
        event.receipt.phase === 'idle'
      )
        void run({ type: 'read' }, true);
    });
    void run({ type: 'read' });
    return () => {
      revision.current++;
      off();
    };
  }, [api, workspaceId, sessionId, run]);
  // 原生模态层隔离背景快捷键与 Tab 顺序，项目切换或关闭时把焦点还给入口。
  const opener = useRef<HTMLButtonElement | null>(null);
  const openPanel = (button: HTMLButtonElement, next: NonNullable<typeof page>) => {
    opener.current = button;
    setPage(next);
  };
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!page) {
      opener.current?.focus({ preventScroll: true });
      opener.current = null;
      return;
    }
    if (!node) return;
    node.showModal();
    return () => node.close();
  }, [page]);
  if (!api.projectTools) return null;
  const board = view?.board;
  const plan = view?.plan;
  const review = (
    decision: 'approve' | 'revise' | 'cancel',
    feedback?: string,
    revisedPlan?: string,
  ) =>
    plan &&
    void run({ type: 'review', decision, feedback, revisedPlan, requestId: plan.requestId });
  return (
    <div className="kpbl-no-drag kpbl-project-strip">
      <nav aria-label={t('projectPanel.tools')} className="kpbl-project-tools">
        {api.bots && (
          <Button
            size="sm"
            variant="ghost"
            leadingIcon="brain"
            onClick={(event) => openPanel(event.currentTarget, 'bots')}
          >
            {t('projectPanel.bots')}
          </Button>
        )}
        {api.teams && (
          <Button
            size="sm"
            variant="ghost"
            leadingIcon="brain"
            onClick={(event) => openPanel(event.currentTarget, 'teams')}
          >
            {t('projectPanel.teams')}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          leadingIcon="clipboard-text"
          onClick={(event) => openPanel(event.currentTarget, 'boards')}
        >
          {t('projectPanel.boards')}
          {board?.cards.some((c) => c.needsYou) ? ` · ${t('projectPanel.pending')}` : ''}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          leadingIcon="pulse"
          onClick={(event) => openPanel(event.currentTarget, 'diagnostics')}
        >
          {t('projectPanel.diagnostics')}
          {view?.diagnostics.errorCount ? ` · ${view.diagnostics.errorCount}` : ''}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          leadingIcon="note-pencil"
          onClick={(event) => {
            openPanel(event.currentTarget, 'memory');
            void run({ type: 'stats' });
          }}
        >
          {t('projectPanel.memory')}
        </Button>
      </nav>
      {sessionId && swarmScope && (
        <SwarmDelivery
          key={JSON.stringify([sessionId, swarmScope.branchId])}
          api={api}
          workspaceId={workspaceId}
          sessionId={sessionId}
          branchId={swarmScope.branchId}
          open={() =>
            useShellStore.getState().openWorkbenchTab(swarmScope.sessionKey, { kind: 'swarm' })
          }
        />
      )}
      {error && !page && <p role="alert">{error}</p>}
      {plan && (
        <PlanApprovalCard
          key={plan.requestId}
          {...plan}
          busy={busy}
          onApprove={(text) => review('approve', undefined, text)}
          onRevise={(text) => review('revise', text)}
          onCancel={() => review('cancel')}
        />
      )}
      {page && (
        <dialog
          ref={dialog}
          aria-label={t('projectPanel.dialog')}
          className="kpbl-project-dialog"
          onCancel={() => setPage(undefined)}
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--kpbl-line-subtle)] bg-[var(--kpbl-bg-surface)] px-5 py-3 text-sm">
            <strong className="text-[var(--kpbl-text-base)] font-semibold text-[var(--kpbl-ink-strong)]">
              {
                {
                  memory: t('projectPanel.memory'),
                  diagnostics: t('projectPanel.diagnostics'),
                  boards: t('projectPanel.tasks'),
                  bots: t('projectPanel.bots'),
                  teams: t('projectPanel.teams'),
                }[page]
              }
            </strong>
            <div className="flex items-center gap-3">
              {board && page === 'boards' && (
                <Switch
                  size="sm"
                  label={t('projectPanel.tree')}
                  checked={board.defaultWorktree}
                  onCheckedChange={(defaultWorktree) =>
                    void run({ type: 'settings', defaultWorktree })
                  }
                />
              )}
              <Button size="sm" variant="outline" onClick={() => setPage(undefined)}>
                {t('projectPanel.close')}
              </Button>
            </div>
          </div>
          <div className="kpbl-project-content" data-page={page}>
            {error && (
              <p role="alert" className="kpbl-settings-error mb-3">
                {error}
              </p>
            )}
            {page === 'bots' && <BotsPanel key={workspaceId} workspaceId={workspaceId} api={api} />}
            {page === 'teams' && (
              <TeamsPanel key={workspaceId} workspaceId={workspaceId} api={api} />
            )}
            {page === 'boards' &&
              (board ? (
                <BoardsStage
                  {...board}
                  onToggleAutoClaim={(autoClaim) => void run({ type: 'settings', autoClaim })}
                  onChangeParallel={(parallel) => void run({ type: 'settings', parallel })}
                  onCreateCard={(input) => run({ type: 'create', ...input })}
                  onToggleReadiness={(cardId, readiness) =>
                    void run({ type: 'ready', cardId, readiness })
                  }
                  onClaimCard={(cardId) => void run({ type: 'claim', cardId })}
                  onSwarm={
                    sessionId && swarmScope
                      ? async (cardId, template) => {
                          if (busy) return;
                          const token = ++revision.current;
                          const scope = { workspaceId, sessionId, branchId: swarmScope.branchId };
                          setBusy(true);
                          setError('');
                          try {
                            const { run: current } = await api.run.swarm({
                              ...scope,
                              action: { kind: 'get' },
                            });
                            if (token !== revision.current) return;
                            if (
                              current &&
                              !['ready_for_review', 'cancelled'].includes(current.status)
                            ) {
                              setError('当前分支已有蜂群任务，请先确认或取消已有计划。');
                              return;
                            }
                            await api.run.swarm({
                              ...scope,
                              action: {
                                kind: 'card',
                                cardId,
                                template,
                                expected: current?.id ?? null,
                              },
                            });
                            refreshSwarmDelivery();
                            if (token === revision.current) {
                              useShellStore
                                .getState()
                                .openWorkbenchTab(swarmScope.sessionKey, { kind: 'swarm' });
                              setPage(undefined);
                            }
                          } catch {
                            if (token === revision.current)
                              setError('蜂群预览未创建，请核对卡片、会话和项目状态。');
                          } finally {
                            if (token === revision.current) setBusy(false);
                          }
                        }
                      : undefined
                  }
                  onAcceptCard={(cardId) => void run({ type: 'accept', cardId })}
                  onRejectCard={async (cardId, feedback) => {
                    const target = board.cards.find((c) => c.id === cardId);
                    if (!target?.swarmRunId) return run({ type: 'reject', cardId, feedback });
                    if (!sessionId || !swarmScope) {
                      setError('请先打开原蜂群会话后再打回蜂群卡片。');
                      return false;
                    }
                    if (busy) return false;
                    const token = ++revision.current;
                    const scope = { workspaceId, sessionId, branchId: swarmScope.branchId };
                    setBusy(true);
                    setError('');
                    try {
                      const { run: current } = await api.run.swarm({
                        ...scope,
                        action: { kind: 'get' },
                      });
                      if (token !== revision.current) return false;
                      if (current && !['ready_for_review', 'cancelled'].includes(current.status)) {
                        setError('当前分支已有蜂群任务，请先确认或取消已有计划。');
                        return false;
                      }
                      await api.run.swarm({
                        ...scope,
                        action: {
                          kind: 'reworkCard',
                          cardId,
                          feedback,
                          expected: current?.id ?? null,
                        },
                      });
                      refreshSwarmDelivery();
                      if (token === revision.current) {
                        useShellStore
                          .getState()
                          .openWorkbenchTab(swarmScope.sessionKey, { kind: 'swarm' });
                        setPage(undefined);
                      }
                      return true;
                    } catch {
                      if (token === revision.current)
                        setError('蜂群返工计划未创建，请核对卡片、会话和项目状态。');
                      return false;
                    } finally {
                      if (token === revision.current) setBusy(false);
                    }
                  }}
                  onOpenSession={(id) => {
                    setPage(undefined);
                    open(id);
                  }}
                />
              ) : (
                <Button
                  size="sm"
                  variant="solid"
                  leadingIcon="plus"
                  disabled={busy || !view}
                  onClick={() => void run({ type: 'createBoard', worktree: false })}
                >
                  创建{t('projectPanel.boards')}
                </Button>
              ))}
            {page === 'diagnostics' && view && <LspDiagnosticsPanel {...view.diagnostics} />}
            {page === 'memory' && (
              <div className="space-y-4 text-sm">
                <p>仅索引当前项目的会话和记忆笔记。重建会保留原始文件。</p>
                {memory &&
                  (memory.available ? (
                    <p>
                      {memory.sessionCount} 个会话 · {memory.turnCount} 条消息 · {memory.noteCount}{' '}
                      篇笔记
                    </p>
                  ) : (
                    <p>当前运行时使用文本检索，无法执行 SQL。</p>
                  ))}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !memory?.available}
                  onClick={() => void run({ type: 'rebuild' })}
                >
                  重建索引
                </Button>
              </div>
            )}
          </div>
        </dialog>
      )}
    </div>
  );
}

/** 导航换代时销毁旧窗口投影。后台回执不能覆盖另一会话的权限显示。 */
export function ProjectBanner({
  rt,
  api,
  actions,
}: {
  rt: ReturnType<typeof import('./useDesktopRuntime.js').useDesktopRuntime>;
  api: DesktopAPI;
  actions: ReturnType<typeof import('./useSessionActions.js').useSessionActions>;
}) {
  const errorBannerText = rt.error || rt.facts.error;
  return (
    <>
      {rt.workspace?.trusted && (
        <ProjectPanel
          key={rt.workspace.id + (rt.opened?.sessionId ?? '')}
          api={api}
          workspaceId={rt.workspace.id}
          sessionId={rt.opened?.sessionId}
          swarmScope={
            rt.activeThread &&
            !rt.activeExternal &&
            rt.facts.state?.identity &&
            rt.facts.state.identity.conversationId === rt.opened?.conversationId
              ? {
                  branchId: rt.facts.state.identity.branchId,
                  sessionKey: rt.activeThread.sessionKey,
                }
              : undefined
          }
          open={(id) => void rt.act(() => actions.openConversation(id, rt.workspace!))}
          modeChanged={(mode) =>
            rt.setOpened((prev) =>
              prev && prev.sessionId === rt.opened?.sessionId && prev.configuration.mode !== mode
                ? { ...prev, configuration: { ...prev.configuration, mode } }
                : prev,
            )
          }
        />
      )}
      {errorBannerText ? (
        <HostRecoveryBanner
          message={errorBannerText}
          kind={classifyErrorBannerKind(errorBannerText, Boolean(rt.facts.error))}
          hasOpenSession={Boolean(rt.opened)}
          onDismiss={rt.facts.error ? undefined : () => rt.setError('')}
          onRefreshRun={() => {
            if (rt.opened) void rt.act(() => rt.client.refreshRun(rt.opened!));
          }}
          onResync={() => void rt.act(() => rt.client.resync())}
          onOpenSettings={() => useShellStore.getState().openSettings('providers')}
          onReconnect={() => void api.app.reconnect().catch((e) => rt.setError(failureMessage(e)))}
        />
      ) : null}
    </>
  );
}
