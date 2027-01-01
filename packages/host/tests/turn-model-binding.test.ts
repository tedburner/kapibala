import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  ModelError,
  type ModelProfile,
  WorkspaceLeaseCoordinator,
  assembleCanonicalToolResults,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { createManagedSession } from '../src/host/managed-session.js';
import { createModelBinding } from '../src/host/model-bindings.js';
import { type TurnModelBinding, withTurnModelBinding } from '../src/host/run-options.js';
import {
  type UserSettings,
  createUserSettingsSkeleton,
  saveGlobalSettings,
  trustProject,
} from '../src/host/settings.js';
import type { ViewMessage } from '../src/view-model/index.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

/** 本地 OpenAI 兼容 SSE 桩：记录请求里的模型名，按到达顺序回放序号文本。 */
async function modelServer(
  onTools?: (names: string[]) => void,
  onRequest?: (body: string) => void,
  toolCall?: (turn: number) => { name: string; args: Record<string, string> } | undefined,
): Promise<{ port: number; models: string[] }> {
  const models: string[] = [];
  const server = http.createServer((req, res) => {
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      models.push(String(JSON.parse(body || '{}').model));
      onRequest?.(body);
      onTools?.(
        (JSON.parse(body).tools ?? []).map(
          (tool: { function: { name: string } }) => tool.function.name,
        ),
      );
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const tool = toolCall?.(models.length);
      if (tool)
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl-tool',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${models.length}`,
                      type: 'function',
                      function: { name: tool.name, arguments: JSON.stringify(tool.args) },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
        );
      else
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl-turn',
            choices: [
              { index: 0, delta: { content: `answer ${models.length}` }, finish_reason: 'stop' },
            ],
          })}\n\n`,
        );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, models };
}

afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of tempDirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 各轮助手消息上的模型标签；标签取自已落盘的实际模型 ID，重开会话后依然成立。 */
function turnLabels(messages: readonly ViewMessage[]): (string | undefined)[] {
  return messages.filter((m) => m.role === 'assistant').map((m) => m.turnMeta?.modelLabel);
}

const assistantText = (messages: readonly ViewMessage[]): string =>
  messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.blocks.map((b) => b.text))
    .join('');

const profile = (id: string, name: string, port: number, contextWindow: number): ModelProfile => ({
  id,
  name,
  provider: 'openai-compatible',
  modelName: `${id}-model`,
  baseURL: `http://127.0.0.1:${port}/v1`,
  apiKey: `sk-${id}-key-00000`,
  apiKeyEnv: 'NONE',
  contextWindow,
});

const sessionOptions = (home: string, workspace: string) => ({
  workspaceRoot: workspace,
  homeDirectory: home,
  approvalChannel: { requestApproval: async () => 'deny_once' as const },
  leaseCoordinator: new WorkspaceLeaseCoordinator(),
});

it('显式 Plan 的 Cron 通过真实受管工厂只向模型提供非交互读取工具', async () => {
  const { CronHostRuntime } = await import('../src/host/cron/runtime.js');
  const home = makeTempDir('kpbl-cron-plan-home-');
  const workspaceRoot = makeTempDir('kpbl-cron-plan-root-');
  const menus: string[][] = [];
  const server = await modelServer((names) => menus.push(names));
  saveGlobalSettings(
    {
      ...createUserSettingsSkeleton(),
      defaultModel: 'scheduled',
      profiles: [profile('scheduled', 'Scheduled', server.port, 32000)],
    },
    { homeDir: home },
  );
  trustProject(createUserSettingsSkeleton(), workspaceRoot, { homeDir: home });
  const runtime = new CronHostRuntime({ homeDirectory: home });
  try {
    const task = runtime.service.createTask({
      name: '只读',
      workspaceRoot,
      prompt: 'inspect',
      mode: 'Plan',
      isolation: 'none',
      schedule: { kind: 'manual' },
    });
    const { run } = await runtime.service.runNow(task.id);
    expect(run?.status, run?.error).toBe('completed');
    expect(menus.map((menu) => menu.sort())).toEqual([['glob', 'grep', 'read_file']]);
  } finally {
    runtime.stop();
  }
});

