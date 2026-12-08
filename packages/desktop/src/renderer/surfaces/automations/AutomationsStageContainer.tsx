import { useCallback, useEffect, useState } from 'react';
import {
  AutomationsStage,
  type DesktopAutomationRun,
  type DesktopAutomationTask,
} from './AutomationsStage.js';

export interface AutomationsStageContainerProps {
  readonly workspaceRoot: string;
}

/** 连接 `window.kapibala.automation.*` RPC 并托管桌面「自动化与定时任务」主视图状态。 */
export function AutomationsStageContainer({ workspaceRoot }: AutomationsStageContainerProps) {
  const [tasks, setTasks] = useState<readonly DesktopAutomationTask[]>([]);
  const [runs, setRuns] = useState<readonly DesktopAutomationRun[]>([]);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const api = typeof window !== 'undefined' ? window.kapibala?.automation : undefined;
    if (!api) return;
    setBusy(true);
    try {
      const [taskRes, runRes] = await Promise.all([api.list(), api.history({})]);
      setTasks(taskRes.tasks);
      setRuns(runRes.runs);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <AutomationsStage
      tasks={tasks}
      runs={runs}
      busy={busy}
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
