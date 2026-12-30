import { randomUUID } from 'node:crypto';
import { assertMemoryContentSafe } from '@kiturone/kapibala';
import { loadBot } from './identity.js';
import { suspendSchedules } from './schedules.js';
import { type BotStore, type BotTransaction, botSegment } from './store.js';
import { cancelQueued } from './trigger-router.js';
import type { BotProfile, BotStatus } from './types.js';

/** 本机创建和编辑可提交的字段，身份、审批、会话和通道不接受批量赋值。 */
export type BotDraft = Pick<
  BotProfile,
  | 'name'
  | 'slug'
  | 'baseAgentId'
  | 'modelProfileId'
  | 'effort'
  | 'allowedTools'
  | 'deniedTools'
  | 'dailyBudget'
> &
  Partial<Pick<BotProfile, 'description' | 'allowedProjectKeys' | 'skillIds' | 'maxMode'>> & {
    soul: string;
  };
const common = [
  'name',
  'soul',
  'description',
  'maxMode',
  'allowedTools',
  'deniedTools',
  'dailyBudget',
  'skillIds',
  'effort',
];
const local = [...common, 'slug', 'allowedProjectKeys', 'baseAgentId', 'modelProfileId'];
function invalid(): never {
  throw Error('BOT_CONFIG_INVALID');
}
function exact(input: unknown, keys: string[]) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !keys.includes(key))
  )
    invalid();
}
function text(value: unknown, max: number, empty = false) {
  if (
    typeof value !== 'string' ||
    (!empty && !value.trim()) ||
    value.includes('\0') ||
    Buffer.byteLength(value) > max
  )
    invalid();
  assertMemoryContentSafe(value);
  return value;
}
function ids(values: readonly string[] | undefined) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > 128 || new Set(values).size !== values.length)
    invalid();
  return values.map((value) => botSegment(text(value, 128)));
}

/** 仅从持久身份重建索引，跳过创建前中断留下的空目录。 */
function all(tx: BotTransaction) {
  return tx
    .identities()
    .filter((id) => tx.read(`${id}/profile.json`) !== undefined)
    .map((id) => loadBot(tx, id));
}

/** 保存修订与索引。暂停保留通道占用，同一话题或整聊不允许重复绑定。 */
export function saveBot(tx: BotTransaction, profile: BotProfile) {
  const profiles = all(tx).filter((p) => p.botId !== profile.botId);
  if (profiles.some((p) => p.slug === profile.slug)) throw Error('BOT_SLUG_CONFLICT');
  profiles.push(profile);
  const bindings = profiles.flatMap((p) => p.channelBindings);
  for (const [i, b] of bindings.entries()) {
    if (
      bindings
        .slice(0, i)
        .some(
          (a) =>
            a.channel === b.channel &&
            a.chatId === b.chatId &&
            (!a.threadId || !b.threadId || a.threadId === b.threadId),
        )
    )
      throw Error('BOT_CHANNEL_CONFLICT');
  }
  tx.write(`${profile.botId}/profile.json`, JSON.stringify(profile));
  index(tx, profiles);
}
function index(tx: BotTransaction, profiles: BotProfile[]) {
  const entries = profiles
    .map(({ botId, slug, status, profileRevision, updatedAt, channelBindings }) => ({
      botId,
      slug,
      status,
      profileRevision,
      updatedAt,
      bindings: channelBindings.map((b) => b.bindingId),
    }))
    .sort((a, b) => a.botId.localeCompare(b.botId));
  const data = JSON.stringify({ schemaVersion: 1, entries });
  if (tx.read('registry.json') !== data) tx.write('registry.json', data);
}

/** 本机身份服务。所有配置写入都在锁内校验修订，导入的职责模板不携带授权。 */
export class BotProfiles {
  constructor(
    private readonly store: BotStore,
    private readonly trusted: (projectKey: string) => boolean,
    private readonly agentDigest?: (agentId: string, projects: readonly string[]) => string,
  ) {}

  list() {
    return this.store.transact((tx) => {
      const profiles = all(tx);
      index(tx, profiles);
      return profiles;
    });
  }
  get(id: string) {
    return this.store.transact((tx) => loadBot(tx, id));
  }
  soul(id: string) {
    return this.store.transact((tx) => {
      loadBot(tx, id);
      return tx.read(`${id}/SOUL.md`) ?? '';
    });
  }

