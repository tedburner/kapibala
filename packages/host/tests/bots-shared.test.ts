import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { BoardScheduler, BoardsStore } from '../src/host/boards/index.js';
import { BotRuntime } from '../src/host/bots/runtime.js';
import { createUserSettingsSkeleton, trustProject } from '../src/host/settings.js';
it('共享预览重验文件与本机状态，导入不启用自动认领，改派须本地授权，双方修改与删除保留冲突', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-boards-share-'));
  try {
    const root = path.join(home, 'repo');
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(root, '.kapibala'));
    const file = path.join(root, '.kapibala', 'boards.json');
    const save = (title?: string, label = 'CI') =>
      fs.writeFileSync(
        file,
        JSON.stringify({
          version: 3,
          boards: [
            {
              id: 'b_1',
              name: 'Shared',
              autoClaim: true,
              cards: title
                ? [
                    {
                      id: 'c_1',
                      assigneeKind: 'bot',
                      assigneeLabel: label,
                      title,
                      body: 'shared',
                      readiness: 'ready',
                    },
                  ]
                : [],
            },
          ],
        }),
      );
    trustProject(createUserSettingsSkeleton(), root, { homeDir: home });
    const r = new BotRuntime({ homeDirectory: home });
    const key = r.projectKey(root);
    const store = new BoardsStore({ homeDirectory: home, projectKey: key });
    const preview = () => r.boards.preview(key);
    save('alpha');
    const before = preview();
    expect(before.added).toEqual(['c_1']);
    save('beta');
    expect(() => r.boards.importShared('stale', key, before.digest)).toThrow('BOARD_PREVIEW_STALE');
    const apply = (id: string) => r.boards.importShared(id, key, preview().digest);
    apply('first');
    expect(store.load().boards[0]).toMatchObject({ autoClaim: false, syncToProject: false });
    expect(store.load().cards[0]).toMatchObject({
      bindingState: 'unbound_bot',
      readiness: 'draft',
      title: 'beta',
    });
    expect(preview().added).toEqual([]);
    const baseline = fs.readFileSync(store.filePath, 'utf8');
    apply('again');
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(baseline);
    const { botId } = r.profiles.create('create', { name: 'CI', slug: 'ci', soul: 'review' });
    r.profiles.setStatus('start', botId, 1, 'active');
    const bind = () => r.boards.rebind('bind', key, 'c_1', store.load().cards[0]!.updatedAt, botId);
    expect(bind).toThrow('BOT_PROJECT_DENIED');
    r.profiles.update('grant', botId, 2, { allowedProjectKeys: [key] });
    bind();
    expect(store.load().cards[0]?.assignee).toEqual({ kind: 'bot', botId });
    save('gamma');
    apply('third');
    expect(store.load().cards[0]?.assignee).toEqual({ kind: 'bot', botId });
    save('delta', 'Review');
    apply('fourth');
    expect(store.load().cards[0]?.bindingState).toBe('unbound_bot');
    const current = store.load();
    store.save({ ...current, cards: [{ ...current.cards[0]!, title: 'local' }] });
    save('upstream', 'Review');
    expect(preview().conflicts).toEqual(['c_1']);
    expect(() => apply('bad')).toThrow('BOARD_IMPORT_CONFLICT');
    save();
    expect(preview().conflicts).toEqual(['c_1']);
    expect(new BoardScheduler({ store }).deleteCard('c_1')).toBe(false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
