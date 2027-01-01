import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { BotRuntime } from '../src/host/bots/runtime.js';
import { CronService } from '../src/host/cron/service.js';
import { createUserSettingsSkeleton, trustProject } from '../src/host/settings.js';
it('独立巡检节拍原子入队、跨实例不重复，暂停后不补跑，禁用不能试跑', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-sched-'));
  try {
    const root = path.join(home, 'repo');
    fs.mkdirSync(root);
    trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
    const r = new BotRuntime({ homeDirectory: home });
    const key = r.projectKey(root);
    const { botId } = r.profiles.create('init', {
      name: 'CI',
      slug: 'ci',
      soul: 'review',
      allowedProjectKeys: [key],
    });
    r.profiles.setStatus('start', botId, 1, 'active');
    const draft = {
      name: 'watch',
      projectKey: key,
      prompt: 'inspect',
      expression: '* * * * *',
      enabled: true,
    };
    const task = r.schedules.save('save', botId, draft);
    expect(new CronService({ homeDirectory: home }).listTasks()).toHaveLength(0);
    const due = task.nextRunAt!;
    expect(r.schedules.enqueueDue(due)).toEqual([botId]);
    const peer = new BotRuntime({ homeDirectory: home });
    expect(peer.schedules.enqueueDue(due)).toEqual([]);
    expect(r.router.list(botId)).toHaveLength(1);
    expect(r.schedules.list(botId)[0]!.nextRunAt).toBeGreaterThan(due);
    r.profiles.setStatus('pause', botId, 2, 'paused');
    expect(r.router.list(botId)[0]?.status).toBe('cancelled');
    expect(r.schedules.list(botId)[0]?.suspendedByBot).toBe(true);
    expect(r.schedules.enqueueDue(due + 120000)).toEqual([]);
    await expect(r.testSchedule(botId, task.id, 'try')).rejects.toThrow();
    r.profiles.setStatus('resume', botId, 3, 'active');
    expect(r.schedules.list(botId)[0]!.nextRunAt).toBeGreaterThan(due + 120000);
    r.schedules.save(
      'disable',
      botId,
      { ...draft, enabled: false },
      { id: task.id, revision: task.revision },
    );
    await expect(r.testSchedule(botId, task.id, 'try2')).rejects.toThrow('BOT_SCHEDULE_DISABLED');
    expect(r.router.list(botId)).toHaveLength(1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