it('Bot 真实会话复用主线程，巡检和任务隔离，重放不计费且预算在模型刷新后仍生效', async () => {
  const { BotRuntime } = await import('../src/host/bots/runtime.js');
  const home = makeTempDir('kpbl-bot-home-');
  const root = makeTempDir('kpbl-bot-root-');
  const menus: string[][] = [];
  const requests: string[] = [];
  const server = await modelServer(
    (names) => menus.push(names),
    (body) => requests.push(body),
  );
  saveGlobalSettings(
    {
      ...createUserSettingsSkeleton(),
      defaultModel: 'bot-test',
      profiles: [profile('bot-test', 'Bot', server.port, 32000)],
    },
    { homeDir: home },
  );
  trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
  const runtime = new BotRuntime({ homeDirectory: home });
  const key = runtime.projectKey(root);
  const { botId } = runtime.profiles.create('create', {
    name: 'CI',
    soul: 'unique-ci-guard',
    slug: 'ci',
    allowedProjectKeys: [key],
  });
  runtime.profiles.setStatus('start', botId, 1, 'active');
  const send = (action: 'home' | 'task' | 'patrol', operationId: string) =>
    runtime.manual({
      botId,
      action,
      operationId,
      surface: 'cli',
      prompt: operationId,
      projectKey: action === 'home' ? undefined : key,
    });
  const first = await send('home', 'hello');
  expect(first.status).toBe('succeeded');
  expect(first.text).toBe('answer 1');
  const patrol = await send('patrol', 'inspect');
  expect(patrol.status).toBe('succeeded');
  expect((await send('patrol', 'inspect')).sessionId).toBe(patrol.sessionId);
  const task = await send('task', 'work');
  expect(task.status).toBe('succeeded');
  expect(new Set([first.sessionId, task.sessionId, patrol.sessionId]).size).toBe(3);
  expect((await send('home', 'again')).sessionId).toBe(first.sessionId);
  expect(requests).toHaveLength(4);
  expect(requests[3]).toContain('hello');
  expect(requests[3]).not.toContain('answer 2');
  expect(requests[1]).toContain('unique-ci-guard');
  expect(menus[0]).toEqual([]);
  expect(menus[1]?.sort()).toEqual(['bot_submit_patrol_suggestion', 'glob', 'grep', 'read_file']);
  expect(menus[2]).toContain('bot_propose_memory');
  expect(menus[2]).not.toContain('memory_write');
  expect(runtime.feed(botId)).toHaveLength(2);
  runtime.profiles.update('limit', botId, 2, {
    dailyBudget: { amount: 1, currency: 'USD', onUnknownPrice: 'block' },
  });
  expect((await send('task', 'unpriced')).status).toBe('failed');
  expect(requests).toHaveLength(4);
});

