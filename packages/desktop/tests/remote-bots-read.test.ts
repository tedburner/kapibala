import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSessionProject } from '@kiturone/kapibala';
import {
  BotRuntime,
  createUserSettingsSkeleton,
  trustProject,
} from '@kiturone/kapibala-host/internal';
import { describe, expect, it } from 'vitest';
import { getRemoteBotSummary, listRemoteBots } from '../src/agent-host/remote/bots.js';
import type { RemoteServiceHost } from '../src/agent-host/remote/subscription.js';

describe('远端 bots_read 只读摘要隔离', () => {
  it('仅暴露已授权项目交集内的 Bot 摘要与计数，未授权项目静默省略并拒绝详情', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-remote-bots-'));
    try {
      const repoA = path.join(home, 'repo-a');
      const repoB = path.join(home, 'repo-b');
      fs.mkdirSync(repoA);
      fs.mkdirSync(repoB);
      trustProject(createUserSettingsSkeleton(), repoA, { homeDir: home });
      trustProject(createUserSettingsSkeleton(), repoB, { homeDir: home });
      const keyA = resolveSessionProject(repoA).projectKey;
      const keyB = resolveSessionProject(repoB).projectKey;

      const runtime = new BotRuntime({ homeDirectory: home });
      const visible = runtime.profiles.create('create-visible', {
        name: 'CI 守卫',
        slug: 'ci-guard',
        soul: '巡检',
        allowedProjectKeys: [keyA, keyB],
      });
      runtime.profiles.setStatus('start-v', visible.botId, visible.profileRevision, 'active');
      const hidden = runtime.profiles.create('create-hidden', {
        name: '私有助手',
        slug: 'private-bot',
        soul: '仅限 B',
        allowedProjectKeys: [keyB],
      });
      runtime.profiles.setStatus('start-h', hidden.botId, hidden.profileRevision, 'active');

      // 在项目 A 和项目 B 各自提交一条巡检建议
      runtime.store.transact((tx) => {
        runtime.inbox.submit(
          tx,
          { botId: visible.botId, projectKey: keyA, taskId: 't-a', sourceRunId: 'run-a' },
          { stableIssueId: 'issue-a', title: '项目 A 构建失败', summary: '详细日志' },
        );
        runtime.inbox.submit(
          tx,
          { botId: visible.botId, projectKey: keyB, taskId: 't-b', sourceRunId: 'run-b' },
          { stableIssueId: 'issue-b', title: '项目 B 机密告警', summary: '不应外泄' },
        );
      });

      // 设备仅获授权访问 repoA
      const fakeHost = {
        bots: () => runtime,
        grants: {
          listWorkspaces: () => ({ workspaces: [{ id: 'ws-a', name: 'repo-a' }] }),
        },
        workspaces: {
          get: (id: string) => {
            if (id === 'ws-a') return { root: repoA };
            throw new Error('NOT_FOUND');
          },
        },
      } as unknown as RemoteServiceHost;

      const listed = listRemoteBots(fakeHost, 'dev-1');
      expect(listed.bots).toHaveLength(1);
      expect(listed.bots[0]).toEqual({
        botId: visible.botId,
        name: 'CI 守卫',
        status: 'active',
        activeRuns: 0,
        pendingInboxCount: 1,
        pendingProposalCount: 0,
        recentTitles: ['项目 A 构建失败'],
      });
      expect(JSON.stringify(listed)).not.toContain('项目 B');
      expect(JSON.stringify(listed)).not.toContain(home);

      const single = getRemoteBotSummary(fakeHost, 'dev-1', visible.botId);
      expect(single.bot.botId).toBe(visible.botId);
      expect(() => getRemoteBotSummary(fakeHost, 'dev-1', hidden.botId)).toThrow('FORBIDDEN');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
