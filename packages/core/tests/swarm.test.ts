import { describe, expect, it } from 'vitest';
import * as core from '../src/index.js';

describe('蜂群计划和认领', () => {
  it('未知成员、悬空依赖、环和自审均在派发前拒绝', () => {
    expect(core.createSwarm).toBeTypeOf('function');
    const plan = core.swarmPlan('调查启动耗时', 'research');
    const first = plan.tasks[0]!;
    for (const dep of ['unknown', first.id, plan.tasks.at(-1)!.id]) {
      expect(() =>
        core.createSwarm({
          ...plan,
          tasks: [{ ...first, dependsOn: [dep] }, ...plan.tasks.slice(1)],
        }),
      ).toThrow();
    }
    expect(() =>
      core.createSwarm({ ...plan, tasks: plan.tasks.map((t) => ({ ...t, member: first.member })) }),
    ).toThrow();
  });
  it('伪造验收、缺少收件人和未知回执都不能推进依赖', () => {
    const run = core.createSwarm(core.swarmPlan('审查', 'review'));
    const worker = core.claimSwarmTask(run)!;
    for (const kind of ['approve', 'unknown', 'ask', 'reject']) {
      expect(() =>
        core.finishSwarmTask(run, worker, { kind, text: '伪造' } as core.SwarmReply),
      ).toThrow('SWARM_INVALID_REPLY');
    }
    expect(run.tasks[0]?.phase).toBe('active');
  });

  it('两次返工后仍打回，停止自动派发并转人工', () => {
    const run = core.createSwarm(core.swarmPlan('审查', 'review', ['核查证据']));
    for (let i = 0; i < 3; i++) {
      const worker = core.claimSwarmTask(run)!;
      core.finishSwarmTask(run, worker, { kind: 'submit', text: '交付' });
      const review = core.claimSwarmTask(run)!;
      core.finishSwarmTask(run, review, { kind: 'reject', to: worker.member, text: '缺失' });
    }
    expect(run.reason).toBe('REVIEW_LIMIT');
    expect(core.claimSwarmTask(run)).toBeUndefined();
  });

  it('并发为一时释放休眠名额，重复答复只唤醒一次，迟到交付无效', () => {
    const run = core.createSwarm({ ...core.swarmPlan('定位慢查询', 'research'), parallel: 1 });
    const a = core.claimSwarmTask(run)!;
    expect(core.claimSwarmTask(run)).toBeUndefined();
    const peer = run.tasks[1]!.member;
    core.finishSwarmTask(run, a, { kind: 'ask', to: peer, text: '证据？' });
    const b = core.claimSwarmTask(run)!;
    expect(b.member).toBe(peer);
    core.finishSwarmTask(run, b, { kind: 'submit', text: '日志' });
    expect(core.finishSwarmTask(run, b, { kind: 'submit', text: '重复' })).toBe(false);
    const resumed = core.claimSwarmTask(run)!;
    expect(resumed.member).toBe(a.member);
    expect(core.finishSwarmTask(run, a, { kind: 'submit', text: '旧回合' })).toBe(false);
    core.finishSwarmTask(run, resumed, { kind: 'submit', text: '报告' });
    const review = core.claimSwarmTask(run)!;
    expect(review.role).toBe('verifier');
    core.finishSwarmTask(run, review, { kind: 'reject', to: a.member, text: '缺少引用' });
    expect(core.claimSwarmTask(run)?.member).toBe(a.member);
    expect(core.finishSwarmTask(run, review, { kind: 'approve', text: '旧验收' })).toBe(false);
  });

  it('活跃期间收到同伴提问仍允许 submit 唤醒同伴，但用户定向补充会阻止旧 submit/approve 直接完结', () => {
    const run = core.createSwarm({ ...core.swarmPlan('分页', 'research'), parallel: 2 });
    const a = core.claimSwarmTask(run)!;
    const b = core.claimSwarmTask(run)!;
    core.finishSwarmTask(run, a, { kind: 'ask', to: b.member, text: '末页字段？' });
    // b 在活跃期间仅收到了 a 的 ask，b 的 submit 仍应生效并唤醒 a
    expect(core.finishSwarmTask(run, b, { kind: 'submit', text: 'hasMore' })).toBe(true);
    expect(run.tasks.find((t) => t.member === b.member)?.phase).toBe('submitted');
    expect(run.tasks.find((t) => t.member === a.member)?.phase).toBe('pending');

    // 执行者活跃期间收到用户补充要求，旧上下文的 submit 必须重新排队
    const a2 = core.claimSwarmTask(run)!;
    core.postSwarmMessage(run, a2.member, '补充检查边界条件');
    expect(core.finishSwarmTask(run, a2, { kind: 'submit', text: '旧报告' })).toBe(true);
    expect(run.tasks.find((t) => t.member === a2.member)?.phase).toBe('pending');
    const a3 = core.claimSwarmTask(run)!;
    expect(a3.member).toBe(a2.member);
    expect(a3.generation).toBe(a2.generation + 1);
    expect(core.finishSwarmTask(run, a3, { kind: 'submit', text: '已含边界条件' })).toBe(true);
    expect(run.tasks.find((t) => t.member === a3.member)?.phase).toBe('submitted');

    // 验证者活跃期间收到用户补充要求，旧上下文的 approve 不得进入 ready_for_review
    const v1 = core.claimSwarmTask(run)!;
    expect(v1.role).toBe('verifier');
    core.postSwarmMessage(run, v1.member, '补充核对兼容性');
    expect(core.finishSwarmTask(run, v1, { kind: 'approve', text: '旧结论通过' })).toBe(true);
    expect(run.status).toBe('running');
    expect(run.tasks.find((t) => t.member === v1.member)?.phase).toBe('pending');

    // 暂停期间用户再次向验证者补充要求，旧回合收尾后转入 paused，恢复后重新派发再批准
    const v2 = core.claimSwarmTask(run)!;
    expect(v2.generation).toBe(v1.generation + 1);
    run.status = 'pausing';
    core.postSwarmMessage(run, v2.member, '暂停期间追加一条核对项');
    expect(core.finishSwarmTask(run, v2, { kind: 'approve', text: '未含新项' })).toBe(true);
    expect(run.status).toBe('paused');
    expect(run.tasks.find((t) => t.member === v2.member)?.phase).toBe('pending');

    run.status = 'running';
    const v3 = core.claimSwarmTask(run)!;
    expect(v3.generation).toBe(v2.generation + 1);
    expect(core.finishSwarmTask(run, v3, { kind: 'approve', text: '全部核对通过' })).toBe(true);
    expect(run.status).toBe('ready_for_review');
  });

  it('ask 拒绝依赖反转、互等环路和失败目标；error 不推进游标；非法消息文本被拒绝', () => {
    const base = core.swarmPlan('依赖测试', 'research');
    const run = core.createSwarm({
      ...base,
      parallel: 2,
      tasks: [
        base.tasks[0]!,
        { ...base.tasks[1]!, dependsOn: [base.tasks[0]!.id] },
        base.tasks[2]!,
      ],
    });
    const up = core.claimSwarmTask(run)!;
    // 上游不能 ask 下游（依赖反转死锁）
    expect(() =>
      core.finishSwarmTask(run, up, { kind: 'ask', to: base.tasks[1]!.member, text: '等下游' }),
    ).toThrow('SWARM_INVALID_REPLY');
    // error 不推进 cursor
    const priorCursor = run.tasks[0]!.cursor;
    core.finishSwarmTask(run, up, { kind: 'error', text: '失败' });
    expect(run.tasks[0]!.cursor).toBe(priorCursor);
    // 非字符串消息被统一拒绝为 SWARM_INVALID_POST
    expect(() => core.postSwarmMessage(run, 'all', undefined as unknown as string)).toThrow(
      'SWARM_INVALID_POST',
    );
  });
});
