/** 任务以稳定 ID 建边，成员昵称只用于本轮寻址。 */
export interface SwarmTask {
  id: string;
  member: string;
  role: 'worker' | 'stage_reviewer' | 'verifier';
  brief: string;
  dependsOn: string[];
}

/** 模板只描述分工，不能携带工具授权与会话身份。 */
export interface SwarmPlan {
  goal: string;
  template: 'research' | 'review' | 'parallel';
  parallel: number;
  tasks: SwarmTask[];
}

/** 认领代次与返工次数分别计数，休眠后唤醒不占返工额度。 */
export interface SwarmMember extends SwarmTask {
  phase: 'pending' | 'active' | 'parked' | 'submitted' | 'failed';
  generation: number;
  retries: number;
  waitingFor?: string;
  result?: string;
  cursor: number;
  issuedSeq: number;
}

/** 消息公开可读，只有明确寻址的成员会被唤醒。 */
export interface SwarmPost {
  seq: number;
  from: string;
  to: string;
  kind: 'brief' | 'ask' | 'answer' | 'submit' | 'approve' | 'reject' | 'notice' | 'error';
  text: string;
}

/** 单次运行的确定性状态，宿主在独占事务内更新并持久化。 */
export interface SwarmState {
  plan: SwarmPlan;
  tasks: SwarmMember[];
  posts: SwarmPost[];
  status: 'running' | 'pausing' | 'paused' | 'needs_user' | 'ready_for_review' | 'cancelled';
  reason?: string;
}

/** 回执必须绑定原任务与认领代次，拒绝跨回合投递。 */
export type SwarmClaim = Pick<SwarmMember, 'id' | 'member' | 'role' | 'generation'>;

/** 只有验证者可签发验收或打回，正文中的提及从不触发派发。 */
export type SwarmReply =
  | { kind: 'submit' | 'approve' | 'error'; text: string }
  | { kind: 'ask' | 'reject'; to: string; text: string };

/** 生成可先审阅再启动的任务图。每条自定义分工独占一位成员。 */
export function swarmPlan(
  goal: string,
  template: SwarmPlan['template'],
  briefs?: string[],
): SwarmPlan {
  const defaults = {
    research: [
      '定位相关入口、实现与数据流，列出源码依据',
      '独立调查边界、替代解释与反例，列出源码依据',
    ],
    review: [
      '审查正确性、兼容性与回归风险，标注位置',
      '审查权限边界、异常路径与缺失测试，标注位置',
    ],
    parallel: ['按目标实现核心逻辑', '按目标实现独立测试'],
  };
  const jobs = briefs ?? defaults[template];
  const workers = jobs.map((brief, i) => ({
    id: `task-${i + 1}`,
    member: `worker-${i + 1}`,
    role: 'worker' as const,
    brief,
    dependsOn: [],
  }));
  return {
    goal,
    template,
    parallel: 3,
    tasks: [
      ...workers,
      {
        id: 'verify',
        member: 'verifier',
        role: 'verifier',
        brief: '独立核对所有报告与原始证据，列出结论、未验证项和剩余风险',
        dependsOn: workers.map((w) => w.id),
      },
    ],
  };
}

