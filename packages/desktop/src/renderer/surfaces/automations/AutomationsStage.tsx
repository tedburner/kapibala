import { useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { Badge, Button, EmptyState, Icon, Select, TextArea, TextField } from '../../ui/index.js';

/** 桌面自动化主视图展示的单条任务项（与宿主 `AutomationTask` 同形）。 */
export interface DesktopAutomationTask {
  readonly id: string;
  readonly name: string;
  readonly workspaceRoot: string;
  readonly prompt: string;
  readonly scheduleSummary: string;
  readonly cronExpression?: string;
  readonly enabled: boolean;
  readonly mode: 'Approval' | 'Plan' | 'Auto';
  readonly isolation: 'none' | 'worktree';
  readonly nextRunAt?: number;
}

/** 桌面自动化主视图展示的单条运行历史记录（与宿主 `AutomationRunRecord` 同形）。 */
export interface DesktopAutomationRun {
  readonly runId: string;
  readonly taskId: string;
  readonly trigger: 'schedule' | 'manual';
  readonly status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'skipped_overlap'
    | 'missed';
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly sessionId?: string;
  readonly error?: string;
}

export interface AutomationsStageProps {
  readonly tasks: readonly DesktopAutomationTask[];
  readonly runs: readonly DesktopAutomationRun[];
  readonly busy?: boolean;
  /** 上次加载/操作失败的本地化错误文案；为空表示无错误。 */
  readonly error?: string;
  readonly onCreateTask?: (input: {
    name: string;
    cronExpression: string;
    prompt: string;
    mode: 'Approval' | 'Plan' | 'Auto';
    isolation: 'none' | 'worktree';
  }) => Promise<void> | void;
  readonly onToggleTask?: (taskId: string, enabled: boolean) => Promise<void> | void;
  readonly onRunNow?: (taskId: string) => Promise<{ status: string } | undefined>;
  readonly onDeleteTask?: (taskId: string) => Promise<void> | void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onDismissError?: () => void;
}

function formatRunTime(ts?: number): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

/** 把 RPC/Zod 异常收敛为可展示的短文案，避免抛出 `[object Object]`。 */
function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function statusTone(
  status: DesktopAutomationRun['status'],
): 'success' | 'danger' | 'warning' | 'neutral' {
  if (status === 'completed') return 'success';
  if (status === 'failed' || status === 'interrupted') return 'danger';
  if (status === 'running' || status === 'queued' || status === 'missed') return 'warning';
  return 'neutral';
}

/**
 * 桌面左栏一等「自动化 / 定时任务」主视图。
 *
 * 布局与约束：
 * - 左栏展示全部定时任务（启停开关、下次运行时间、一键「立即试跑」）；
 * - 右栏承载新建/选中任务表单与最近运行历史收件箱（支持直达对应会话）；
 * - 全部颜色消费 `--kpbl-*` 语义令牌，单文件严格控制在 450 行以内。
 */
export function AutomationsStage({
  tasks,
  runs,
  busy = false,
  error,
  onCreateTask,
  onToggleTask,
  onRunNow,
  onDeleteTask,
  onOpenSession,
  onDismissError,
}: AutomationsStageProps) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(tasks[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [cronExpression, setCronExpression] = useState('0 9 * * 1-5');
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'Approval' | 'Plan' | 'Auto'>('Approval');
  const [isolation, setIsolation] = useState<'none' | 'worktree'>('worktree');
  const [notice, setNotice] = useState('');

  const activeTask = useMemo(
    () => tasks.find((t) => t.id === selectedId) ?? tasks[0],
    [selectedId, tasks],
  );
  const activeRuns = useMemo(
    () => (activeTask ? runs.filter((r) => r.taskId === activeTask.id).slice(0, 100) : []),
    [activeTask, runs],
  );

  const statusLabel = (status: DesktopAutomationRun['status']): string => {
    switch (status) {
      case 'queued':
        return t('automations.runStatusQueued');
      case 'running':
        return t('automations.runStatusRunning');
      case 'completed':
        return t('automations.runStatusCompleted');
      case 'failed':
        return t('automations.runStatusFailed');
      case 'interrupted':
        return t('automations.runStatusInterrupted');
      case 'skipped_overlap':
        return t('automations.runStatusSkippedOverlap');
      case 'missed':
        return t('automations.runStatusMissed');
    }
  };

  const handleCreate = async () => {
    if (!onCreateTask || !name.trim() || !prompt.trim()) return;
    setNotice('');
    try {
      await onCreateTask({
        name: name.trim(),
        cronExpression: cronExpression.trim(),
        prompt: prompt.trim(),
        mode,
        isolation,
      });
      setName('');
      setPrompt('');
      setCreating(false);
      setNotice(t('automations.createdNotice'));
    } catch (err) {
      setNotice(t('automations.errorNotice', { message: formatError(err) }));
    }
  };

  return (
    <section
      aria-label={t('automations.title')}
      className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-hidden p-5"
    >
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Icon name="arrows-clockwise" size={18} />
          <h1 className="text-base font-semibold">{t('automations.title')}</h1>
          <Badge tone="neutral">{tasks.length}</Badge>
        </div>
        <Button
          size="sm"
          variant="solid"
          leadingIcon="plus"
          disabled={busy}
          onClick={() => setCreating((v) => !v)}
        >
          {creating ? t('automations.cancelNew') : t('automations.newTask')}
        </Button>
      </header>

      {error ? (
        <output className="kpbl-settings-banner" data-tone="danger">
          <span>{error}</span>
          {onDismissError ? (
            <Button size="xs" variant="ghost" onClick={onDismissError}>
              {t('automations.dismiss')}
            </Button>
          ) : null}
        </output>
      ) : null}

      {notice ? (
        <output className="kpbl-settings-banner" data-tone="success">
          <span>{notice}</span>
        </output>
      ) : null}

      <div className="grid min-h-0 flex-1 grid-cols-[minmax(240px,320px)_minmax(0,1fr)] gap-4 overflow-hidden">
        <aside className="flex min-h-0 flex-col gap-2 overflow-y-auto pr-1">
          {tasks.length === 0 ? (
            <EmptyState
              icon="arrows-clockwise"
              title={t('automations.emptyTitle')}
              description={t('automations.emptyDesc')}
            />
          ) : (
            tasks.map((task) => {
              const selected = activeTask?.id === task.id && !creating;
              return (
                <div
                  key={task.id}
                  className="flex flex-col gap-2 rounded-md border p-3"
                  style={{
                    borderColor: selected ? 'var(--kpbl-accent)' : 'var(--kpbl-line-subtle)',
                    backgroundColor: selected ? 'var(--kpbl-bg-subtle)' : 'var(--kpbl-bg-surface)',
                  }}
                >
                  <button
                    type="button"
                    className="flex items-center justify-between gap-2 text-left"
                    onClick={() => {
                      setCreating(false);
                      setSelectedId(task.id);
                    }}
                  >
                    <span className="truncate font-medium">{task.name}</span>
                    <Badge tone={task.enabled ? 'success' : 'neutral'}>
                      {task.enabled
                        ? t('automations.statusEnabled')
                        : t('automations.statusPaused')}
                    </Badge>
                  </button>
                  <div className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
                    <div>{t('automations.scheduleLabel', { summary: task.scheduleSummary })}</div>
                    <div>
                      {t('automations.nextRunLabel', { time: formatRunTime(task.nextRunAt) })}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={async () => {
                        try {
                          const res = await onRunNow?.(task.id);
                          if (res && res.status === 'duplicate') {
                            setNotice(t('automations.runDuplicateNotice', { name: task.name }));
                          } else if (res && res.status === 'worktree_limit') {
                            setNotice(t('automations.runWorktreeLimitNotice', { name: task.name }));
                          } else {
                            setNotice(t('automations.runStartedNotice', { name: task.name }));
                          }
                        } catch (err) {
                          setNotice(t('automations.errorNotice', { message: formatError(err) }));
                        }
                      }}
                    >
                      {t('automations.runNow')}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void Promise.resolve(onToggleTask?.(task.id, !task.enabled)).catch((err) =>
                          setNotice(t('automations.errorNotice', { message: formatError(err) })),
                        )
                      }
                    >
                      {task.enabled
                        ? t('automations.statusPaused')
                        : t('automations.statusEnabled')}
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </aside>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto pl-1">
          {creating ? (
            <div
              className="flex flex-col gap-3 rounded-md border p-4"
              style={{ borderColor: 'var(--kpbl-line-subtle)' }}
            >
              <h2 className="text-sm font-semibold">{t('automations.createHeading')}</h2>
              <TextField
                label={t('automations.nameLabel')}
                placeholder={t('automations.namePlaceholder')}
                value={name}
                onValueChange={setName}
              />
              <TextField
                label={t('automations.cronLabel')}
                placeholder="0 9 * * 1-5"
                value={cronExpression}
                onValueChange={setCronExpression}
              />
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium">{t('automations.modeLabel')}</span>
                  <Select
                    aria-label={t('automations.modeLabel')}
                    value={mode}
                    options={[
                      { value: 'Approval', label: t('automations.modeApproval') },
                      { value: 'Plan', label: t('automations.modePlan') },
                      { value: 'Auto', label: t('automations.modeAuto') },
                    ]}
                    onValueChange={(v) => setMode(v as 'Approval' | 'Plan' | 'Auto')}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium">{t('automations.isolationLabel')}</span>
                  <Select
                    aria-label={t('automations.isolationLabel')}
                    value={isolation}
                    options={[
                      { value: 'worktree', label: t('automations.isolationWorktree') },
                      { value: 'none', label: t('automations.isolationNone') },
                    ]}
                    onValueChange={(v) => setIsolation(v as 'none' | 'worktree')}
                  />
                </div>
              </div>
              <TextArea
                label={t('automations.promptLabel')}
                placeholder={t('automations.promptPlaceholder')}
                value={prompt}
                onValueChange={setPrompt}
              />
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setCreating(false)}>
                  {t('automations.cancel')}
                </Button>
                <Button
                  variant="solid"
                  size="sm"
                  disabled={busy || !name.trim() || !prompt.trim()}
                  onClick={() => void handleCreate()}
                >
                  {t('automations.saveTask')}
                </Button>
              </div>
            </div>
          ) : activeTask ? (
            <>
              <div
                className="flex flex-col gap-2 rounded-md border p-4"
                style={{ borderColor: 'var(--kpbl-line-subtle)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">{activeTask.name}</h2>
                  {onDeleteTask ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        if (
                          !window.confirm(t('automations.deleteConfirm', { name: activeTask.name }))
                        )
                          return;
                        void Promise.resolve(onDeleteTask(activeTask.id)).catch((err) =>
                          setNotice(t('automations.errorNotice', { message: formatError(err) })),
                        );
                      }}
                    >
                      {t('automations.deleteTask')}
                    </Button>
                  ) : null}
                </div>
                <p className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
                  {t('automations.detailMeta', {
                    mode: activeTask.mode,
                    isolation: activeTask.isolation,
                    summary: activeTask.scheduleSummary,
                  })}
                </p>
                <p className="whitespace-pre-wrap text-sm">{activeTask.prompt}</p>
              </div>

              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">{t('automations.historyHeading')}</h3>
                {activeRuns.length === 0 ? (
                  <p className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
                    {t('automations.historyEmpty')}
                  </p>
                ) : (
                  activeRuns.map((run) => (
                    <div
                      key={run.runId}
                      className="flex items-center justify-between gap-2 rounded border px-3 py-2 text-xs"
                      style={{ borderColor: 'var(--kpbl-line-subtle)' }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <Badge tone={statusTone(run.status)}>{statusLabel(run.status)}</Badge>
                        <span>
                          {run.trigger === 'manual'
                            ? t('automations.triggerManual')
                            : t('automations.triggerSchedule')}
                        </span>
                        <span style={{ color: 'var(--kpbl-ink-subtle)' }}>
                          {formatRunTime(run.startedAt)}
                        </span>
                        {run.error ? (
                          <span className="truncate" style={{ color: 'var(--kpbl-danger)' }}>
                            {run.error}
                          </span>
                        ) : null}
                      </div>
                      {run.sessionId && onOpenSession ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => onOpenSession(run.sessionId!)}
                        >
                          {t('automations.openSession')}
                        </Button>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
