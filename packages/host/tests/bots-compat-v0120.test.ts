import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CrossProjectSessionCatalog,
  SessionManager,
  resolveSessionProject,
} from '@kiturone/kapibala';
import { expect, it } from 'vitest';
import { BoardScheduler, BoardsStore } from '../src/host/boards/index.js';
import { BotRuntime } from '../src/host/bots/runtime.js';
import { CronService } from '../src/host/cron/service.js';
import { textHistory } from '../src/host/memory/history-source.js';
import { createUserSettingsSkeleton, trustProject } from '../src/host/settings.js';

it('v0.1.20 与 v0.2.0 共享用户目录：旧 Cron、普通会话扫描与历史检索均看不到 Bot 私有数据，Boards v3 隔离生效', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-v0120-compat-'));
  try {
    const repo = path.join(homeDirectory, 'repo');
    fs.mkdirSync(repo);
    trustProject(createUserSettingsSkeleton(), repo, { homeDir: homeDirectory });
    const projectKey = resolveSessionProject(repo).projectKey;

    const runtime = new BotRuntime({ homeDirectory });
    const bot = runtime.profiles.create('create-compat', {
      name: '兼容守卫',
      slug: 'compat-guard',
      soul: '只读巡检',
      allowedProjectKeys: [projectKey],
    });
    runtime.profiles.setStatus('start-compat', bot.botId, bot.profileRevision, 'active');

    // 1. Bot 专属定时任务落在 bots/schedules.json，旧版 CronService 扫描 cron/tasks.json 看不到它
    runtime.schedules.save('save-sched', bot.botId, {
      name: '每日巡检',
      projectKey,
      prompt: '检查变更',
      expression: '0 9 * * *',
      enabled: true,
    });
    const legacyCron = new CronService({ homeDirectory });
    expect(legacyCron.listTasks()).toHaveLength(0);

    // 2. Bot 私有会话目录与普通 SessionManager / CrossProjectSessionCatalog / textHistory 严格隔离
    const botSessionMgr = new SessionManager({
      homeDirectory,
      workspaceRoot: repo,
      projectRootMode: 'exact',
      botId: bot.botId,
    });
    const created = await botSessionMgr.create({
      botMeta: {
        botId: bot.botId,
        role: 'patrol',
        profileRevision: 2,
        memoryEpoch: 0,
        initiator: 'cron',
        assignee: bot.botId,
      },
    });
    expect(created.conversationId).toBeTruthy();
    await created.release();

    const normalMgr = new SessionManager({
      homeDirectory,
      workspaceRoot: repo,
      projectRootMode: 'exact',
    });
    expect((await normalMgr.list()).items).toHaveLength(0);

    const catalog = new CrossProjectSessionCatalog({ homeDirectory });
    expect(await catalog.scanSessions()).toHaveLength(0);

    // 防御纵深：即便误将带 botMeta 的 JSONL 放入普通目录，textHistory 也会跳过它
    const normalProjectDir = path.join(homeDirectory, '.kapibala', 'sessions', projectKey);
    fs.mkdirSync(normalProjectDir, { recursive: true });
    const botBucket = path.dirname(created.metadataPath);
    const botFile = fs.readdirSync(botBucket).find((f) => f.endsWith('.jsonl'));
    expect(botFile).toBeTruthy();
    fs.copyFileSync(path.join(botBucket, botFile!), path.join(normalProjectDir, botFile!));
    expect(textHistory(normalProjectDir)).toHaveLength(0);

    // 3. Boards 升级至 v3 写入 Bot 卡片，保留清晰版本标识以阻断旧宿主误认领
    const store = new BoardsStore({ homeDirectory, projectKey });
    const createdBoard = new BoardScheduler({ store }).createBoard({
      name: '默认看板',
      workspaceRoot: repo,
      projectKey,
    });
    if (!createdBoard.ok) throw Error(createdBoard.message);
    const boardId = createdBoard.value.board.id;
    const item = runtime.store.transact((tx) =>
      runtime.inbox.submit(
        tx,
        { botId: bot.botId, projectKey, taskId: 't1', sourceRunId: 'r1' },
        { stableIssueId: 'iss-1', title: 'CI 告警', summary: '需要排查' },
      ),
    );
    runtime.inbox.acceptDraft('accept-1', bot.botId, item.itemId, item.contentDigest, boardId);
    const rawLedger = JSON.parse(
      fs.readFileSync(
        path.join(homeDirectory, '.kapibala', 'boards', `${projectKey}.json`),
        'utf8',
      ),
    ) as { version: number };
    expect(rawLedger.version).toBe(3);
  } finally {
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});
