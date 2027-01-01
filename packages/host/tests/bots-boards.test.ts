import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BoardScheduler, BoardsStore } from '../src/host/boards/index.js';
import { BotRuntime } from '../src/host/bots/runtime.js';
import { createUserSettingsSkeleton, trustProject } from '../src/host/settings.js';
const dirs: string[] = [];
it('收件箱确认校验摘要，跨进程重试不重复建卡，未完成卡只累计观察', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bot-card-'));
  dirs.push(home);
  const root = path.join(home, 'root');
  fs.mkdirSync(root);
  trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
  const r = new BotRuntime({ homeDirectory: home });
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
  const board = s.createBoard({ name: 'Bot', workspaceRoot: root, projectKey });
  if (!board.ok) throw Error(board.message);
  const boardId = board.value.board.id;
  const send = () =>
    r.store.transact((tx) =>
      r.inbox.submit(
        tx,
        { botId, projectKey, taskId: 'cron', sourceSessionId: 'session', sourceRunId: 'run' },
        { stableIssueId: 'lint', title: 'CI', summary: 'private' },
      ),
    );
  const item = send();
  const accept = (op: string, digest = item.contentDigest) =>
    new BotRuntime({ homeDirectory: home }).inbox.acceptDraft(
      op,
      botId,
      item.itemId,
      digest,
      boardId,
    );
  expect(() => accept('bad', 'stale')).toThrow('BOT_INBOX_STALE');
  const result = accept('good');
  expect(accept('good')).toEqual(result);
  expect(store.load().cards).toMatchObject([
    { id: result.cardId, readiness: 'draft', assignee: { kind: 'bot', botId } },
  ]);
  expect(send()).toMatchObject({
    status: 'accepted',
    linkedCardId: result.cardId,
    observationCount: 2,
  });
  expect(r.inbox.list(botId)).toHaveLength(1);
  expect(s.deleteCard(result.cardId)).toBe(false);
});
it('看板 workspaceRoot 为符号链接或路径别名时仍可与受管 Bot 正常匹配建卡', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bot-alias-'));
  dirs.push(home);
  const root = path.join(home, 'real-root');
  const alias = path.join(home, 'alias-root');
  fs.mkdirSync(root);
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
  const r = new BotRuntime({ homeDirectory: home });
  const projectKey = r.projectKey(root);
  const { botId } = r.profiles.create('init', {
    name: 'CI',
    slug: 'ci-alias',
    soul: 'review',
    allowedProjectKeys: [projectKey],
  });
  r.profiles.setStatus('start', botId, 1, 'active');
  const store = new BoardsStore({ homeDirectory: home, projectKey });
  const s = new BoardScheduler({ store });
  // 模拟 macOS /var 符号链接或 Windows 8.3 短路径：看板记录的是未规范化的别名路径。
  const board = s.createBoard({ name: 'AliasBoard', workspaceRoot: alias, projectKey });
  if (!board.ok) throw Error(board.message);
  const boardId = board.value.board.id;
  const item = r.store.transact((tx) =>
    r.inbox.submit(
      tx,
      { botId, projectKey, taskId: 'cron', sourceSessionId: 'session', sourceRunId: 'run' },
      { stableIssueId: 'alias-check', title: 'Alias', summary: 'private' },
    ),
  );
  const result = r.inbox.acceptDraft(
    'accept-alias',
    botId,
    item.itemId,
    item.contentDigest,
    boardId,
  );
  expect(result.cardId).toBeTruthy();
  expect(r.boards.list(projectKey)).toHaveLength(1);
  expect(r.boards.assigned(projectKey, botId)).toHaveLength(1);
});
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-v3-'));
  dirs.push(home);
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  const store = new BoardsStore({ homeDirectory: home, projectKey: 'project' });
  const s = new BoardScheduler({
    store,
    dispatcher: {
      async startCardSession() {
        return { sessionId: 'ordinary' };
      },
      async sendToCardSession() {},
    },
  });
  const board = s.createBoard({
    name: 'CI',
    workspaceRoot: root,
    projectKey: 'project',
    autoClaim: true,
    syncToProject: true,
  });
  if (!board.ok) throw Error(board.message);
  const boardId = board.value.board.id;
  const card = s.createCard({ boardId, title: 'CI', priority: 'high', readiness: 'ready' });
  if (!card.ok) throw Error(card.message);
  const botId = 'bot_21d12e86-e936-477d-acb3-a74ac8834e30';
  const bound = {
    ...card.value,
    assignee: { kind: 'bot', botId } as const,
    sourceKey: 'private-source',
    sourceInboxItemId: 'private-id',
    executionSpec: { kind: 'single' } as const,
  };
  return {
    s,
    root,
    store,
    boardId,
    bound,
    botId,
    shared: path.join(root, '.kapibala', 'boards.json'),
  };
}
it('v3 首写备份、不可降版，共享不含本机标识，旧派发器跳过受管卡', async () => {
  const { s, store, boardId, bound, botId, shared } = setup();
  const before = store.load();
  store.save({ ...before, cards: [bound] });
  expect(store.load().version).toBe(3);
  expect(JSON.parse(fs.readFileSync(`${store.filePath}.v1.backup`, 'utf8'))).toEqual(before);
  const data = fs.readFileSync(shared, 'utf8');
  expect(data).not.toContain(botId);
  expect(data).not.toContain('private-');
  expect(JSON.parse(data)).toMatchObject({
    version: 3,
    boards: [{ cards: [{ assigneeKind: 'bot' }] }],
  });
  expect((await s.claimCard(bound.id, { allowDraftManual: true })).ok).toBe(false);
  const other = s.createCard({ boardId, title: 'Normal', readiness: 'ready' });
  expect(other.ok && (await s.tickAutoClaim(boardId))?.id).toBe(other.ok && other.value.id);
  expect(() => store.save(before)).toThrow('BOARD_LEDGER_STALE');
});
it('在途旧卡阻止升级，共享文件外部变更不能被覆盖', async () => {
  const { s, store, bound, shared } = setup();
  await s.claimCard(bound.id);
  expect(() => store.save({ ...store.load(), cards: [bound] })).toThrow('BOT_BOARD_BUSY');
  expect(store.load().version).toBe(1);
  fs.writeFileSync(shared, '{}');
  expect(() => store.save(store.load())).toThrow('BOARD_SYNC_CONFLICT');
  expect(fs.readFileSync(shared, 'utf8')).toBe('{}');
});
it('未升级账本夹带负责人和未知负责人分支一律拒绝', () => {
  const { store, bound } = setup();
  const ledger = store.load();
  fs.writeFileSync(store.filePath, JSON.stringify({ ...ledger, cards: [bound] }));
  expect(() => store.load()).toThrow('BOARD_LEDGER_UNREADABLE');
  fs.writeFileSync(
    store.filePath,
    JSON.stringify({ ...ledger, version: 3, cards: [{ ...bound, assignee: { kind: 'team' } }] }),
  );
  expect(() => store.load()).toThrow('BOARD_LEDGER_UNREADABLE');
});