  /** 同时校验模板与本地修改，拒绝隐式扩权或无效报价。 */
  private validate(d: BotDraft) {
    exact(d, local);
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(text(d.slug, 48))) invalid();
    text(d.soul, 25000);
    text(d.name, 128);
    text(d.description ?? '', 1024, true);
    if (!['Plan', 'Auto', 'Approval'].includes(d.maxMode ?? 'Approval')) invalid();
    if (d.effort !== undefined && !['low', 'medium', 'high'].includes(d.effort)) invalid();
    const budget = d.dailyBudget;
    if (budget !== undefined) {
      exact(budget, ['amount', 'currency', 'onUnknownPrice']);
      if (
        typeof budget.amount !== 'number' ||
        budget.amount <= 0 ||
        !Number.isSafeInteger(Math.round(budget.amount * 1e6)) ||
        !['CNY', 'USD'].includes(budget.currency) ||
        !['block', 'warn_only'].includes(budget.onUnknownPrice)
      )
        invalid();
    }
    if (d.modelProfileId !== undefined) text(d.modelProfileId, 128);
    const projects = ids(d.allowedProjectKeys);
    if (projects.some((key) => !this.trusted(key))) throw Error('BOT_PROJECT_DENIED');
    const baseAgentDigest =
      d.baseAgentId === undefined
        ? undefined
        : this.agentDigest?.(botSegment(text(d.baseAgentId, 128)), projects);
    if (d.baseAgentId !== undefined && !baseAgentDigest) throw Error('BOT_AGENT_UNAVAILABLE');
    ids(d.allowedTools);
    ids(d.deniedTools);
    const { soul, ...config } = d;
    return {
      ...config,
      description: d.description ?? '',
      maxMode: d.maxMode ?? 'Approval',
      skillIds: ids(d.skillIds),
      allowedProjectKeys: projects,
      baseAgentDigest,
    };
  }

  create(operationId: string, draft: BotDraft) {
    const id = this.store.change(operationId, { kind: 'create', draft }, (tx) => {
      const config = this.validate(draft);
      const botId = `bot_${randomUUID()}`;
      const now = Date.now();
      saveBot(tx, {
        ...config,
        botId,
        status: 'paused',
        schemaVersion: 1,
        profileRevision: 1,
        memoryEpoch: 0,
        soulFile: 'SOUL.md',
        channelBindings: [],
        createdAt: now,
        updatedAt: now,
      });
      tx.write(`${botId}/SOUL.md`, draft.soul);
      return botId;
    });
    return this.get(id);
  }

  private draft(tx: BotTransaction, p: BotProfile) {
    const fields = Object.fromEntries(Object.entries(p).filter(([k]) => local.includes(k)));
    return { ...fields, soul: tx.read(`${p.botId}/SOUL.md`) } as BotDraft;
  }

  update(operationId: string, id: string, revision: number, patch: Partial<BotDraft>) {
    exact(patch, local);
    this.store.change(operationId, { kind: 'update', id, revision, patch }, (tx) => {
      const p = this.current(tx, id, revision);
      const draft = { ...this.draft(tx, p), ...patch };
      const config = this.validate(draft);
      saveBot(tx, { ...p, ...config, profileRevision: revision + 1, updatedAt: Date.now() });
      tx.write(`${id}/SOUL.md`, draft.soul);
      return id;
    });
    return this.get(id);
  }

  private current(tx: BotTransaction, id: string, revision: number) {
    const p = loadBot(tx, id);
    if (p.status === 'archived') throw Error('BOT_ARCHIVED');
    if (p.profileRevision !== revision) throw Error('BOT_REVISION_CONFLICT');
    return p;
  }

  setStatus(operationId: string, id: string, revision: number, status: BotStatus) {
    if (!['paused', 'active', 'archived'].includes(status)) invalid();
    this.store.change(operationId, { kind: 'status', id, revision, status }, (tx) => {
      const p = this.current(tx, id, revision);
      if (p.status === status) return id;
      if (
        status === 'active' &&
        this.validate(this.draft(tx, p)).baseAgentDigest !== p.baseAgentDigest
      )
        throw Error('BOT_AGENT_CHANGED');
      if (status === 'archived') {
        const leases = JSON.parse(tx.read(`${id}/leases.json`) ?? '{}');
        if (Object.values(leases).some((slot) => (slot as { active?: unknown }).active))
          throw Error('BOT_BUSY');
      }
      const now = Date.now();
      if (status !== 'active') cancelQueued(tx, id, now);
      suspendSchedules(tx, id, status, now);
      saveBot(tx, {
        ...p,
        status,
        profileRevision: revision + 1,
        updatedAt: now,
        ...(status === 'archived' ? { archivedAt: now, channelBindings: [] } : {}),
      });
      return id;
    });
    return this.get(id);
  }

  templates(): BotDraft[] {
    return [
      {
        slug: 'code-review',
        name: '代码巡检',
        soul: '检查本次改动的正确性与测试缺口，按严重程度列出文件、证据和建议。',
        maxMode: 'Plan',
      },
      {
        slug: 'ci-diagnosis',
        name: 'CI 诊断',
        soul: '核对失败检查和构建日志，区分环境故障与代码回归，给出复现步骤。',
        maxMode: 'Plan',
      },
      {
        slug: 'documentation',
        name: '文档维护',
        soul: '核对公开接口、命令与示例，更新受影响的文档并验证引用。',
        maxMode: 'Approval',
      },
    ];
  }

  /** 预览和正式导入执行同一套严格校验，导出时也拒绝携带本机路径。 */
  preview(input: unknown) {
    exact(input, ['schemaVersion', ...common]);
    const { schemaVersion, ...fields } = input as { schemaVersion: number } & Omit<
      BotDraft,
      'slug'
    >;
    if (
      schemaVersion !== 1 ||
      /(?:[a-z]:[\\/]|\\\\|(?:^|\s)\/(?:Users|home|var|tmp|etc)\/)/i.test(
        Object.values(fields).join(' '),
      )
    )
      invalid();
    this.validate({ ...fields, slug: 'preview' });
    return { schemaVersion: 1, ...fields };
  }
  export(id: string) {
    return this.store.transact((tx) => {
      const draft = this.draft(tx, loadBot(tx, id));
      return this.preview({
        schemaVersion: 1,
        ...Object.fromEntries(Object.entries(draft).filter(([k]) => common.includes(k))),
      });
    });
  }
  import(operationId: string, slug: string, input: unknown) {
    const { schemaVersion, ...draft } = this.preview(input);
    return this.create(operationId, { ...draft, slug });
  }
}