it('Bot 巡检和任务工具确实入箱，暂停时丢弃在途回答，恢复后主会话串行消费', async () => {
  const { BotRuntime } = await import('../src/host/bots/runtime.js');
  const home = makeTempDir('kpbl-bot-tools-');
  const root = makeTempDir('kpbl-bot-project-');
  const runtime = new BotRuntime({ homeDirectory: home });
  let pause: (() => void) | undefined;
  const server = await modelServer(
    undefined,
    () => pause?.(),
    (turn) => {
      if (turn === 1)
        return {
          name: 'bot_submit_patrol_suggestion',
          args: { stableIssueId: 'ci', title: 'CI', summary: 'broken' } as Record<string, string>,
        };
      if (turn === 3)
        return {
          name: 'bot_propose_memory',
          args: { proposedMarkdown: 'Build with pnpm', rationale: 'CI' } as Record<string, string>,
        };
      return undefined;
    },
  );
  saveGlobalSettings(
    {
      ...createUserSettingsSkeleton(),
      defaultModel: 'ci',
      profiles: [profile('ci', 'CI', server.port, 32000)],
    },
    { homeDir: home },
  );
  trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
  const key = runtime.projectKey(root);
  const { botId } = runtime.profiles.create('create', {
    name: 'CI',
    soul: 'CI',
    slug: 'ci',
    allowedProjectKeys: [key],
  });
  runtime.profiles.setStatus('start', botId, 1, 'active');
  const send = (action: 'task' | 'home' | 'patrol', operationId: string) =>
    runtime.manual({
      botId,
      action,
      operationId,
      surface: 'cli',
      prompt: operationId,
      projectKey: action === 'home' ? undefined : key,
    });
  expect((await send('patrol', 'inspect')).status).toBe('succeeded');
  expect(runtime.inbox.list(botId)).toMatchObject([{ title: 'CI', status: 'pending' }]);
  expect((await send('task', 'work')).status).toBe('succeeded');
  expect(runtime.memory.list(botId)).toMatchObject([
    { proposedMarkdown: 'Build with pnpm', status: 'pending' },
  ]);
  expect(runtime.memory.read(botId, key)).toBe('');
  pause = () => {
    pause = undefined;
    runtime.profiles.setStatus('pause', botId, 2, 'paused');
  };
  expect(await send('task', 'stop')).toMatchObject({ status: 'failed', text: '' });
  expect(JSON.stringify(runtime.feed(botId))).not.toContain('answer 5');
  runtime.profiles.setStatus('resume', botId, 3, 'active');
  const first = send('home', 'hi');
  const queued = await send('home', 'second');
  expect(queued.status).toBe('queued');
  const result = await first;
  expect(result.status).toBe('succeeded');
  expect(runtime.router.list(botId).find((x) => x.triggerId === queued.triggerId)).toMatchObject({
    status: 'succeeded',
    sessionId: result.sessionId,
  });
}, 20000);

it('持锁 Cron 宿主按计划执行 Bot 巡检，试跑不改节拍，普通任务列表不可见', async () => {
  const { BotRuntime } = await import('../src/host/bots/runtime.js');
  const { CronHostRuntime } = await import('../src/host/cron/runtime.js');
  const home = makeTempDir('kpbl-bot-tick-');
  const root = makeTempDir('kpbl-bot-tick-project-');
  const r = new BotRuntime({ homeDirectory: home });
  const menus: string[][] = [];
  const server = await modelServer((names) => menus.push(names));
  saveGlobalSettings(
    {
      ...createUserSettingsSkeleton(),
      defaultModel: 'ci',
      profiles: [profile('ci', 'CI', server.port, 32000)],
    },
    { homeDir: home },
  );
  trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
  const key = r.projectKey(root);
  const { botId } = r.profiles.create('init', {
    name: 'CI',
    slug: 'ci',
    soul: 'review',
    allowedProjectKeys: [key],
  });
  r.profiles.setStatus('start', botId, 1, 'active');
  const task = r.schedules.save('save', botId, {
    name: 'watch',
    projectKey: key,
    prompt: 'inspect',
    expression: '* * * * *',
    enabled: true,
  });
  const cron = new CronHostRuntime({ homeDirectory: home });
  cron.start(600000);
  try {
    expect(cron.service.listTasks()).toHaveLength(0);
    await cron.service.tick(task.nextRunAt);
    expect(r.router.list(botId)).toMatchObject([{ sourceKind: 'cron', status: 'succeeded' }]);
    const next = r.schedules.list(botId)[0]?.nextRunAt;
    expect(next).toBeGreaterThan(task.nextRunAt!);
    expect((await r.testSchedule(botId, task.id, 'test')).status).toBe('succeeded');
    expect(r.schedules.list(botId)[0]?.nextRunAt).toBe(next);
    expect(menus).toHaveLength(2);
    for (const menu of menus)
      expect(menu.sort()).toEqual(['bot_submit_patrol_suggestion', 'glob', 'grep', 'read_file']);
  } finally {
    cron.stop();
  }
}, 20000);

