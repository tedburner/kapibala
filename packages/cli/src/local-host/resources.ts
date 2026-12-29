import fs from 'node:fs';
import os from 'node:os';
import { WorkspaceLeaseCoordinator } from '@kiturone/kapibala';
import {
  CheckpointService,
  ExecutionRootCoordinator,
  HostObservabilityHub,
  WorktreeService,
  createManagedSessionResources,
  detectProjectRoot,
  sessionSwarm,
} from '@kiturone/kapibala-host/internal';
import { CliQuestionChannel } from '../ui/approval.js';
import type { ResourceFactory, SessionResources } from './types.js';
export { loadCredentialSecrets } from '@kiturone/kapibala-host/internal';

/** 本地协议用户目录与共享检查点/工作树/日志中枢覆盖项；未传时在同实例内共享单例。 */
export interface ResourceFactoryOptions {
  homeDir?: string;
  checkpoints?: CheckpointService;
  worktrees?: WorktreeService;
  executionCoordinator?: ExecutionRootCoordinator;
  observability?: HostObservabilityHub;
}

/** 本地协议的薄适配器（自 v0.1.4 起为整数版本 2）；按既有规则确定 Git 根后复用精确身份装配与同一宿主写租约。 */
export function createResourceFactory(options: ResourceFactoryOptions = {}): ResourceFactory {
  const leases = new WorkspaceLeaseCoordinator();
  const home = options.homeDir ?? os.homedir();
  const observability =
    options.observability ?? new HostObservabilityHub({ homeDir: home, process: 'daemon' });
  const coordinator =
    options.executionCoordinator ??
    options.worktrees?.coordinator ??
    new ExecutionRootCoordinator();
  const checkpoints =
    options.checkpoints ??
    new CheckpointService({
      homeDir: home,
      eventLogger: observability.forDomain('host.checkpoint'),
    });
  const worktrees =
    options.worktrees ??
    new WorktreeService({
      homeDir: home,
      coordinator,
      eventLogger: observability.forDomain('host.worktree'),
    });
  return {
    async create(workspaceRoot, conversationId, approval, hooks) {
      const projectRoot = detectProjectRoot(fs.realpathSync.native(workspaceRoot));
      const executionRoot = hooks?.worktree ? hooks.worktree.worktreePath : projectRoot;
      const created = await createManagedSessionResources({
        projectRoot,
        workspaceRoot: executionRoot,
        ...(hooks?.worktree ? { worktree: hooks.worktree } : {}),
        checkpoints,
        worktrees,
        executionCoordinator: coordinator,
        observability,
        process: 'daemon',
        homeDirectory: home,
        conversationId,
        approvalChannel: approval,
        ...(hooks?.questionHandler ? { questionHandler: hooks.questionHandler } : {}),
        leaseCoordinator: leases,
        ...(hooks?.isHostIdle ? { isHostIdle: hooks.isHostIdle } : {}),
        ...(hooks?.onAutoResume ? { onAutoResume: hooks.onAutoResume } : {}),
      });
      return {
        ...created,
        canRunSwarm: () =>
          created.managed.session.getMode() !== 'Plan' &&
          created.managed.session.getPermissionMode() !== 'plan',
        swarm: () => sessionSwarm({ session: created.managed.session, homeDir: home, worktrees }),
        async setPlanMode(mode) {
          const session = created.managed.session;
          if (mode === 'plan') {
            if (!hooks?.questionHandler) throw new Error('PROTOCOL_MISMATCH');
            const channel = new CliQuestionChannel();
            const ask = hooks.questionHandler;
            channel.bind((request, signal) => {
              // 旧 question 帧有长度上限，禁止只展示截断的方案就批准全文。
              if (request.questions.some((q) => q.question.length > 2048))
                return Promise.resolve({
                  status: 'answered' as const,
                  answers: {
                    plan: {
                      selectedLabels: [],
                      customText: '计划过长，请精简至 1500 字以内重新提交。',
                    },
                  },
                });
              return ask(request, signal);
            });
            session.setPlanReviewHandler(channel.reviewPlan);
          }
          await session.setPermissionMode(mode);
        },
        submitSteer: (id, input) => created.managed.session.submitSteer(id, input),
        run: (input, signal, references, runOptions) =>
          (created.run as SessionResources['run'])(input, signal, references, runOptions),
      };
    },
  };
}
