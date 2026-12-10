import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AutomationsStage } from '../src/renderer/surfaces/automations/index.js';

describe('M3 Desktop AutomationsStage', () => {
  it('renders scheduled tasks, Run Now action, and run history inbox', () => {
    const html = renderToStaticMarkup(
      <AutomationsStage
        tasks={[
          {
            id: 'auto_12345678',
            name: '每日代码巡检',
            workspaceRoot: '/tmp/ws',
            prompt: '检查今日变更',
            scheduleSummary: '0 9 * * 1-5',
            enabled: true,
            mode: 'Approval',
            isolation: 'worktree',
            nextRunAt: Date.UTC(2026, 11, 9, 1, 0),
          },
        ]}
        runs={[
          {
            runId: 'run_abcdef01',
            taskId: 'auto_12345678',
            trigger: 'manual',
            status: 'completed',
            startedAt: Date.UTC(2026, 11, 8, 1, 0),
            sessionId: 'sess-1',
          },
        ]}
        onOpenSession={() => {}}
      />,
    );
    expect(html).toContain('自动化与定时任务');
    expect(html).toContain('每日代码巡检');
    expect(html).toContain('立即试跑');
    expect(html).toContain('打开会话');
    expect(html).toContain('completed');
  });
});
