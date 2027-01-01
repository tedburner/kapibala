import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSessionProject } from '@kiturone/kapibala';
import { expect, it } from 'vitest';
import { BotRuntime } from '../src/host/bots/runtime.js';
import { combineBudgetGuards } from '../src/host/bots/swarm.js';
import { createUserSettingsSkeleton, trustProject } from '../src/host/settings.js';

it('Swarm 拒绝同一 Bot 同项兼任写者与验证者，冻结快照在撤权或记忆变更后阻断复用', () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bot-swarm-'));
  try {
    const repo = path.join(homeDirectory, 'repo');
    fs.mkdirSync(repo);
    trustProject(createUserSettingsSkeleton(), repo, { homeDir: homeDirectory });
    const projectKey = resolveSessionProject(repo).projectKey;
    const runtime = new BotRuntime({ homeDirectory });

    const writer = runtime.profiles.create('create-w', {
      name: 'Writer Bot',
      slug: 'writer-bot',
      soul: '负责实现',
      allowedProjectKeys: [projectKey],
    });
    runtime.profiles.setStatus('start-w', writer.botId, writer.profileRevision, 'active');

    const verifier = runtime.profiles.create('create-v', {
      name: 'Verifier Bot',
      slug: 'verifier-bot',
      soul: '负责独立验证',
      allowedProjectKeys: [projectKey],
    });
    runtime.profiles.setStatus('start-v', verifier.botId, verifier.profileRevision, 'active');

    // 写入一条项目记忆供冻结选取
    const proposalId = runtime.memory.propose(
      { botId: writer.botId, sourceSessionId: 's1', sourceTriggerId: 't1', projectKey },
      { targetFile: 'MEMORY.md', proposedMarkdown: '- 始终执行单测', rationale: '规范' },
    );
    runtime.memory.resolve('apply-mem', writer.botId, proposalId, 'apply');

    // 1. 同一 Bot 不能同时作为写者与验证者
    expect(() =>
      runtime.swarm.freeze({
        projectKey,
        memberSources: {
          w: { kind: 'bot', botId: writer.botId, profileRevision: 2 },
          v: { kind: 'bot', botId: writer.botId, profileRevision: 2 },
        },
        assignments: [{ workItemId: 'item-1', writerMemberId: 'w', verifierMemberId: 'v' }],
      }),
    ).toThrow('SWARM_BOT_SELF_VERIFICATION');

    // 2. 不同 Bot 合法冻结并校验通过
    const frozen = runtime.swarm.freeze({
      projectKey,
      memberSources: {
        w: {
          kind: 'bot',
          botId: writer.botId,
          profileRevision: 2,
          memoryRefIds: [`project:${projectKey}:MEMORY.md`],
        },
        v: { kind: 'bot', botId: verifier.botId, profileRevision: 2 },
      },
      assignments: [{ workItemId: 'item-1', writerMemberId: 'w', verifierMemberId: 'v' }],
    });
    expect(frozen.w?.memoryRefs).toHaveLength(1);
    expect(() => runtime.swarm.verify(projectKey, frozen.w!)).not.toThrow();

    // 3. 篡改快照立即被识别为损坏
    expect(() =>
      runtime.swarm.verify(projectKey, { ...frozen.w!, soulDigest: 'tampered' }),
    ).toThrow('BOT_SNAPSHOT_CORRUPTED');

    // 4. 撤销记忆后旧快照立即被阻断复用
    runtime.memory.revert('revert-mem', writer.botId, proposalId);
    expect(() => runtime.swarm.verify(projectKey, frozen.w!)).toThrow('BOT_SNAPSHOT_REVOKED');

    // 5. 暂停验证者 Bot 后其快照也被阻断
    runtime.profiles.setStatus('pause-v', verifier.botId, 2, 'paused');
    expect(() => runtime.swarm.verify(projectKey, frozen.v!)).toThrow('BOT_SNAPSHOT_REVOKED');
  } finally {
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});

it('combineBudgetGuards 嵌套包装 Swarm 与 Bot 守卫，任一层拒绝即阻止底层请求', async () => {
  const order: string[] = [];
  const baseProvider = {
    name: 'mock',
    create: () => {
      order.push('provider');
      return (async function* () {})();
    },
    assembleToolResults: () => [],
  } as unknown as Parameters<NonNullable<ReturnType<typeof combineBudgetGuards>>>[1];
  const profile = { id: 'p', provider: 'openai-compatible', model: 'm' } as never;

  const combined = combineBudgetGuards(
    (_p, inner) => ({
      ...inner,
      create: (req) => {
        order.push('swarm:before');
        try {
          return inner.create(req);
        } catch (err) {
          order.push('swarm:rollback');
          throw err;
        }
      },
    }),
    (_p, inner) => ({
      ...inner,
      create: () => {
        order.push('bot:deny');
        throw Error('BOT_BUDGET_EXCEEDED');
      },
    }),
  );

  const wrapped = combined!(profile, baseProvider);
  expect(() => wrapped.create({} as never)).toThrow('BOT_BUDGET_EXCEEDED');
  expect(order).toEqual(['swarm:before', 'bot:deny', 'swarm:rollback']);
});
