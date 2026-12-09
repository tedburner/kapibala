import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../../i18n.js';
import {
  AutomationsStage,
  type DesktopAutomationRun,
  type DesktopAutomationTask,
} from './AutomationsStage.js';

export interface AutomationsStageContainerProps {
  readonly workspaceRoot: string;
  /** 运行历史「打开会话」回调；由外壳装配层注入以跳回对应会话。 */
  readonly onOpenSession?: (sessionId: string) => void;
}

/** 自动化列表轮询间隔；运行中的任务需要刷新状态，失败也不能静默。 */
const AUTOMATION_POLL_INTERVAL_MS = 15_000;

/** 连接 `window.kapibala.automation.*` RPC 并托管桌面「自动化与定时任务」主视图状态。 */
export function AutomationsStageContainer({
  workspaceRoot,
  onOpenSession,
}: AutomationsStageContainerProps) {
  const { t } = useI18n();
  const [tasks, setTasks] = useState<readonly DesktopAutomationTask[]>([]);
  const [runs, setRuns] = useState<readonly DesktopAutomationRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    const api = typeof window !== 'undefined' ? window.kapibala?.automation : undefined;
    if (!api) return;
    setBusy(true);
    try {
      const [taskRes, runRes] = await Promise.all([api.list(), api.history({})]);
      setTasks(taskRes.tasks);
      setRuns(runRes.runs);
      setError('');
    } catch (err) {
      setError(
        t('automations.loadFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusy(false);
    }
  }, [t]);

  useEffect(() => {
    void reload();
    // 定时轮询让运行中/失败状态自动可见，避免用户必须手动刷新才知道结果。
    const timer = setInterval(() => void reload(), AUTOMATION_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [reload]);

  return (
    <AutomationsStage
      tasks={tasks}
      runs={runs}
      busy={busy}
      error={error}
      onDismissError={() => setError('')}
      onOpenSession={onOpenSession}
      onCreateTask={async (input) => {
        const api = window.kapibala?.automation;
        if (!api || !workspaceRoot) return;
        await api.create({ ...input, workspaceRoot });
        await reload();
      }}
      onToggleTask={async (taskId, enabled) => {
        const api = window.kapibala?.automation;
        if (!api) return;
        await api.update({ id: taskId, enabled });
        await reload();
      }}
      onRunNow={async (taskId) => {
        const api = window.kapibala?.automation;
        if (!api) return undefined;
        const res = await api.runNow({ id: taskId });
        await reload();
        return { status: res.status };
      }}
      onDeleteTask={async (taskId) => {
        const api = window.kapibala?.automation;
        if (!api) return;
        await api.delete({ id: taskId });
        await reload();
      }}
    />
  );
}
