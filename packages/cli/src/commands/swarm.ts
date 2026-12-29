import os from 'node:os';
import { swarmPlan } from '@kiturone/kapibala';
import { type SwarmRecord, SwarmTemplates, sessionSwarm } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandDefinition } from './catalog.js';
import type { CommandHandler } from './dispatcher.js';

/** 分工用竖线分隔，始终先预览，不把自然语言误识别为启动授权。 */
export const SWARM_COMMAND_DEFINITION: CommandDefinition = {
  name: 'swarm',
  group: 'session',
  interactionLevel: 'none',
  rawTail: true,
  usage:
    '/swarm auto 目标 [| 文件一 | 文件二] 或 /swarm history [页码或运行ID] 或 /swarm parallel 目标 | 文件 :: 分工 或 /swarm diff 或 /swarm verify <运行ID> <摘要> node|vitest [--repair] <测试文件...> 或 /swarm apply|undo <运行ID> <摘要> 或 /swarm [research|review] [--parallel 1..4] <目标> [| 分工一 | 分工二] 或 /swarm revise <计划ID> @成员 新分工 或 /swarm budget <计划ID> <tokens> [USD|CNY 金额] 或 /swarm template list|show|create|edit|save|copy|use 或 /swarm card <卡片ID> [research|review]|sync|status|board|start <计划ID>|pause|resume|stop|recover|retry <成员>|post @成员 <内容>',
  description: '组织蜂群调研、审查和隔离开发，查看成员消息与组合变更',
  validate: (args) => (args.length > 1 ? '请提供单个任务描述' : undefined),
  mutates: (args) => {
    const first = (args[0]?.trim() ?? '').split(/\s+/, 1)[0] ?? '';
    return !['', 'status', 'board', 'help', 'stop'].includes(first);
  },
};

const statusLabels = {
  running: '执行中',
  paused: '已暂停',
  pausing: '正在暂停',
  needs_user: '需要处理',
  cancelled: '已停止',
  ready_for_review: '等待验收',
};
const phases = {
  parked: '等待答复',
  pending: '排队',
  active: '工作中',
  submitted: '已交付',
  failed: '已中断',
};

