import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { swarmPlan } from '@kiturone/kapibala';
import { expect, it } from 'vitest';
import { SwarmService } from '../src/host/swarm/service.js';
import { SwarmTemplates } from '../src/host/swarm/templates.js';
it('模板不携带原输入、结果或运行权限，复用时重新验证图与代理', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-team-'));
  const templates = new SwarmTemplates(home, home);
  const service = new SwarmService({
    homeDirectory: home,
    projectKey: 'a',
    sessionId: 'b',
    branchId: 'c',
    runner: async () => ({ kind: 'submit', text: 'x' }),
  });
  try {
    const team = {
      template: 'review',
      parallel: 2,
      members: [
        { name: 'api', dependsOn: [] },
        { name: 'ui', dependsOn: ['api'] },
      ],
    };
    templates.put('pair', team);
    expect(() => templates.put('pair', team)).toThrow();
    expect(() => templates.put('../bad', team)).toThrow();
    expect(() => templates.put('bad', { ...team, permissions: ['all'] })).toThrow();
    const plan = await templates.use(service, 'pair', '私有任务', [], null);
    expect(plan.state.tasks[1]?.dependsOn).toEqual(['task-1']);
    expect(() => templates.save('saved', plan)).toThrow();
    plan.state.status = 'ready_for_review';
    templates.save('saved', plan);
    expect(JSON.stringify(templates.read('saved'))).not.toContain('私有任务');
    templates.put('copy', templates.read('saved'));
    templates.put(
      'pair',
      { ...team, members: [{ name: 'reader', agent: 'missing', dependsOn: [] }] },
      true,
    );
    await expect(templates.use(service, 'pair', '新任务', [], plan.id)).rejects.toThrow();
    expect(service.snapshot()?.id).toBe(plan.id);
    expect(templates.list()).toEqual(['copy', 'pair', 'saved']);
    const dir = path.join(home, '.kapibala', 'agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'missing.md'),
      '---\nname: missing\ndescription: Read reports\nmode: subagent\nrole: explore\n---\nCheck inputs.\n',
    );
    const custom = await templates.use(service, 'pair', '分析报告', [], plan.id);
    expect(custom.bindings?.reader?.name).toBe('missing');
    expect(custom.bindings?.reader?.digest).toBeTruthy();
    expect(JSON.stringify(custom)).not.toContain('Check inputs.');
  } finally {
    service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('预览冻结模型配置摘要，启动或恢复前切换模型配置会拒绝执行并要求重新预览', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-model-freeze-'));
  let activeDigest = 'digest-v1';
  let releaseWorker!: () => void;
  const service = new SwarmService({
    homeDirectory: home,
    projectKey: 'a',
    sessionId: 'b',
    branchId: 'c',
    models: () => ({ 'worker-1': activeDigest, verifier: activeDigest }),
    modelDigest: () => activeDigest,
    runner: async (_, claim) => {
      if (claim.role === 'worker') {
        await new Promise<void>((resolve) => {
          releaseWorker = resolve;
        });
        return { kind: 'submit', text: '完成' };
      }
      return { kind: 'approve', text: '通过' };
    },
  });
  try {
    const preview = service.plan(swarmPlan('核对模型冻结', 'research', ['调查实现']));
    expect(preview.modelDigest).toBe('digest-v1');
    // 审批前切换模型配置，启动必须拒绝
    activeDigest = 'digest-v2';
    expect(() => service.start(preview.id)).toThrow('SWARM_MODEL_CHANGED');
    // 重新预览冻结新摘要后可正常启动
    const refreshed = service.plan(
      swarmPlan('核对模型冻结', 'research', ['调查实现']),
      undefined,
      undefined,
      { expected: preview.id, tokens: 0 },
    );
    expect(refreshed.modelDigest).toBe('digest-v2');
    service.start(refreshed.id);
    // 暂停后切换模型配置，恢复执行必须拒绝
    service.control(refreshed.id, 'pause');
    releaseWorker();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.snapshot()?.state.status).toBe('paused');
    activeDigest = 'digest-v3';
    expect(() => service.control(refreshed.id, 'resume')).toThrow('SWARM_MODEL_CHANGED');
  } finally {
    service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
