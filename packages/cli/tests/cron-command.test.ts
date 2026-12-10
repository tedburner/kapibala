import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession } from '@kiturone/kapibala';
import { getSharedCronRuntime } from '@kiturone/kapibala-host/internal';
import { expect, it, vi } from 'vitest';
import { cronCommand } from '../src/commands/cron.js';

it('/cron run uses the shared host executor', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cron-cli-'));
  const homeMock = vi.spyOn(os, 'homedir').mockReturnValue(home);
  const onRunTurn = vi.fn(async () => {});
  const { service } = getSharedCronRuntime({ homeDirectory: home, onRunTurn });
  try {
    const task = service.createTask({
      name: 'CLI task',
      workspaceRoot: home,
      prompt: 'check repo',
      schedule: { kind: 'manual' },
      isolation: 'none',
    });
    await cronCommand([`run ${task.id}`], {
      session: {} as AgentSession,
      settings: { defaultModel: 'test', profiles: [] },
      homeDir: home,
      output: { log: () => {}, error: () => {}, write: () => {} },
      onModelSwitched: () => {},
      onExit: () => {},
    });

    expect(onRunTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: task.prompt }));
    expect(service.listRuns(task.id)[0]).toMatchObject({
      status: 'completed',
      sessionId: expect.any(String),
    });
  } finally {
    homeMock.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