function describeCheck(run: SwarmRecord) {
  const check = run.check;
  if (!check) return '仅完成静态复核，未运行测试。';
  const labels = {
    running: '执行中',
    passed: '通过',
    failed: '失败',
    incomplete: '测试不完整',
    timeout: '超时',
    blocked: '执行受阻',
    stale: '组合失效',
    cancelled: '已取消',
  };
  return [
    `组合测试 · ${labels[check.status]} · ${check.command}`,
    `退出码 ${check.exitCode ?? '未知'} · ${check.elapsedMs ?? 0} ms · 通过 ${check.passed ?? '?'}/${check.total ?? '?'}`,
    `组合摘要 ${check.digest}`,
    ...(check.cases ?? []).map(
      (c) => `${c.file} · ${labels[c.status]} · ${c.passed ?? '?'}/${c.total ?? '?'}`,
    ),
    check.outputDigest ? `输出摘要 ${check.outputDigest}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function describeRun(run: SwarmRecord, showBoard: boolean, archived = false) {
  const { state: s } = run;
  const preview = s.reason === 'AWAITING_APPROVAL';
  const lines = [
    `Swarm ${run.id} · ${preview ? '待确认' : statusLabels[s.status]}`,
    s.plan.goal,
    `${run.isolation ? '工作树隔离' : '只读'} · 并发上限 ${s.plan.parallel} · 已记录 ${run.tokens} tokens · ${s.posts.length} 条消息`,
    ...s.tasks.map(
      (t) =>
        `@${t.member} ${preview ? (t.role === 'verifier' ? 'planning' : run.isolation ? 'implement' : 'fast') : phases[t.phase]} · ${t.brief}${t.waitingFor ? ` → @${t.waitingFor}` : ''}${t.retries ? ` · 返工 ${t.retries}` : ''}`,
    ),
  ];
  for (const t of s.tasks)
    if (t.dependsOn.length)
      lines.push(
        `@${t.member} 等待 ${t.dependsOn.map((id) => `@${s.tasks.find((v) => v.id === id)?.member}`).join('、')}`,
      );
  for (const [member, agent] of Object.entries(run.bindings ?? {}))
    lines.push(`@${member} · Agent ${agent.name}`);
  for (const [member, model] of Object.entries(run.models ?? {}))
    lines.push(`@${member} · 计划模型 ${model}`);
  if (run.budget) {
    const b = run.budget;
    lines.push(
      `执行预算（含预留） ${b.tokens}/${b.maxTokens} tokens${b.maxMicros !== undefined ? ` · ${b.currency} ${b.micros / 1e6}/${b.maxMicros / 1e6}` : ''}`,
    );
  }
  if (run.isolation) {
    lines.push(
      `基线 ${run.isolation.commit}，只使用已提交的内容。`,
      ...run.isolation.targets.map((t) => `@${t.member} 仅可编辑 ${t.path}`),
    );
    if (preview)
      lines.push(
        '每次派发、返工和验证会创建并保留独立本地分支和工作树。不会自动提交、合并或修改主工作区。',
      );
    for (const a of run.artifacts ?? [])
      lines.push(`@${a.member} #${a.generation} 工作树 ${a.id} · ${a.branch}`);
    if (run.application) {
      const result = run.application;
      if (result.status === 'reverted') lines.push('已回退，本次应用授权已失效。');
      else {
        lines.push(
          result.status === 'applied'
            ? '已应用到主工作区，未提交。'
            : '应用或撤销未完成，请核对检查点和本地修改。',
        );
        lines.push(
          `检查点 ${result.checkpoint} · 确认恢复请输入 /swarm undo ${run.id} ${result.digest}`,
        );
      }
    } else if (!archived && s.status === 'ready_for_review')
      lines.push('执行 /swarm diff 重新核对并查看组合变更。');
    lines.push(describeCheck(run));
  }
  if (run.root)
    lines.push(
      `看板根卡 ${run.root.cardId} · 首次执行会备份并升级本地看板账本至 v2，旧宿主无法打开该项目看板。`,
    );
  if (run.syncPending && !archived) lines.push('看板状态未同步，请执行 /swarm sync');
  if (preview && !archived)
    lines.push(
      `每项最多返工 2 轮，调用会消耗模型额度。确认执行请输入 /swarm start ${run.id}${run.isolation ? ' --create-branches' : ''}`,
    );
  else if (s.reason) lines.push(`阻塞原因 ${s.reason}`);
  if (showBoard)
    lines.push(...s.posts.map((p) => `#${p.seq} @${p.from} → @${p.to} [${p.kind}] ${p.text}`));
  else if (s.status === 'ready_for_review')
    lines.push(s.tasks.find((t) => t.role === 'verifier')?.result ?? '');
  else if (!preview) lines.push('使用 /swarm board 查看成果与消息');
  return lines.join('\n');
}