/** 拒绝自审、缺失依赖、环以及未被最终验证者覆盖的成员。 */
export function createSwarm(input: SwarmPlan): SwarmState {
  const plan = structuredClone(input);
  const { goal, tasks, parallel, template } = plan;
  const valid = (text: string, max: number) =>
    typeof text === 'string' && text.trim().length > 0 && text.length <= max;
  const key = (s: string) => typeof s === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(s);
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  if (
    !valid(goal, 8000) ||
    !['research', 'review', 'parallel'].includes(template) ||
    !Number.isInteger(parallel) ||
    parallel < 1 ||
    parallel > 4 ||
    tasks.length < 2 ||
    tasks.length > 7 ||
    !unique(tasks.map((t) => t.id)) ||
    !unique(tasks.map((t) => t.member))
  )
    throw new Error('SWARM_INVALID_PLAN');
  const verifier = tasks.find((t) => t.role === 'verifier');
  if (
    !verifier ||
    tasks.filter((t) => t.role === 'verifier').length !== 1 ||
    verifier.dependsOn.length !== tasks.length - 1
  )
    throw new Error('SWARM_INVALID_VERIFIER');
  const seen = new Set<string>();
  const visit = (id: string, stack: Set<string>) => {
    if (seen.has(id)) return;
    const t = tasks.find((item) => item.id === id);
    if (
      !t ||
      stack.has(id) ||
      !key(t.id) ||
      !key(t.member) ||
      ['user', 'coordinator', 'all', 'monitor'].includes(t.member) ||
      !['worker', 'stage_reviewer', 'verifier'].includes(t.role) ||
      !valid(t.brief, 2000) ||
      !unique(t.dependsOn)
    )
      throw new Error('SWARM_INVALID_GRAPH');
    stack.add(id);
    for (const dep of t.dependsOn) visit(dep, stack);
    stack.delete(id);
    seen.add(id);
  };
  visit(verifier.id, new Set());
  if (seen.size !== tasks.length) throw new Error('SWARM_MISSING_REVIEW');
  return {
    plan,
    status: 'running',
    tasks: tasks.map((t) => ({
      ...t,
      phase: 'pending',
      generation: 0,
      retries: 0,
      cursor: 0,
      issuedSeq: 0,
    })),
    posts: tasks.map((t, i) => ({
      seq: i + 1,
      from: 'coordinator',
      to: t.member,
      kind: 'brief',
      text: t.brief,
    })),
  };
}

/** 仅认领已满足依赖的节点。优先运行有成员正在等待的节点。 */
export function claimSwarmTask(run: SwarmState): SwarmClaim | undefined {
  if (
    run.status !== 'running' ||
    run.tasks.filter((t) => t.phase === 'active').length >= run.plan.parallel
  )
    return;
  const ready = run.tasks.filter(
    (t) =>
      t.phase === 'pending' &&
      t.dependsOn.every((id) => run.tasks.some((d) => d.id === id && d.phase === 'submitted')),
  );
  const t = ready.find((item) => run.tasks.some((w) => w.waitingFor === item.member)) ?? ready[0];
  if (!t) return;
  if (t.generation >= 12) {
    run.status = 'needs_user';
    run.reason = 'TURN_LIMIT';
    return;
  }
  t.phase = 'active';
  t.generation++;
  t.issuedSeq = run.posts.length;
  return { id: t.id, member: t.member, role: t.role, generation: t.generation };
}

/** 人工定向补充允许唤醒休眠成员，公告只展示，已提交的结果需通过返工修订。 */
export function postSwarmMessage(run: SwarmState, to: string, text: string): void {
  const target = run.tasks.find((t) => t.member === to);
  if (
    !['running', 'paused', 'pausing', 'needs_user'].includes(run.status) ||
    (!target && to !== 'all') ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 4000 ||
    target?.phase === 'submitted' ||
    run.posts.length >= 500
  )
    throw new Error('SWARM_INVALID_POST');
  run.posts.push({ seq: run.posts.length + 1, from: 'user', kind: 'notice', to, text });
  if (target?.phase === 'parked') {
    target.phase = 'pending';
    target.waitingFor = undefined;
  }
}

/** 返工撤销下游证据和旧认领，只有尚未交付的依赖链会重算。 */
function invalidate(run: SwarmState, task: SwarmMember) {
  const stale = new Set([task.id]);
  for (let i = 0; i < run.tasks.length; i++)
    for (const t of run.tasks) if (t.dependsOn.some((id) => stale.has(id))) stale.add(t.id);
  for (const item of run.tasks)
    if (stale.has(item.id)) {
      item.phase = 'pending';
      item.result = undefined;
      item.waitingFor = undefined;
    }
}

