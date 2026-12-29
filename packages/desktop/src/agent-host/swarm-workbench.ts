import { swarmPlan } from '@kiturone/kapibala';
import type { SwarmRecord, SwarmService } from '@kiturone/kapibala-host/internal';
import type { Output } from '../shared/contracts.js';
import type { SwarmAction, SwarmView } from '../shared/swarm-contracts.js';

/** 保留每个成员当前代次的成果和最近消息。文本按纯文本展示，避免任意输出撑破单帧。 */
function project(run: SwarmRecord): SwarmView {
  const { state, check } = run;
  return {
    id: run.id,
    goal: state.plan.goal,
    template: state.plan.template,
    status: state.reason === 'AWAITING_APPROVAL' ? 'preview' : state.status,
    reason: state.reason,
    tokens: run.tokens,
    parallel: state.plan.parallel,
    cardId: run.root?.cardId,
    syncPending: Boolean(run.syncPending),
    totalPosts: state.posts.length,
    tasks: state.tasks.map(
      ({ id, member, role, phase, brief, dependsOn, waitingFor, retries, result }) => ({
        id,
        member,
        childSessionId: phase === 'submitted' ? run.childSessions?.[member] : undefined,
        agent: run.bindings?.[member]?.name,
        model: run.models?.[member],
        role,
        phase,
        brief,
        dependsOn,
        waitingFor,
        retries,
        result,
        file: run.isolation?.targets.find((t) => t.member === member)?.path,
      }),
    ),
    posts: state.posts.slice(-32).map(({ seq, from, to, kind, text }) => ({
      seq,
      from,
      to,
      kind,
      text: text.slice(0, 1600),
      clipped: text.length > 1600,
    })),
    check: check && {
      status: check.status,
      command: check.command,
      digest: check.digest,
      elapsedMs: check.elapsedMs,
      exitCode: check.exitCode,
      passed: check.passed,
      total: check.total,
      cases: check.cases,
    },
    application: run.application?.status,
    base: run.isolation?.commit,
    budget: run.budget && {
      maxTokens: run.budget.maxTokens,
      currency: run.budget.currency,
      maxMicros: run.budget.maxMicros,
      tokens: run.budget.tokens,
      micros: run.budget.micros,
      blocked: run.budget.blocked,
    },
    previewDigest: run.previewDigest,
    applicationDigest: run.application?.digest,
    checkpoint: run.application?.checkpoint,
    artifacts: (run.artifacts ?? [])
      .filter((a) =>
        state.tasks.some((t) => t.member === a.member && t.generation === a.generation),
      )
      .map(({ id, member, digest, generation }) => ({ id, member, digest, generation })),
  };
}

/** 创建分支和覆盖文件仅接受各自独立的确认动作，旧面板不能复用已失效的运行或组合摘要。 */
export async function swarmWorkbench(
  service: SwarmService,
  action: SwarmAction,
): Promise<Output<'run.swarm'>> {
  const current = service.snapshot();
  if (action.kind === 'get') return { run: current ? project(current) : null };
  if (action.kind === 'history')
    return {
      run: current ? project(current) : null,
      history: service.history.list(action.offset).map((r) => ({
        id: r.id,
        goal: r.state.plan.goal.slice(0, 500),
        status: r.state.reason === 'AWAITING_APPROVAL' ? 'preview' : r.state.status,
        summary: r.state.tasks.find((t) => t.role === 'verifier')?.result?.slice(0, 2000),
        application: r.application?.status,
        checkpoint: r.application?.checkpoint,
        digest: r.application?.digest,
      })),
    };
  if (action.kind === 'restore') {
    if (current?.id !== action.expected || current.id === action.id) throw new Error('STALE_PLAN');
    await service.undo(action.id, action.digest);
    return { run: project(service.snapshot()!) };
  }
  if (action.kind === 'card')
    return { run: project(service.planCard(action.cardId, action.template, action.expected)) };
  if (action.kind === 'reworkCard')
    return {
      run: project(
        service.reworkCard(action.cardId, action.feedback, action.template, action.expected),
      ),
    };
  if (action.kind === 'auto')
    return { run: project(await service.auto(action.goal, action.expected, action.files)) };
  if (action.kind === 'plan') {
    if ((current?.id ?? null) !== action.expected) throw new Error('STALE_PLAN');
    return {
      run: project(
        service.plan(swarmPlan(action.goal, action.template), undefined, undefined, {
          expected: action.expected,
          tokens: 0,
        }),
      ),
    };
  }
  if (!current || current.id !== action.id) throw new Error('STALE_PLAN');
  switch (action.kind) {
    case 'revise':
      return { run: project(service.revise(action.id, action.member, action.brief)) };
    case 'budget':
      return {
        run: project(service.budget(action.id, action.tokens, action.currency, action.amount)),
      };
    case 'startWritable':
      if (!current.isolation) throw new Error('SWARM_ISOLATION_REQUIRED');
      service.start(action.id, action.confirmBranches);
      break;
    case 'verify':
      await service.verify(
        action.id,
        action.digest,
        action.engine,
        action.files,
        action.repair ? 2 : 0,
      );
      break;
    case 'apply':
      await service.apply(action.id, action.digest);
      break;
    case 'undo':
      await service.undo(action.id, action.digest);
      break;
    case 'start':
      service.start(action.id);
      break;
    case 'post':
      service.post(action.id, action.member, action.text);
      break;
    case 'retry':
      service.control(action.id, 'retry', action.member);
      break;
    case 'sync':
      service.syncCard(action.id);
      break;
    case 'diff': {
      const { parts, artifact } = await service.diff(action.id);
      return { run: project(service.snapshot()!), diff: { parts, digest: artifact.digest } };
    }
    default:
      service.control(action.id, action.kind);
  }
  return { run: project(service.snapshot()!) };
}
