import fs from 'node:fs';
import path from 'node:path';
import {
  type EventLogger,
  type Tool,
  WorkspaceLeaseCoordinator,
  builtinTools,
  defineTool,
  resolveSessionProject,
} from '@kiturone/kapibala';
import { createManagedSessionResources } from '../managed-session.js';
import { isProjectTrusted, loadSettings } from '../settings.js';
import { WorktreeService } from '../worktree/service.js';
import { resolveBotAgent } from './agents.js';
import { BotBoards } from './boards.js';
import { BotBudget } from './budget.js';
import { BotChannels, createChannelBotInterceptor } from './channels.js';
export { createChannelBotInterceptor };
import { BotDispatch } from './dispatch.js';
import { loadBot } from './identity.js';
import { BotInbox } from './inbox.js';
import { BotMemory } from './memory.js';
import { type BotDraft, BotProfiles, saveBot } from './profiles.js';
import { callBot } from './rpc.js';
import { BotSchedules } from './schedules.js';
import { BotStore, type BotTransaction } from './store.js';
import { BotSwarmSnapshots } from './swarm.js';
import { type BotReceipt, BotTriggerRouter } from './trigger-router.js';

type Claim = NonNullable<ReturnType<BotTriggerRouter['take']>>;
type Result = BotReceipt & { text?: string; errorCode?: string };
type Feed = {
  runId: string;
  sessionId?: string;
  projectKey: string;
  status: string;
  summary: string;
  updatedAt: number;
};
type Manual = {
  botId: string;
  action: 'home' | 'task' | 'patrol';
  operationId: string;
  surface: 'desktop' | 'cli';
  prompt: string;
  projectKey?: string;
};
const readFeed = (tx: BotTransaction, id: string): Feed[] =>
  JSON.parse(tx.read(`${id}/home-feed.json`) ?? '[]');
const field = (value: unknown) => {
  if (typeof value !== 'string') throw Error('BOT_INVALID_INPUT');
  return value;
};