/** 检测目标是否因依赖边依赖提问者或已失败，防止依赖反转死锁；同级互等交由停滞监控转人工。 */
function canWaitFor(run: SwarmState, from: SwarmMember, target: SwarmMember): boolean {
  if (target.phase === 'failed') return false;
  const visited = new Set<string>();
  const stack = [target];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.id === from.id) return false;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    for (const depId of cur.dependsOn) {
      const dep = run.tasks.find((item) => item.id === depId);
      if (dep) stack.push(dep);
    }
  }
  return true;
}

/** 处理单次受理结果。迟到或重复回执无副作用，异常输出由宿主转为失败。 */
export function finishSwarmTask(run: SwarmState, claim: SwarmClaim, reply: SwarmReply): boolean {
  const t = run.tasks.find((v) => v.id === claim.id);
  if (
    !t ||
    t.phase !== 'active' ||
    t.generation !== claim.generation ||
    t.member !== claim.member ||
    run.status === 'cancelled'
  )
    return false;
  const target = 'to' in reply ? run.tasks.find((v) => v.member === reply.to) : undefined;
  if (
    !['submit', 'approve', 'ask', 'reject', 'error'].includes(reply.kind) ||
    ['ask', 'reject'].includes(reply.kind) !== 'to' in reply ||
    typeof reply.text !== 'string' ||
    !reply.text.trim() ||
    reply.text.length > 16000 ||
    (reply.kind === 'submit' && t.role !== 'worker' && t.role !== 'stage_reviewer') ||
    (reply.kind === 'approve' && t.role !== 'verifier') ||
    (reply.kind === 'reject' && t.role !== 'verifier' && t.role !== 'stage_reviewer') ||
    ('to' in reply && (!target || target === t || target.role !== 'worker')) ||
    (reply.kind === 'ask' &&
      (t.role !== 'worker' ||
        (target && target.phase !== 'submitted' && !canWaitFor(run, t, target))))
  )
    throw new Error('SWARM_INVALID_REPLY');
  const incoming = run.posts.slice(t.issuedSeq).filter((p) => p.to === t.member);
  const arrived = incoming.length > 0;
  // 派发后到达的非 ask 定向消息（如用户补充要求或答复）尚未进入本次执行上下文，禁止旧结论直接完结。
  const unreadNotice = incoming.some((p) => p.kind !== 'ask');
  if (reply.kind !== 'error') t.cursor = t.issuedSeq;
  run.posts.push({
    seq: run.posts.length + 1,
    from: t.member,
    to: target?.member ?? (t.role === 'worker' ? 'verifier' : 'coordinator'),
    kind: reply.kind,
    text: reply.text,
  });
  if (reply.kind === 'error') {
    t.phase = 'failed';
    run.status = 'needs_user';
    run.reason = 'MEMBER_FAILED';
  } else if (reply.kind === 'ask' && target) {
    if (arrived) {
      t.phase = 'pending';
    } else if (target.phase === 'submitted') {
      t.phase = 'pending';
      run.posts.push({
        seq: run.posts.length + 1,
        from: target.member,
        to: t.member,
        kind: 'answer',
        text: target.result!,
      });
    } else {
      t.phase = 'parked';
      t.waitingFor = target.member;
    }
  } else if (reply.kind === 'reject' && target) {
    if (target.retries >= 2) {
      run.status = 'needs_user';
      run.reason = 'REVIEW_LIMIT';
      t.phase = 'failed';
    } else {
      target.retries++;
      invalidate(run, target);
    }
  } else if (unreadNotice) {
    t.phase = 'pending';
  } else {
    t.phase = 'submitted';
    t.result = reply.text;
    for (const peer of run.tasks)
      if (peer.phase === 'parked' && peer.waitingFor === t.member) {
        peer.waitingFor = undefined;
        peer.phase = 'pending';
        run.posts.push({
          seq: run.posts.length + 1,
          from: t.member,
          to: peer.member,
          kind: 'answer',
          text: t.result,
        });
      }
    if (reply.kind === 'approve') run.status = 'ready_for_review';
  }
  if (run.status === 'pausing' && !run.tasks.some((v) => v.phase === 'active'))
    run.status = 'paused';
  return true;
}
