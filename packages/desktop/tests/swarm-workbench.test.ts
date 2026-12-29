import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DesktopHost } from '../src/agent-host/desktop-host.js';
import { type Output, PARAMS, RESULTS } from '../src/shared/contracts.js';

it('蜂群面板与斜杠命令共享同一计划，旧操作不会停止替换后的计划', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-swarm-ui-'));
  fs.mkdirSync(path.join(home, '.kapibala'));
  fs.writeFileSync(
    path.join(home, '.kapibala', 'settings.json'),
    JSON.stringify({
      defaultModel: 'test',
      profiles: [
        {
          id: 'test',
          name: 'Test',
          provider: 'openai-compatible',
          modelName: 'test',
          baseURL: 'http://127.0.0.1:9',
          apiKeyEnv: 'NONE',
          apiKey: 'only-testing',
        },
      ],
    }),
  );
  const host = new DesktopHost(home, async () => {});
  try {
    const ws = host.workspaces.openDefault();
    host.workspaces.confirm(ws.id, ws.trustToken, true);
    const opened = (await host.dispatch('session.create', {
      workspaceId: ws.id,
    })) as Output<'session.create'>;
    const scope = { workspaceId: ws.id, sessionId: opened.sessionId };
    const request = (action: unknown, branchId = 'main') =>
      host
        .dispatch('run.swarm', { ...scope, branchId, action })
        .then((v) => RESULTS['run.swarm'].parse(v));
    expect((await request({ kind: 'get' })).run).toBeNull();
    const first = (
      await request({ kind: 'plan', template: 'review', goal: '验证权限', expected: null })
    ).run!;
    expect(first.tasks).toHaveLength(3);
    expect(first.status).toBe('preview');
    expect(first.tasks[2]?.dependsOn).toEqual(['task-1', 'task-2']);
    const read = (await host.dispatch('run.command', {
      ...scope,
      input: '/swarm status',
    })) as Output<'run.command'>;
    expect(read.feedback.join('')).toContain(first.id);
    await host.dispatch('run.command', { ...scope, input: '/swarm research 另一个目标' });
    const second = (await request({ kind: 'get' })).run!;
    expect(second.goal).toBe('另一个目标');
    expect((await request({ kind: 'history', offset: 0 })).history?.[0]?.id).toBe(first.id);
    await expect(request({ kind: 'budget', id: first.id, tokens: 100 })).rejects.toThrow();
    await expect(
      request({
        kind: 'restore',
        id: first.id,
        expected: second.id,
        digest: 'a'.repeat(64),
        confirmed: false,
      }),
    ).rejects.toThrow();
    await expect(request({ kind: 'stop', id: first.id })).rejects.toThrow();
    await expect(request({ kind: 'get' }, 'stale')).rejects.toThrow();
    expect((await request({ kind: 'stop', id: second.id })).run?.status).toBe('cancelled');
    await expect(
      request({ kind: 'startWritable', id: second.id, confirmBranches: true }),
    ).rejects.toThrow();
    expect(
      PARAMS['run.swarm'].safeParse({
        ...scope,
        branchId: 'main',
        action: { kind: 'startWritable', id: second.id, confirmBranches: true },
      }).success,
    ).toBe(true);
    for (const action of [
      { kind: 'apply', id: second.id },
      { kind: 'startWritable', id: second.id },
      { kind: 'auto', goal: 'x', expected: null, files: ['a', 'b', 'c', 'd'] },
    ]) {
      expect(PARAMS['run.swarm'].safeParse({ ...scope, branchId: 'main', action }).success).toBe(
        false,
      );
    }
    expect(first).not.toHaveProperty('owner');
    expect(first).not.toHaveProperty('pid');
    expect(
      PARAMS['run.swarm'].safeParse({
        ...scope,
        branchId: 'main',
        action: { kind: 'start', id: second.id, createBranches: true },
      }).success,
    ).toBe(false);
  } finally {
    await host.disconnect();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  }
}, 30000);