/** 管理当前会话分支的蜂群，跨会话和过期预览不能启动。 */
export const swarmCommand: CommandHandler = async (args, ctx) => {
  const out = resolveCommandOutput(ctx);
  const input = args[0]?.trim() ?? '';
  const command = input.split(/\s+/, 1)[0] ?? '';
  const tail = input.slice(command.length).trim();
  if (command === 'help') {
    out.log(SWARM_COMMAND_DEFINITION.usage);
    return;
  }
  const controller = ctx.controller;
  const service = sessionSwarm({
    session: ctx.session,
    runtime: ctx.runtime,
    worktrees: ctx.worktrees,
    homeDir: ctx.homeDir,
    eventLogger: ctx.eventLogger,
    branch: controller ? () => controller.handle.store.getActiveBranchId?.() ?? 'main' : undefined,
  });
  const run = service.snapshot();
  if (command === 'template') {
    const library = new SwarmTemplates(
      ctx.homeDir ?? os.homedir(),
      ctx.projectRoot ?? ctx.session.workspaceRoot,
    );
    const [, verb, name = '', rest = ''] = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/.exec(tail) || [];
    if (!verb || verb === 'list') out.log(library.list().join('\n') || '暂无团队模板');
    else if (verb === 'show') out.log(JSON.stringify(library.read(name)));
    else if (verb === 'use') {
      const [goal, ...files] = rest.split(/\s+\|\s+/).map((v) => v.trim());
      if (!goal) throw new Error('请提供团队任务目标');
      out.log(describeRun(await library.use(service, name, goal, files, run?.id ?? null), false));
    } else {
      if (verb === 'save' && run) library.save(name, run);
      else if (verb === 'copy') library.put(rest, library.read(name));
      else if (verb === 'create' || verb === 'edit')
        library.put(name, JSON.parse(rest), verb === 'edit');
      else throw new Error('用法 /swarm template list|show|create|edit|save|copy|use');
      out.log('团队模板已保存');
    }
    return;
  }
  if (command === 'revise') {
    const args = /^([a-f0-9-]{36})\s+@?([a-z][a-z0-9_-]*)\s+([\s\S]+)$/.exec(tail);
    if (!args) throw new Error('用法 /swarm revise <计划ID> @成员 新分工');
    out.log(describeRun(service.revise(args[1]!, args[2]!, args[3]!), false));
    return;
  }
  if (command === 'budget') {
    const m = /^([a-f0-9-]{36})\s+(\d+)(?:\s+(CNY|USD)\s+(\d+(?:\.\d{1,6})?))?$/.exec(tail);
    if (!m) throw new Error('用法 /swarm budget <计划ID> <Token上限> [CNY|USD 金额]');
    out.log(
      describeRun(
        service.budget(
          m[1]!,
          Number(m[2]),
          m[3] as 'CNY' | 'USD' | undefined,
          m[4] ? Number(m[4]) : undefined,
        ),
        false,
      ),
    );
    return;
  }
  if (command === 'history') {
    if (!tail || /^\d+$/.test(tail)) {
      const records = service.history.list((Number(tail || 1) - 1) * 20);
      out.log(
        records
          .map((r) =>
            [r.id, r.state.plan.goal, r.application?.status ?? r.state.status].join(' · '),
          )
          .join('\n') || '没有更多历史记录',
      );
    } else {
      const archived = service.history.read(tail);
      if (!archived) throw new Error('未找到历史运行');
      out.log(describeRun(archived, true, true));
    }
    return;
  }
  const inPlanMode = () =>
    ctx.session.getMode() === 'Plan' || ctx.session.getPermissionMode?.() === 'plan';
  if (command === 'verify') {
    if (inPlanMode()) throw new Error('当前会话的 Plan 权限禁止执行测试，请先检查会话权限');
    const match = /^([a-f0-9-]{36})\s+([a-f0-9]{64})\s+(node|vitest)\s+(\S+(?:\s+\S+)*)$/.exec(
      tail,
    );
    if (!match) throw new Error('用法 /swarm verify <运行ID> <组合摘要> node|vitest <测试文件>');
    const files = match[4]!.split(/\s+/);
    const repair = files[0] === '--repair';
    if (repair) files.shift();
    await service.verify(match[1]!, match[2]!, match[3]!, files, repair ? 2 : 0);
    out.log(describeRun(service.snapshot()!, false));
    return;
  }
  if (command === 'apply' || command === 'undo') {
    if (inPlanMode()) throw new Error('当前会话的 Plan 权限禁止写入主工作区，请先检查会话权限');
    const args = /^([a-f0-9-]{36})\s+([a-f0-9]{64})$/.exec(tail);
    if (!args) throw new Error(`用法 /swarm ${command} <运行ID> <组合摘要>`);
    try {
      if (command === 'apply') await service.apply(args[1]!, args[2]!);
      else await service.undo(args[1]!, args[2]!);
    } catch (error) {
      const code =
        error instanceof Error && /^SWARM_[A-Z_]+$/.test(error.message)
          ? error.message
          : 'SWARM_WRITE_BLOCKED';
      throw new Error(`${code}，请核对 /swarm status、文件变化及工作区占用情况。`);
    }
    const current = service.snapshot();
    const archived = current?.id !== args[1];
    const updated = archived ? service.history.read(args[1]!) : current;
    out.log(updated ? describeRun(updated, archived, archived) : '操作已完成，请检查历史记录');
    return;
  }
  if (command === 'diff') {
    if (!run) throw new Error('当前分支没有运行记录');
    const result = await service.diff(run.id);
    out.log(
      [
        `组合变更 ${result.artifact.digest} · 工作树 ${result.artifact.id}`,
        ...result.parts.map((p) => `@${p.member} · ${p.path}\n${p.patch}`),
        describeCheck(run),
        `执行项目测试代码请输入 /swarm verify ${run.id} ${result.artifact.digest} node|vitest <测试文件>`,
        !run.check || run.check.status === 'passed'
          ? `确认覆盖上述主工作区文件并保存检查点请输入 /swarm apply ${run.id} ${result.artifact.digest}`
          : '测试尚未通过，禁止应用。',
      ].join('\n'),
    );
    return;
  }
  if (command === 'card') {
    const match = /^(\S+)(?:\s+(research|review))?$/.exec(tail);
    if (!match) throw new Error('用法 /swarm card <卡片ID> [research|review]');
    out.log(
      describeRun(
        service.planCard(match[1]!, match[2] === 'review' ? 'review' : 'research'),
        false,
      ),
    );
    return;
  }
  if (command === 'sync') {
    if (!run) throw new Error('当前分支没有运行记录');
    service.syncCard(run.id);
    out.log('已同步根卡');
    return;
  }
  if (!command || command === 'status' || command === 'board') {
    out.log(run ? describeRun(run, command === 'board') : SWARM_COMMAND_DEFINITION.usage);
    return;
  }
  if (['start', 'pause', 'resume', 'stop', 'retry', 'recover', 'post'].includes(command)) {
    if (!run) throw new Error('当前分支尚未创建蜂群计划');
    if (['resume', 'retry', 'start', 'post'].includes(command) && inPlanMode())
      throw new Error('当前会话的 Plan 权限禁止派生，请先检查会话权限');
    if (command === 'start') {
      const flag = ' --create-branches';
      service.start(tail.endsWith(flag) ? tail.slice(0, -flag.length) : tail, tail.endsWith(flag));
    } else if (command === 'retry' && tail)
      service.control(run.id, 'retry', tail.replace(/^@/, ''));
    else if (command === 'recover' && !tail) service.recover(run.id);
    else if (command === 'post') {
      const match = /^@(\S+)\s+([\s\S]+)$/.exec(tail);
      if (!match) throw new Error('用法 /swarm post @成员 消息');
      service.post(run.id, match[1]!, match[2]!);
    } else if ((command === 'pause' || command === 'resume' || command === 'stop') && !tail)
      service.control(run.id, command);
    else throw new Error(SWARM_COMMAND_DEFINITION.usage);
    out.log(describeRun(service.snapshot()!, false));
    return;
  }
  if (!['research', 'review', 'parallel'].includes(command)) {
    if (['cancel', 'kill', 'abort', 'delete', 'rm', 'restart'].includes(command) && !tail)
      throw new Error('请使用 /swarm stop 停止当前蜂群，或 /swarm help 查看可用子命令');
    const [goal, ...files] = (command === 'auto' ? tail : input)
      .split(/\s+\|\s+/)
      .map((s) => s.trim());
    if (!goal || (files.length && command !== 'auto'))
      throw new Error('用法 /swarm auto 目标 [| 文件一 | 文件二]');
    out.log(describeRun(await service.auto(goal, run?.id ?? null, files), false));
    return;
  }
  const template = command === 'review' ? 'review' : 'research';
  const request = ['review', 'research', 'parallel'].includes(command) ? tail : input;
  const limit = /^--parallel\s+([1-4])\s+/.exec(request);
  if (request.startsWith('--parallel') && !limit) throw new Error('并发上限需在 1 至 4 之间');
  const [goal, ...briefs] = request
    .slice(limit?.[0].length ?? 0)
    .split(/\s+\|\s+/)
    .map((v) => v.trim());
  if (!goal) throw new Error(SWARM_COMMAND_DEFINITION.usage);
  if (command === 'parallel') {
    if (!briefs.length) throw new Error('用法 /swarm parallel 目标 | 文件 :: 分工');
    const jobs = briefs.map((brief) => {
      const parts = /^(.+?)\s+::\s+(.+)$/.exec(brief);
      if (!parts) throw new Error('请为每个分工指定 文件 :: 分工');
      return { path: parts[1]!.trim(), brief: parts[2]!.trim() };
    });
    out.log(describeRun(await service.planParallel(goal, jobs, Number(limit?.[1] ?? 3)), false));
    return;
  }
  const plan = swarmPlan(goal, template, briefs.length ? briefs : undefined);
  if (limit) plan.parallel = Number(limit[1]);
  out.log(describeRun(service.plan(plan), false));
};
