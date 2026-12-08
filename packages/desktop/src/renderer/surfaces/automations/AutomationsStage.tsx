import { useMemo, useState } from 'react';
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
}

function formatRunTime(ts?: number): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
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
  onCreateTask,
  onToggleTask,
  onRunNow,
  onDeleteTask,
  onOpenSession,
}: AutomationsStageProps) {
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

  const handleCreate = async () => {
    if (!onCreateTask || !name.trim() || !prompt.trim()) return;
    setNotice('');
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
    setNotice('已创建定时任务。');
  };

  return (
    <section
      aria-label="自动化与定时任务"
      className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-hidden p-5"
    >
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Icon name="arrows-clockwise" size={18} />
          <h1 className="text-base font-semibold">自动化与定时任务</h1>
          <Badge tone="neutral">{tasks.length}</Badge>
        </div>
        <Button
          size="sm"
          variant="solid"
          leadingIcon="plus"
          disabled={busy}
          onClick={() => setCreating((v) => !v)}
        >
          {creating ? '取消新建' : '新建定时任务'}
        </Button>
      </header>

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
              title="暂无定时任务"
              description="点击右上角「新建定时任务」或在对话中通过 /cron 创建周期巡检。"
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
                      {task.enabled ? '启用' : '暂停'}
                    </Badge>
                  </button>
                  <div className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
                    <div>周期：{task.scheduleSummary}</div>
                    <div>下次：{formatRunTime(task.nextRunAt)}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={async () => {
                        const res = await onRunNow?.(task.id);
                        if (res && res.status === 'duplicate') {
                          setNotice(`任务「${task.name}」正在运行，已跳过重复试跑。`);
                        } else {
                          setNotice(`已触发「${task.name}」立即试跑。`);
                        }
                      }}
                    >
                      立即试跑
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void onToggleTask?.(task.id, !task.enabled)}
                    >
                      {task.enabled ? '暂停' : '启用'}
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
              <h2 className="text-sm font-semibold">新建定时自动化任务</h2>
              <TextField
                label="任务名称"
                placeholder="例如：每日代码健康巡检"
                value={name}
                onValueChange={setName}
              />
              <TextField
                label="5 段 Cron 表达式"
                placeholder="0 9 * * 1-5"
                value={cronExpression}
                onValueChange={setCronExpression}
              />
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium">执行权限模式</span>
                  <Select
                    aria-label="执行权限模式"
                    value={mode}
                    options={[
                      { value: 'Approval', label: 'Approval（默认安全）' },
                      { value: 'Plan', label: 'Plan（只读巡检）' },
                      { value: 'Auto', label: 'Auto（沙箱内自动）' },
                    ]}
                    onValueChange={(v) => setMode(v as 'Approval' | 'Plan' | 'Auto')}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium">工作区隔离</span>
                  <Select
                    aria-label="工作区隔离"
                    value={isolation}
                    options={[
                      { value: 'worktree', label: 'Git Worktree（推荐）' },
                      { value: 'none', label: '当前工作区' },
                    ]}
                    onValueChange={(v) => setIsolation(v as 'none' | 'worktree')}
                  />
                </div>
              </div>
              <TextArea
                label="任务提示词"
                placeholder="输入定时触发时交给 Agent 执行的指令…"
                value={prompt}
                onValueChange={setPrompt}
              />
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setCreating(false)}>
                  取消
                </Button>
                <Button
                  variant="solid"
                  size="sm"
                  disabled={busy || !name.trim() || !prompt.trim()}
                  onClick={() => void handleCreate()}
                >
                  保存任务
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
                      onClick={() => void onDeleteTask(activeTask.id)}
                    >
                      删除任务
                    </Button>
                  ) : null}
                </div>
                <p className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
                  模式：{activeTask.mode} · 隔离：{activeTask.isolation} · 周期：
                  {activeTask.scheduleSummary}
                </p>
                <p className="whitespace-pre-wrap text-sm">{activeTask.prompt}</p>
              </div>

              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">运行历史收件箱（最近 100 条）</h3>
                {activeRuns.length === 0 ? (
                  <p className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
                    尚无运行记录，可点击左侧「立即试跑」验证。
                  </p>
                ) : (
                  activeRuns.map((run) => (
                    <div
                      key={run.runId}
                      className="flex items-center justify-between gap-2 rounded border px-3 py-2 text-xs"
                      style={{ borderColor: 'var(--kpbl-line-subtle)' }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <Badge tone={statusTone(run.status)}>{run.status}</Badge>
                        <span>{run.trigger === 'manual' ? '立即试跑' : '定时触发'}</span>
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
                          打开会话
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