/** 本地受管执行入口。凭据、信任、项目路径和可执行工具都在宿主解析。 */
export class BotRuntime {
  /** 调用方先校验传输身份和能力，业务层独立校验入参、项目及返回投影。 */
  request(method: string, params: unknown, surface: 'cli' | 'desktop') {
    return callBot(this, method, params, surface);
  }
  readonly store: BotStore;
  readonly profiles: BotProfiles;
  readonly memory: BotMemory;
  readonly router: BotTriggerRouter;
  readonly inbox: BotInbox;
  readonly schedules: BotSchedules;
  readonly channels: BotChannels;
  readonly swarm: BotSwarmSnapshots;
  readonly boards: BotBoards;
  private readonly boardDispatch: BotDispatch;
  private readonly coordinator: WorkspaceLeaseCoordinator;
  constructor(
    private readonly options: {
      homeDirectory: string;
      logger?: EventLogger;
      leaseCoordinator?: WorkspaceLeaseCoordinator;
    },
  ) {
    this.coordinator = options.leaseCoordinator ?? new WorkspaceLeaseCoordinator();
    this.store = new BotStore(options.homeDirectory, { logger: options.logger });
    const trusted = (key: string) => !!this.root(key);
    this.profiles = new BotProfiles(this.store, trusted);
    this.memory = new BotMemory(this.store, trusted);
    this.boards = new BotBoards(options.homeDirectory, (key) => this.root(key), this.store);
    this.boardDispatch = new BotDispatch(options.homeDirectory, this.store, (key) =>
      this.root(key),
    );
    this.inbox = new BotInbox(this.store, trusted, Date.now, this.boards);
    this.channels = new BotChannels(this.store, trusted);
    this.swarm = new BotSwarmSnapshots(this.store, trusted);
    this.router = new BotTriggerRouter(
      this.store,
      (profile, request, tx) =>
        request.source.kind === 'board'
          ? !!this.boardDispatch.resolve(request)
          : request.source.kind === 'channel'
            ? this.channels.permits(tx, profile.botId, request)
            : request.source.kind === 'cron' ||
                (request.source.kind === 'manual' && request.source.action === 'cron_test')
              ? this.schedules.permits(tx, request)
              : request.source.kind === 'manual' &&
                request.source.actor === 'owner' &&
                (request.source.action === 'home'
                  ? request.targetProjectKey === undefined
                  : (request.source.action === 'task' || request.source.action === 'patrol') &&
                    !!request.targetProjectKey &&
                    trusted(request.targetProjectKey)),
      Date.now,
      options.logger,
    );
    this.schedules = new BotSchedules(this.store, this.router, (key) => this.root(key));
  }
  /** 解析定义需要异步读取文件，进锁后仍由配置服务校验项目和修订。 */
  private async prepared(agentId?: string, keys: readonly string[] = [], expected?: string) {
    if (!agentId) return this.profiles;
    const { digest } = await resolveBotAgent(
      this.options.homeDirectory,
      (key) => this.root(key),
      agentId,
      keys,
    );
    if (expected && expected !== digest) throw Error('BOT_AGENT_CHANGED');
    return new BotProfiles(
      this.store,
      (key) => !!this.root(key),
      (id, projects) =>
        id === agentId && JSON.stringify(keys) === JSON.stringify(projects) ? digest : '',
    );
  }
  async createProfile(op: string, draft: BotDraft) {
    return (await this.prepared(draft.baseAgentId, draft.allowedProjectKeys)).create(op, draft);
  }
  async editProfile(op: string, id: string, revision: number, patch: Partial<BotDraft>) {
    const p = this.profiles.get(id);
    const agent = patch.baseAgentId ?? p.baseAgentId;
    const prepared = await this.prepared(
      agent,
      patch.allowedProjectKeys ?? p.allowedProjectKeys,
      patch.baseAgentId === undefined ? p.baseAgentDigest : undefined,
    );
    return prepared.update(op, id, revision, patch);
  }
  async activate(op: string, id: string, revision: number) {
    const p = this.profiles.get(id);
    return (await this.prepared(p.baseAgentId, p.allowedProjectKeys, p.baseAgentDigest)).setStatus(
      op,
      id,
      revision,
      'active',
    );
  }
  private root(key: string) {
    const homeDir = this.options.homeDirectory;
    const settings = loadSettings({ homeDir, cwd: homeDir, includeProject: false }).settings;
    for (const candidate of settings.trustedProjects ?? []) {
      try {
        const root = fs.realpathSync.native(candidate);
        const privateRoot = path.join(fs.realpathSync.native(homeDir), '.kapibala');
        const inside = (a: string, b: string) => {
          const rel = path.relative(a, b);
          return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
        };
        if (inside(root, privateRoot) || inside(privateRoot, root)) continue;
        if (
          fs.statSync(root).isDirectory() &&
          resolveSessionProject(root, 'exact').projectKey === key &&
          isProjectTrusted(settings, root)
        )
          return root;
      } catch {
        /* 已移除的项目不能阻止其他可信根解析。 */
      }
    }
    return undefined;
  }
  projectKey(root: string) {
    const key = resolveSessionProject(root, 'exact').projectKey;
    if (!this.root(key)) throw Error('BOT_PROJECT_DENIED');
    return key;
  }
  feed(id: string) {
    return this.store.transact((tx) => {
      const p = loadBot(tx, id);
      return readFeed(tx, id).filter(
        (x) => p.allowedProjectKeys.includes(x.projectKey) && this.root(x.projectKey),
      );
    });
  }
  async manual(input: Manual): Promise<Result> {
    const { botId, action, surface, operationId, prompt, projectKey } = input;
    const ticket = this.router.admit({
      botId,
      prompt,
      targetProjectKey: projectKey,
      source: { kind: 'manual', actor: 'owner', action, surface, operationId },
    });
    return this.dispatch(botId, ticket);
  }
  /** 手动确认的卡片先预占看板名额，再由统一队列领取。 */
  async claimBoard(
    operationId: string,
    projectKey: string,
    cardId: string,
    updatedAt: number,
    botId: string,
  ) {
    const ticket = this.boardDispatch.reserve(
      this.router,
      operationId,
      projectKey,
      cardId,
      updatedAt,
      botId,
    );
    return this.dispatch(botId, ticket);
  }
  async testSchedule(botId: string, id: string, op: string, surface: 'desktop' | 'cli' = 'cli') {
    return this.dispatch(botId, this.schedules.trial(botId, id, op, surface));
  }
  /** 建卡并启动：先幂等建卡并回填 linkedCardId，再直接预占派发；若启动失败保留原卡供重试。 */
  async acceptInboxAndStart(
    operationId: string,
    botId: string,
    itemId: string,
    contentDigest: string,
    boardId: string,
  ): Promise<{ readonly cardId: string; readonly triggerId?: string }> {
    const { cardId } = this.inbox.acceptDraft(operationId, botId, itemId, contentDigest, boardId);
    const item = this.inbox.list(botId).find((x) => x.itemId === itemId);
    if (!item) return { cardId };
    const boardCard = this.boards.assigned(item.projectKey, botId).find((c) => c.id === cardId);
    if (!boardCard) return { cardId };
    const receipt = await this.claimBoard(
      `${operationId}:start`,
      item.projectKey,
      cardId,
      boardCard.updatedAt,
      botId,
    );
    return { cardId, triggerId: receipt.triggerId };
  }
  /** 通道入站经 `BotChannels.admitIncoming` 受理后派发执行。 */
  async dispatchChannel(botId: string, ticket: BotReceipt): Promise<Result> {
    return this.dispatch(botId, ticket);
  }
  /** 主调度锁持有者每轮扫描队列，重启后也能消费已提交且尚未领取的任务。 */
  async tick(now: number) {
    const ids = new Set(this.schedules.enqueueDue(now));
    for (const id of this.store.transact((tx) => tx.identities())) {
      this.projectBoards(id);
      if (this.router.list(id).some((x) => x.status === 'queued')) ids.add(id);
    }
    await Promise.all([...ids].map((id) => this.drain(id)));
  }
  private projectBoards(id: string) {
    this.router.projectBoards(id, (request, receipt) =>
      this.boardDispatch.finish(request, receipt.status === 'succeeded', receipt.sessionId),
    );
  }
  cancel(op: string, id: string, triggerId: string) {
    const receipt = this.router.cancel(op, id, triggerId);
    if (receipt.sourceKind === 'board') this.projectBoards(id);
    return receipt;
  }
  private async dispatch(botId: string, ticket: BotReceipt) {
    if (ticket.status !== 'queued') return ticket;
    const result = await this.drain(botId, ticket.triggerId);
    return (
      result ?? this.router.list(botId).find((x) => x.triggerId === ticket.triggerId) ?? ticket
    );
  }
  private async drain(botId: string, triggerId?: string) {
    let result: Result | undefined;
    for (let claim = this.router.take(botId); claim; claim = this.router.take(botId)) {
      const done = await this.execute(claim);
      if (done.triggerId === triggerId) result = done;
    }
    return result;
  }

