import { expect, it } from 'vitest';
import { compileProposal } from '../src/host/swarm/planning.js';

const proposal = {
  parallel: 2,
  acceptance: '逐项验证接口与调用方',
  workers: [
    { name: 'contract', brief: '核对接口', dependsOn: [] },
    { name: 'client', brief: '分析调用方', dependsOn: ['contract'] },
  ],
};
it('按成员名生成依赖并单独注入验证者，不能由模型指定权限', () => {
  const plan = compileProposal('核对兼容性', 'research', proposal);
  expect(plan.tasks.map((t) => t.dependsOn)).toEqual([[], ['task-1'], ['task-1', 'task-2']]);
  expect(plan.tasks[2]?.brief).toContain(proposal.acceptance);
  expect(plan.tasks[1]?.member).toBe('client');
  for (const patch of [
    { name: 'user' },
    { name: 'client' },
    { dependsOn: ['client'] },
    { dependsOn: ['ghost'] },
    { allowedTools: ['edit_file'] },
    { file: 'src/index.ts' },
  ]) {
    expect(() =>
      compileProposal('核对', 'research', {
        ...proposal,
        workers: [{ ...proposal.workers[0], ...patch }, proposal.workers[1]],
      }),
    ).toThrow();
  }
});
