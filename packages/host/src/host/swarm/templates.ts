import fs from 'node:fs';
import path from 'node:path';
import { AgentRegistry, type SwarmPlan } from '@kiturone/kapibala';
import { getCliAgentRoots } from '../agents.js';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';
import { loadSettings } from '../settings.js';
import { compileProposal } from './planning.js';
import type { SwarmRecord, SwarmService } from './service.js';

interface Member {
  name: string;
  dependsOn: string[];
  agent?: string;
}
interface Team {
  template: SwarmPlan['template'];
  parallel: number;
  members: Member[];
}
/** 仅保留代理名称与确认时的定义指纹，禁止将正文、身份凭据或旧授权带到新项目。 */
export type SwarmBindings = Record<string, { name: string; digest: string; model?: string }>;
const valid = /^[a-z][a-z0-9_-]{0,39}$/;
function graph(team: Team, goal: string) {
  return compileProposal(goal, team.template, {
    parallel: team.parallel,
    acceptance: '按成员职责交叉验证本次目标和证据，标明未完成项',
    workers: team.members.map(({ name, dependsOn }) => ({
      name,
      dependsOn,
      brief: `承担 ${name} 职责，结合上游交付物完成本轮目标，列出依据和未验证项`,
    })),
  });
}
function parse(data: unknown): Team {
  const t = data as Team;
  if (
    !t ||
    typeof t !== 'object' ||
    Object.keys(t).some((k) => !['members', 'template', 'parallel'].includes(k)) ||
    !['research', 'review', 'parallel'].includes(t.template) ||
    !Array.isArray(t.members) ||
    t.members.length > (t.template === 'parallel' ? 3 : 6)
  )
    throw new Error('SWARM_INVALID_TEMPLATE');
  for (const m of t.members) {
    if (
      !m ||
      typeof m.name !== 'string' ||
      !valid.test(m.name) ||
      Object.keys(m).some((k) => !['name', 'dependsOn', 'agent'].includes(k)) ||
      (m.agent !== undefined && (typeof m.agent !== 'string' || !valid.test(m.agent)))
    )
      throw new Error('SWARM_INVALID_TEMPLATE');
  }
  graph(t, '校验模板');
  return t;
}

/** 每次重新加载当前项目受信任的代理。只读和写入仍受蜂群原有白名单约束，不允许额外创建工作树。 */
export async function resolveMember(
  homeDir: string,
  projectRoot: string,
  name: string,
  expected?: string,
) {
  const { settings } = loadSettings({ cwd: projectRoot, homeDir });
  const registry = new AgentRegistry(
    getCliAgentRoots(settings, { cwd: projectRoot, projectRoot, homeDir }),
  );
  await registry.refresh();
  const agent = await registry.load(name);
  if (
    agent.mode === 'primary' ||
    agent.isolation === 'worktree' ||
    (expected && expected !== agent.contentDigest)
  )
    throw new Error('SWARM_AGENT_UNAVAILABLE');
  return { registry, digest: agent.contentDigest, model: agent.model };
}

/** 用户级模板只保存成员图和显式代理名称，任务输入和可写文件由每次使用时重新提供。 */
export class SwarmTemplates {
  private readonly dir: string;
  constructor(
    private readonly home: string,
    private readonly project: string,
  ) {
    this.dir = path.join(home, '.kapibala', 'swarm', 'templates');
  }
  private file(name: string) {
    if (!valid.test(name) || /^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(name))
      throw new Error('SWARM_INVALID_NAME');
    if (fs.existsSync(this.dir) && fs.lstatSync(this.dir).isSymbolicLink())
      throw new Error('SWARM_INVALID_TEMPLATE');
    return path.join(this.dir, `${name}.json`);
  }
  /** 不读取未知文件或链接。 */
  list() {
    if (!fs.existsSync(this.dir)) return [];
    this.file('index');
    return fs
      .readdirSync(this.dir, { withFileTypes: true })
      .filter((v) => v.isFile() && v.name.endsWith('.json'))
      .map((v) => v.name.slice(0, -5))
      .filter((n) => valid.test(n))
      .sort();
  }
  /** 外部编辑后的文件必须重新解析，损坏时不回退到默认分工。 */
  read(name: string) {
    const file = this.file(name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384)
      throw new Error('SWARM_INVALID_TEMPLATE');
    return parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  /** 创建和修改隔离，复制不能覆盖已有名称。 */
  put(name: string, data: unknown, edit = false) {
    const file = this.file(name);
    const team = parse(data);
    withFileLockSync(file, () => {
      if (fs.existsSync(file) !== edit) throw new Error('SWARM_TEMPLATE_CONFLICT');
      writeTextFileAtomic(file, JSON.stringify(team));
    });
  }
  /** 从成功运行提取结构，不复制分工正文、用户输入或权限。 */
  save(name: string, run: SwarmRecord) {
    if (run.state.status !== 'ready_for_review' || (run.check && run.check.status !== 'passed'))
      throw new Error('SWARM_UNREVIEWED');
    const { template, parallel, tasks } = run.state.plan;
    this.put(name, {
      template,
      parallel,
      members: tasks
        .filter((t) => t.role === 'worker')
        .map((t) => ({
          name: t.member,
          dependsOn: t.dependsOn.map((id) => tasks.find((v) => v.id === id)!.member),
          agent: run.bindings?.[t.member]?.name,
        })),
    });
  }
  /** 角色缺失或可写范围不明确时，原计划不变。 */
  async use(
    service: SwarmService,
    name: string,
    goal: string,
    files: string[],
    expected: string | null,
  ) {
    const team = this.read(name);
    if (files.length !== (team.template === 'parallel' ? team.members.length : 0))
      throw new Error('SWARM_WRITER_COUNT');
    const plan = graph(team, goal);
    const bindings: SwarmBindings = {};
    for (const [i, m] of team.members.entries()) {
      if (!m.agent) continue;
      const { digest, model } = await resolveMember(this.home, this.project, m.agent);
      bindings[plan.tasks[i]!.member] = { name: m.agent, digest, model };
    }
    return service.useTeam(plan, files, { expected, tokens: 0, bindings });
  }
}