it('Bot 负责人派发先预占 WIP，重复请求不发模型，完成进入待验收', async () => {
  const { BotRuntime } = await import('../src/host/bots/runtime.js');
  const { BoardScheduler, BoardsStore } = await import('../src/host/boards/index.js');
  const home = makeTempDir('kpbl-bot-board-');
  const root = makeTempDir('kpbl-bot-board-project-');
  const r = new BotRuntime({ homeDirectory: home });
  const server = await modelServer();
  saveGlobalSettings(
    {
      ...createUserSettingsSkeleton(),
      defaultModel: 'ci',
      profiles: [profile('ci', 'CI', server.port, 32000)],
    },
    { homeDir: home },
  );
  trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
  const projectKey = r.projectKey(root);
  const { botId } = r.profiles.create('init', {
    name: 'CI',
    slug: 'ci',
    soul: 'review',
    allowedProjectKeys: [projectKey],
  });
  r.profiles.setStatus('start', botId, 1, 'active');
  const store = new BoardsStore({ homeDirectory: home, projectKey });
  const s = new BoardScheduler({ store });
  const board = s.createBoard({
    name: 'CI',
    workspaceRoot: root,
    projectKey,
    parallel: 1,
    defaultWorktree: false,
  });
  if (!board.ok) throw Error(board.message);
  const create = (title: string) => {
    const card = s.createCard({ boardId: board.value.board.id, title });
    if (!card.ok) throw Error(card.message);
    return r.boards.rebind(title, projectKey, card.value.id, card.value.updatedAt, botId);
  };
  const first = create('one');
  const second = create('two');
  const send = (op: string, c: typeof first) =>
    r.claimBoard(op, projectKey, c.cardId, c.updatedAt, botId);
  const running = send('first', first);
  expect(store.load().cards[0]?.column).toBe('doing');
  await expect(send('second', second)).rejects.toThrow('BOARD_WIP_FULL');
  const result = await running;
  expect(result.status).toBe('succeeded');
  expect(store.load().cards[0]).toMatchObject({ column: 'review', sessionId: result.sessionId });
  expect((await send('first', first)).triggerId).toBe(result.triggerId);
  expect(server.models).toHaveLength(1);
  expect((await send('second', second)).status).toBe('succeeded');
}, 20000);
it('Bot 根据已信任的自定义代理派生，重读摘要并求工具交集，定义漂移前不发模型', async () => {
  const { BotRuntime } = await import('../src/host/bots/runtime.js');
  const home = makeTempDir('kpbl-bot-agent-');
  const root = makeTempDir('kpbl-bot-agent-project-');
  const r = new BotRuntime({ homeDirectory: home });
  const menus: string[][] = [];
  const bodies: string[] = [];
  const server = await modelServer(
    (names) => menus.push(names),
    (body) => bodies.push(body),
  );
  saveGlobalSettings(
    {
      ...createUserSettingsSkeleton(),
      defaultModel: 'ci',
      profiles: [profile('ci', 'CI', server.port, 32000)],
    },
    { homeDir: home },
  );
  trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
  const projectKey = r.projectKey(root);
  const dir = path.join(root, '.kapibala', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'reviewer.md');
  fs.writeFileSync(
    file,
    '---\nname: reviewer\ndescription: reviewer\nrole: explore\ntools: [read_file, grep]\n---\nverified-agent-instructions\n',
  );
  const { botId } = await r.createProfile('init', {
    name: 'CI',
    slug: 'ci',
    soul: 'review',
    baseAgentId: 'reviewer',
    allowedProjectKeys: [projectKey],
    deniedTools: ['grep'],
  });
  await r.activate('start', botId, 1);
  const send = (operationId: string) =>
    r.manual({ action: 'task', botId, operationId, projectKey, surface: 'cli', prompt: 'check' });
  expect((await send('one')).status).toBe('succeeded');
  expect(menus[0]).toEqual(['read_file']);
  expect(bodies[0]).toContain('verified-agent-instructions');
  fs.appendFileSync(file, 'changed');
  expect((await send('two')).status).toBe('failed');
  expect(bodies).toHaveLength(1);
  r.profiles.setStatus('pause', botId, 2, 'paused');
  await expect(r.activate('resume', botId, 3)).rejects.toThrow('BOT_AGENT_CHANGED');
}, 20000);
describe('ManagedHostSession 单轮模型绑定', () => {
  it('显式绑定只作用于本轮：请求打到绑定端点，历史标记实际模型，会话配置与下一轮沿用原设置', async () => {
    const home = makeTempDir('kpbl-turn-binding-home-');
    const workspace = makeTempDir('kpbl-turn-binding-ws-');
    const defaultServer = await modelServer();
    const overrideServer = await modelServer();
    const settings: UserSettings = {
      ...createUserSettingsSkeleton(),
      defaultModel: 'turn-default',
      profiles: [
        profile('turn-default', 'Default', defaultServer.port, 32_000),
        profile('turn-override', 'Override', overrideServer.port, 128_000),
      ],
    };
    saveGlobalSettings(settings, { homeDir: home });
    trustProject(createUserSettingsSkeleton(), workspace, { homeDir: home });
    // 与远程发送同一条构造路径：按目录里的档案创建端点一致的只读绑定。
    const override = createModelBinding(settings.profiles[1]!, settings);
    const options = sessionOptions(home, workspace);

    const managed = await createManagedSession(options);
    try {
      await managed.run('first', undefined, withTurnModelBinding({}, override));
      expect(overrideServer.models).toEqual(['turn-override-model']);
      expect(defaultServer.models).toEqual([]);
      expect(assistantText(managed.snapshot().messages)).toBe('answer 1');
      expect(turnLabels(managed.snapshot().messages)).toEqual(['Override']);
      // 绑定不写回会话配置：角色路由与对外配置都保持原样。
      expect(managed.configuration().profileId).toBe('turn-default');
      for (const role of ['default', 'planning', 'execution', 'fast'] as const)
        expect(managed.session.getActiveProfile(role).id).not.toBe('turn-override');

      await managed.run('second');
      expect(defaultServer.models).toEqual(['turn-default-model']);
      expect(overrideServer.models).toEqual(['turn-override-model']);
      expect(turnLabels(managed.snapshot().messages)).toEqual(['Override', 'Default']);
    } finally {
      await managed.dispose();
    }

    // 重开会话：覆写轮的模型标记来自已落盘的实际模型 ID，不依赖进程内状态。
    const reopened = await createManagedSession({
      ...options,
      conversationId: managed.conversationId,
    });
    try {
      expect(turnLabels(reopened.snapshot().messages)).toEqual(['Override', 'Default']);
      expect(reopened.configuration().profileId).toBe('turn-default');
    } finally {
      await reopened.dispose();
    }
  });

  it('绑定不合法、缺凭据或与接力上下文并用时，在追加消息前拒绝且不落到默认模型', async () => {
    const home = makeTempDir('kpbl-turn-binding-home-');
    const workspace = makeTempDir('kpbl-turn-binding-ws-');
    const defaultServer = await modelServer();
    const base = profile('turn-default', 'Default', defaultServer.port, 32_000);
    saveGlobalSettings(
      { ...createUserSettingsSkeleton(), defaultModel: base.id, profiles: [base] },
      { homeDir: home },
    );
    trustProject(createUserSettingsSkeleton(), workspace, { homeDir: home });
    const valid = createModelBinding(base, { profiles: [base] });
    // 缺密钥绑定的形状与宿主占位 Provider 一致：档案有效，但 Provider 明确未就绪。
    const notReady: TurnModelBinding = {
      profile: { ...base, id: 'turn-no-key', name: 'No Key' },
      provider: {
        name: base.provider,
        credentialsReady: false,
        binding: { protocol: base.provider, baseURL: base.baseURL, modelName: base.modelName },
        create(): never {
          throw new Error('未就绪的 Provider 不得被调用');
        },
        assembleToolResults: assembleCanonicalToolResults,
      },
    };
    const malformed = { profile: { id: 'x' } } as unknown as TurnModelBinding;
    const managed = await createManagedSession(sessionOptions(home, workspace));
    try {
      const before = managed.snapshot().messages.length;
      const size = () => managed.snapshot().messages.length;

      const rejected = await managed
        .run('malformed', undefined, withTurnModelBinding({}, malformed))
        .catch((error: unknown) => error);
      expect(rejected).toBeInstanceOf(ModelError);
      expect((rejected as ModelError).code).toBe('MODEL_INVALID_REQUEST');
      expect(size()).toBe(before);

      await expect(
        managed.run('no key', undefined, withTurnModelBinding({}, notReady)),
      ).rejects.toThrow(/requires credentials/);
      expect(size()).toBe(before);
      expect(managed.isBusy()).toBe(false);

      // 接力走预备任务入口，不经主任务运行选项：并用会让绑定被静默丢弃，必须显式拒绝。
      await expect(
        managed.run(
          'handoff',
          undefined,
          withTurnModelBinding({ handoff: { fromTitle: '旧会话', context: '前情提要' } }, valid),
        ),
      ).rejects.toThrow('单轮模型绑定不能与接力上下文同时使用');
      expect(size()).toBe(before);
      expect(defaultServer.models).toEqual([]);

      await managed.run('after rejections');
      expect(defaultServer.models).toEqual([`${base.id}-model`]);
      expect(size()).toBe(before + 2);
    } finally {
      await managed.dispose();
    }
  });
});

