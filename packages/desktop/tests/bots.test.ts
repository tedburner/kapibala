import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BotRuntime,
  createUserSettingsSkeleton,
  trustProject,
} from '@kiturone/kapibala-host/internal';
import { expect, it } from 'vitest';
import { desktopBots } from '../src/agent-host/bots.js';
import { botParams, botResult } from '../src/shared/bots-contracts.js';

it('桌面 Bot 请求拒绝伪造项目，按当前可信根创建和启停，其他项目看不到私有详情', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-desktop-bots-'));
  try {
    const root = path.join(homeDirectory, 'repo');
    const other = path.join(homeDirectory, 'other');
    for (const dir of [root, other]) {
      fs.mkdirSync(dir);
      trustProject(createUserSettingsSkeleton(), dir, { homeDir: homeDirectory });
    }
    const r = new BotRuntime({ homeDirectory });
    const action = {
      type: 'create',
      name: 'CI',
      slug: 'ci',
      soul: 'guard',
      operationId: 'create',
      maxMode: 'Plan',
    };
    expect(
      botParams.safeParse({ workspaceId: 'w', action: { ...action, projectKey: 'fake' } }).success,
    ).toBe(false);
    const exec = async (payload: unknown, dir = root) =>
      botResult.parse(
        await desktopBots(r, dir, botParams.parse({ workspaceId: 'w', action: payload }).action),
      );
    const created = await exec(action);
    expect(created.detail).toMatchObject({ soul: 'guard', status: 'paused', profileRevision: 1 });
    const botId = created.detail!.botId;
    expect(
      (await exec({ type: 'status', botId, status: 'active', operationId: 'start', revision: 1 }))
        .detail?.status,
    ).toBe('active');
    expect((await exec({ type: 'read' }, other)).bots).toHaveLength(0);
    await expect(exec({ type: 'read', botId }, other)).rejects.toThrow('BOT_PROJECT_DENIED');
    expect(JSON.stringify(created)).not.toContain(homeDirectory);

    // 绑定与解绑通道、导出与安全导入（导入后默认暂停且不自动授权当前项目）
    const bound = await exec({
      type: 'bindChannel',
      botId,
      operationId: 'bind-ch',
      revision: 2,
      channel: 'feishu',
      chatId: 'oc_demo',
      mode: 'readonly_qa',
      allowNonOwnerReadonly: true,
    });
    expect(bound.detail?.channels).toHaveLength(1);
    const bindingId = bound.detail!.channels[0]!.bindingId;
    const unbound = await exec({
      type: 'unbindChannel',
      botId,
      operationId: 'unbind-ch',
      revision: 3,
      bindingId,
    });
    expect(unbound.detail?.channels).toHaveLength(0);

    const exported = await exec({ type: 'export', botId });
    expect(exported.exportedJson).toBeTruthy();
    const imported = await exec({
      type: 'import',
      operationId: 'import-copy',
      slug: 'ci-copy',
      templateJson: exported.exportedJson!,
    });
    expect(imported.result?.status).toBe('imported');
    expect(imported.bots.some((b) => b.name === 'CI' && b.botId !== botId)).toBe(false);
  } finally {
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});
