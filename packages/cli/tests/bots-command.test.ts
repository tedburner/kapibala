import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession } from '@kiturone/kapibala';
import { BotRuntime } from '@kiturone/kapibala-host/internal';
import { expect, it } from 'vitest';
import { createDefaultCommandDispatcher } from '../src/commands/assemble.js';
it('/bots 仅本机装配，模板派生默认暂停，编辑检查修订，导入不继承授权', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bots-cli-'));
  try {
    const dispatcher = createDefaultCommandDispatcher();
    const logs: string[] = [];
    const context = {
      session: {} as AgentSession,
      settings: { defaultModel: 'test', profiles: [] },
      output: {
        log: (s: string) => {
          logs.push(s);
        },
        error: () => {},
        write: () => {},
      },
      onModelSwitched: () => {},
      onExit: () => {},
    };
    await dispatcher.dispatch('/bots list', context);
    expect(logs.pop()).toContain('BOT_LOCAL_ONLY');
    const runtime = new BotRuntime({ homeDirectory: home });
    const run = async (cmd: string) => {
      await dispatcher.dispatch(`/bots ${cmd}`, { ...context, bots: () => runtime });
      return logs.pop() ?? '';
    };
    const bot = JSON.parse(await run('create ci ci-diagnosis'));
    expect(bot.status).toBe('paused');
    expect(JSON.parse(await run('edit ci 1 {"name":"Build CI"}')).name).toBe('Build CI');
    expect(await run('start ci 1')).toContain('BOT_REVISION_CONFLICT');
    expect(JSON.parse(await run('start ci 2')).status).toBe('active');
    const raw = await run('export ci');
    expect(raw).not.toContain(bot.botId);
    expect(JSON.parse(await run(`import copy ${raw}`))).toMatchObject({
      status: 'paused',
      allowedProjectKeys: [],
    });
    expect(JSON.parse(await run('pause ci 3')).status).toBe('paused');
    expect(JSON.parse(await run('archive ci 4')).status).toBe('archived');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