it('真实受管会话持久化规划权限，跨工作区不共享历史，看板认领无派发器时不占用名额', async () => {
  const home = makeTempDir('kpbl-modes-');
  const repo = makeTempDir('kpbl-children-');
  const a = path.join(repo, 'a');
  const b = path.join(repo, 'b');
  for (const dir of [a, b, path.join(repo, '.git')]) fs.mkdirSync(dir);
  saveGlobalSettings(
    {
      ...createUserSettingsSkeleton(),
      permissionMode: 'Auto',
      defaultModel: 'local',
      profiles: [profile('local', 'Local', 23456, 32000)],
    },
    { homeDir: home },
  );
  const { BoardScheduler, BoardsStore, SqliteMemoryIndex } = await import('../src/host/index.js');
  const index = new SqliteMemoryIndex({ homeDirectory: home, workspaceRoot: a });
  const scheduler = new BoardScheduler({
    store: new BoardsStore({ homeDirectory: home, projectKey: index.projectKey }),
  });
  const board = scheduler.createBoard({
    name: 'A',
    projectKey: index.projectKey,
    workspaceRoot: a,
  });
  if (!board.ok) throw new Error(board.message);
  const card = scheduler.createCard({
    boardId: board.value.board.id,
    title: 'check',
    readiness: 'ready',
  });
  if (!card.ok) throw new Error(card.message);
  const options = sessionOptions(home, a);
  const first = await createManagedSession(options);
  const sibling = await createManagedSession(sessionOptions(home, b));
  const second = await createManagedSession(options);
  const ctx = { signal: AbortSignal.timeout(10000), rootDir: a };
  try {
    await first.configure({ mode: 'Plan' });
    expect(first.session.getPermissionMode()).toBe('plan');
    expect(first.session.getMode()).toBe('Auto');
    const run = (target: typeof first, tool: string, input: Record<string, unknown> = {}) =>
      target.session.tools.get(tool)!.execute(input, ctx);
    await run(first, 'board_add', { title: 'A' });
    await run(second, 'board_add', { title: 'B' });
    expect(scheduler.listBoards()[0]?.cards.map((c) => c.title)).toEqual(['check', 'A', 'B']);
    await expect(run(second, 'board_claim', { cardId: card.value.id })).rejects.toThrow(
      'dispatch_unavailable',
    );
    expect(scheduler.listBoards()[0]?.counts.doing).toBe(0);
    await expect(run(sibling, 'board_list')).rejects.toThrow();
    expect(JSON.stringify(await run(first, 'history_list'))).toContain(second.conversationId);
    expect(JSON.stringify(await run(sibling, 'history_list'))).not.toContain(first.conversationId);
  } finally {
    await Promise.all([first.dispose(), second.dispose(), sibling.dispose()]);
  }
  const reopen = () => createManagedSession({ ...options, conversationId: first.conversationId });
  const current = await reopen();
  try {
    expect(current.configuration().mode).toBe('Plan');
    await current.configure({ mode: 'Auto' });
  } finally {
    await current.dispose();
  }
  const final = await reopen();
  try {
    expect(final.configuration().mode).toBe('Auto');
  } finally {
    await final.dispose();
  }
});