  /** 每次付费、工具执行与发布结果前都重验租约、授权及配置代次。 */
  private async execute({ lease, envelope, runId }: Claim): Promise<Result> {
    const { botId: id, source, targetProjectKey: key, triggerId } = envelope;
    const home = lease.slotId === 'home';
    const patrol = lease.slotId === 'patrol';
    const controller = new AbortController();
    const scheduled =
      source.kind === 'cron' || (source.kind === 'manual' && source.action === 'cron_test');
    const timeout = scheduled ? setTimeout(() => controller.abort(), 600000) : undefined;
    let sessionId: string | undefined;
    let text = '';
    let errorCode: string | undefined;
    let revision: number | undefined;
    const check = (tx: BotTransaction) => {
      this.router.leases.verify(lease, tx);
      const admittedRevision = this.router.assertRunning(tx, id, triggerId, runId);
      if (controller.signal.aborted) throw Error('BOT_ABORTED');
      const p = loadBot(tx, id);
      if (
        (scheduled && !this.schedules.permits(tx, envelope)) ||
        (source.kind === 'board' && !this.boardDispatch.resolve(envelope)) ||
        (source.kind === 'channel' && !this.channels.permits(tx, id, envelope)) ||
        p.status !== 'active' ||
        p.profileRevision !== revision ||
        admittedRevision !== revision ||
        (!home && (!key || !p.allowedProjectKeys.includes(key) || !this.root(key)))
      )
        throw Error('BOT_ACCESS_DENIED');
      return p;
    };
    const authorize = () => {
      this.store.transact(check);
    };
    const timer = setInterval(() => {
      try {
        authorize();
        this.router.leases.renew(lease);
      } catch {
        controller.abort();
      }
    }, 10000);
    try {
      const root = home ? this.store.homeWorkspace(id) : key && this.root(key);
      if (!root) throw Error('BOT_PROJECT_DENIED');
      const p = this.profiles.get(id);
      revision = p.profileRevision;
      const channelBinding =
        source.kind === 'channel'
          ? p.channelBindings.find((b) => b.bindingId === source.bindingId)
          : undefined;
      const readonlyQa = source.kind === 'channel' && channelBinding?.mode === 'readonly_qa';
      const externalGroup = source.kind === 'channel' && !source.isDirectMessage;
      const allowGlobalMem =
        !externalGroup &&
        (!readonlyQa || Boolean(channelBinding?.ownerMemoryScopes?.includes('bot_global')));
      const allowProjectMem =
        !externalGroup &&
        (!readonlyQa || Boolean(channelBinding?.ownerMemoryScopes?.includes('project')));
      const globalMemory = allowGlobalMem ? this.memory.read(id) : '';
      const projectMemory = key && allowProjectMem ? this.memory.read(id, key) : '';
      const baseline = p.baseAgentId
        ? await resolveBotAgent(
            this.options.homeDirectory,
            (key) => this.root(key),
            p.baseAgentId,
            p.allowedProjectKeys,
          )
        : undefined;
      if (baseline?.digest !== p.baseAgentDigest) throw Error('BOT_AGENT_CHANGED');
      const agent = baseline?.agent;
      const instructions = [
        readonlyQa && externalGroup ? p.description || p.name : this.profiles.soul(id),
        home && agent?.scope === 'project' ? undefined : readonlyQa ? undefined : agent?.body,
        globalMemory,
        projectMemory,
      ]
        .filter(Boolean)
        .join('\n\n');
      authorize();
      const isolated =
        (!home && agent?.isolation === 'worktree') ||
        (source.kind === 'board' && this.boardDispatch.resolve(envelope)?.useWorktree);
      const worktrees = isolated
        ? new WorktreeService({ homeDir: this.options.homeDirectory })
        : undefined;
      const created = await worktrees?.create({ projectRoot: root, name: `bot-${runId}` });
      authorize();
      const resources = await createManagedSessionResources(
        {
          homeDirectory: this.options.homeDirectory,
          workspaceRoot: created?.executionCwd ?? root,
          projectRoot: root,
          worktree: created?.binding,
          worktrees,
          leaseCoordinator: this.coordinator,
          initialProfileId: p.modelProfileId,
          conversationId: home ? p.homeSessionId : undefined,
          approvalChannel: { requestApproval: async () => 'deny_once' },
        },
        {
          meta: {
            botId: id,
            role: home ? 'home' : patrol ? 'patrol' : readonlyQa ? 'readonly_qa' : 'task',
            profileRevision: revision,
            memoryEpoch: p.memoryEpoch,
            triggerId,
            initiator: source.kind,
            assignee: id,
          },
          omitProject: home || readonlyQa || agent?.omitProjectInstructions === true,
          instructions,
          mode: 'Approval',
          rules: [],
          authorize,
          guard: new BotBudget(this.store, id, undefined, check).guard,
          tools: (sourceSessionId) => {
            if (!key || home) return [];
            const tools: Tool[] = builtinTools
              .filter((t) => ['read_file', 'grep', 'glob'].includes(t.name))
              .map((t) => ({
                ...t,
                execute(input, ctx) {
                  authorize();
                  return t.execute(input, ctx);
                },
              }));
            // 外部只读问答不注册记忆提议与巡检建议工具
            if (readonlyQa) return tools;
            const required = patrol
              ? ['stableIssueId', 'title', 'summary']
              : ['proposedMarkdown', 'rationale'];
            tools.push(
              defineTool({
                name: patrol ? 'bot_submit_patrol_suggestion' : 'bot_propose_memory',
                description: patrol
                  ? 'Submit one finding for owner review. Use a stable issue ID.'
                  : 'Propose project memory for owner review. This does not apply changes.',
                parameters: {
                  type: 'object',
                  required,
                  properties: Object.fromEntries(required.map((k) => [k, { type: 'string' }])),
                  additionalProperties: false,
                },
                metadata: { permissions: ['fs:read'], dangerous: false },
                execute: async (input) =>
                  this.router.leases.commit(lease, (tx) => {
                    check(tx);
                    if (patrol)
                      return {
                        itemId: this.inbox.submit(
                          tx,
                          {
                            botId: id,
                            projectKey: key,
                            taskId:
                              source.kind === 'cron' || source.kind === 'manual'
                                ? (source.taskId ?? 'manual')
                                : 'manual',
                            sourceRunId: runId,
                            sourceSessionId,
                          },
                          {
                            stableIssueId: field(input.stableIssueId),
                            title: field(input.title),
                            summary: field(input.summary),
                          },
                        ).itemId,
                      };
                    return {
                      proposalId: this.memory.propose(
                        { botId: id, projectKey: key, sourceSessionId, sourceTriggerId: triggerId },
                        {
                          proposedMarkdown: field(input.proposedMarkdown),
                          rationale: field(input.rationale),
                        },
                        tx,
                      ),
                    };
                  }),
              }),
            );
            return tools.filter(
              (t) =>
                (!p.allowedTools || p.allowedTools.includes(t.name)) &&
                (!agent?.tools || agent.tools.includes(t.name)) &&
                !agent?.disallowedTools?.includes(t.name) &&
                !p.deniedTools?.includes(t.name),
            );
          },
        },
      );
      try {
        sessionId = resources.conversationId;
        if (home && !p.homeSessionId)
          this.router.leases.commit(lease, (tx) =>
            saveBot(tx, { ...check(tx), homeSessionId: resources.conversationId }),
          );
        for await (const e of resources.run(envelope.prompt, controller.signal)) {
          if (e.type === 'text_delta') text += e.text;
          if (e.type === 'stream_reset') text = '';
          if (e.type === 'error') throw Error('BOT_MODEL_FAILED');
        }
        authorize();
      } finally {
        await resources.managed.dispose();
      }
    } catch (e) {
      errorCode =
        e instanceof Error && /^BOT_[A-Z_]+$/.test(e.message) ? e.message : 'BOT_RUN_FAILED';
      text = '';
    } finally {
      clearInterval(timer);
      clearTimeout(timeout);
    }
    const status = errorCode ? 'failed' : 'succeeded';
    const receipt = this.router.finish(id, triggerId, runId, status, sessionId, (tx) => {
      if (!home && key) {
        const feed = readFeed(tx, id).filter((x) => x.runId !== runId);
        feed.push({
          runId,
          sessionId,
          projectKey: key,
          status,
          summary: errorCode ?? text.slice(0, 500),
          updatedAt: Date.now(),
        });
        tx.write(`${id}/home-feed.json`, JSON.stringify(feed.slice(-100)));
      }
    });
    if (source.kind === 'board') this.projectBoards(id);
    if (receipt.status === 'cancelled') return { ...receipt, text: '', errorCode: 'BOT_CANCELLED' };
    if (receipt.status === 'failed' && !errorCode)
      return { ...receipt, text: '', errorCode: 'BOT_ACCESS_DENIED' };
    return { ...receipt, text, errorCode };
  }
}
