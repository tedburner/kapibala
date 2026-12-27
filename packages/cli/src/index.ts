import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentRegistry,
  AgentRuntime,
  AgentSession,
  type ScopedPermissionRuleEntry,
  SessionManager,
  type SessionMode,
  ToolRegistry,
  WatchInbox,
  WorkspaceLeaseCoordinator,
  isSamePath,
  probeOsSandbox,
  resolveSessionProject,
} from '@kiturone/kapibala';
import { attachMcpToSession, resolveCliMcpOptions } from '@kiturone/kapibala-host/internal';
import { CliModelBindings, parsePrimaryModelRole } from '@kiturone/kapibala-host/internal';
import {
  API_KEY_ENV_NONE,
  BUILTIN_PROFILES,
  isProjectTrusted,
  loadSettings,
  migrateGlobalSettingsCatalog,
  resolveEffectiveApiKey,
} from '@kiturone/kapibala-host/internal';
import { getCliAgentRoots, getCliSkillOptions } from '@kiturone/kapibala-host/internal';
import {
  SessionApprovalHub,
  createCliSubagentResumer,
  createCliSubagentRunner,
} from '@kiturone/kapibala-host/internal';
import { readDelegationRequestEntries } from '@kiturone/kapibala-host/internal';
import {
  BlobStore,
  CheckpointService,
  ExecutionRootCoordinator,
  ExternalSessionService,
  HooksConfigService,
  HostObservabilityHub,
  PermissionsConfigService,
  ProjectMemoryStore,
  WatchService,
  WorktreeService,
  attachHooksToSession,
  attachProjectTools,
  createDelegateExternalTool,
  createForkSkillLauncher,
  createWatchTools,
  importSkills,
  registerBuiltinTools,
  scanImportableSkills,
} from '@kiturone/kapibala-host/internal';
import minimist from 'minimist';
import { ActiveSessionController } from './active-session.js';
import { createDefaultCommandDispatcher } from './commands/assemble.js';
import type { CommandContext } from './commands/dispatcher.js';
import { runDoctorCommand } from './doctor.js';
import { buildCliHelpText, parseCliArgv } from './help.js';
import { CliInputCoordinator } from './input-coordinator.js';
import { parseLocalCommand, runLocalCommand } from './local-host/entry.js';
import { runOneShot } from './oneshot.js';
import { resolveProjectTrust } from './project-trust.js';
import { startREPL } from './repl.js';
import {
  extractWorktreeCliOption,
  openStartupSession,
  validateSessionStartup,
} from './session-startup.js';
import { CliApprovalChannel, CliQuestionChannel } from './ui/approval.js';
import { parseOutputDetail } from './ui/events.js';
import {
  HEADLESS_EXIT_CODES,
  assertBudgetPricingReady,
  initHeadlessFromArgs,
} from './ui/stream-json.js';
import { theme } from './ui/theme.js';
import { CLI_VERSION } from './version.js';
import { runWatchResume, setActiveWatchService } from './watch-context.js';
import { runSetupWizard } from './wizard.js';

/** 具名解释器或用户显式提供的解释器可执行文件全路径。 */
function isValidShellPreference(value: string): boolean {
  return (
    ['auto', 'bash', 'wsl', 'pwsh', 'powershell'].includes(value) ||
    /[\\/]/.test(value) ||
    value.toLowerCase().endsWith('.exe')
  );
}

/** 解析启动参数并管理独立会话、共享输入和退出清理；显式恢复失败不回退新建。 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv[0] === 'doctor') {
    await runDoctorCommand();
    return;
  }
  const localCommand = parseLocalCommand(argv);
  if (localCommand) {
    await runLocalCommand(localCommand);
    return;
  }
  const { normalizedArgv, worktree: startupWorktree } = extractWorktreeCliOption(argv);
  const args = parseCliArgv(normalizedArgv);
  if (args.help) {
    console.log(buildCliHelpText());
    process.exit(0);
  }
  if (args.version) {
    console.log(`kpbl v${CLI_VERSION}`);
    process.exit(0);
  }
  let headlessInit: ReturnType<typeof initHeadlessFromArgs>;
  try {
    headlessInit = initHeadlessFromArgs(args);
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = HEADLESS_EXIT_CODES.invalidConfig;
    return;
  }
  const { options: headless, stdoutGuard } = headlessInit;
  // 启动即预热 OS 沙箱探针缓存，使首条工具调用与无头 init 事件零阻塞命中；失败静默，后续按需重探。
  void probeOsSandbox().catch(() => {});
  const requestedRole = parsePrimaryModelRole(args.role);
  const outputDetail = parseOutputDetail(args['output-detail']);

  // 0. 内置模型清单升级与启动互斥预检
  validateSessionStartup({
    continue: args.continue,
    resume: args.resume,
    worktree: startupWorktree,
  });
  // 厂商换代后老配置里的 modelName 会指向已退役模型（如 deepseek-chat 已不可访问）。
  // 这里只动全局配置文件，且仅在版本落后时写回；失败不能挡住启动。
  try {
    const catalogChanges = migrateGlobalSettingsCatalog();
    if (catalogChanges.length > 0) {
      console.log(theme.info(`⬆ 内置模型清单已更新（${catalogChanges.length} 项）：`));
      for (const change of catalogChanges) {
        console.log(theme.subtle(`  · ${change}`));
      }
    }
  } catch (err: unknown) {
    console.error(theme.warning(`[kapibala] 内置模型清单升级失败：${(err as Error).message}`));
  }

  // 1. 加载 settings
  // 项目根只解析一次：信任检查复用该结果，SessionManager 在缓存窗口内直接命中，避免重复 Git 探测。
  const startupCwd = fs.realpathSync.native(path.resolve(process.cwd()));
  const projectIdentity = resolveSessionProject(startupCwd);
  if (startupWorktree?.enabled && !projectIdentity.gitWorktree) {
    throw new Error(`当前目录不是 Git 仓库，无法使用 --worktree 创建受管工作树: ${startupCwd}`);
  }
  const trustResult = await resolveProjectTrust(loadSettings(), {
    projectRoot: projectIdentity.projectRoot,
  });
  if (trustResult.status === 'rejected') {
    console.error(theme.danger('项目配置未获信任，Kapibala 已退出。'));
    process.exitCode = 2;
    return;
  }
  if (trustResult.status === 'non_interactive') {
    console.error(
      theme.danger('检测到未信任的项目配置；非交互环境无法确认信任，Kapibala 已退出。'),
    );
    process.exitCode = 2;
    return;
  }
  const { settings, sourcePath } = trustResult.loaded;
  const modeNames: Record<string, SessionMode> = {
    approval: 'Approval',
    plan: 'Plan',
    auto: 'Auto',
    'full-access': 'FullAccess',
  };
  const requestedMode =
    typeof args.permission === 'string' ? modeNames[args.permission.toLowerCase()] : undefined;
  if (args.permission && !requestedMode)
    throw new Error(`Unknown permission mode: ${args.permission}`);
  const defaultMode =
    settings.permissionMode === 'FullAccess' ? 'Approval' : (settings.permissionMode ?? 'Approval');
  if (settings.permissionMode === 'FullAccess')
    console.error('[kapibala] 用户配置不能默认启用 FullAccess，本次使用 Approval。');
  const mode = requestedMode ?? defaultMode;

  // 命令行参数覆盖
  const targetModelId = args.model || settings.defaultModel;
  let activeProfile =
    settings.profiles.find((p) => p.id === targetModelId) ||
    BUILTIN_PROFILES.find((p) => p.id === targetModelId);

  if (!activeProfile) {
    // 显式指定的模型不静默替换：与 --permission 非法时直接失败保持一致，
    // 避免用户在错误的模型上产生真实 API 费用与行为偏差。
    if (args.model) throw new Error(`Unknown model id: ${args.model}`);
    if (settings.defaultModel) {
      const fallbackId = settings.profiles[0]?.id ?? BUILTIN_PROFILES[0]!.id;
      console.error(
        theme.warning(
          `[kapibala] 配置的默认模型 ${settings.defaultModel} 不存在，已回退到 ${fallbackId}。`,
        ),
      );
    }
    activeProfile = settings.profiles[0] ?? BUILTIN_PROFILES[0]!;
  }

  const temporaryOverrides = {
    ...(args['base-url'] ? { baseURL: args['base-url'] as string } : {}),
    ...(args['api-key'] ? { apiKey: args['api-key'] as string } : {}),
  };
  if (requestedRole === 'default') activeProfile = { ...activeProfile, ...temporaryOverrides };

  // 2. 检测可用性，若完全无配置则唤起初次向导
  // 统一检查独立密钥与同厂商启用中的多账号额度池，避免仅配置额度池时误判为无密钥。
  let activeApiKey = resolveEffectiveApiKey(activeProfile, settings)?.key;
  if (requestedRole !== 'default') {
    const id = settings.modelRouting?.[requestedRole];
    const configured = settings.profiles.find((profile) => profile.id === id);
    if (!configured)
      throw new Error(
        `角色 ${requestedRole} 尚未配置可用模型，请使用 /model ${requestedRole} <id>。`,
      );
    const roleProfile = { ...configured, ...temporaryOverrides };
    if (!resolveEffectiveApiKey(roleProfile, settings))
      throw new Error(
        `角色 ${requestedRole} 的模型 '${roleProfile.id}' 没有可用密钥，请先配置厂商密钥。`,
      );
  }
  const manager = new SessionManager({
    workspaceRoot: startupCwd,
    cwd: startupCwd,
    onDiagnostic: (message) => console.error(`[kapibala] ${message}`),
  });
  let controller: ActiveSessionController | undefined;
  let agentRuntime: AgentRuntime | undefined;
  let externalService: ExternalSessionService | undefined;
  const inputCoordinator = new CliInputCoordinator();
  try {
    const restoredHandle =
      args.resume === undefined
        ? undefined
        : await manager.open(args.resume, { autoUpgradeLegacy: true });
    if (
      requestedRole === 'default' &&
      !activeApiKey &&
      activeProfile.apiKeyEnv !== API_KEY_ENV_NONE
    ) {
      if (!inputCoordinator.interactive)
        throw new Error('尚未配置模型密钥；非交互环境请通过厂商环境变量或全局设置配置。');
      const { profile, apiKey } = await runSetupWizard({
        question: (prompt) => inputCoordinator.question(prompt),
        secretReader: (prompt) => inputCoordinator.readSecret(prompt),
      });
      activeProfile = profile;
      activeApiKey = apiKey;
      Object.assign(settings, loadSettings().settings);
    }

    // 3. 构建当前宿主配置；每次切换重新创建 Session，不继承旧授权缓存。
    const models = new CliModelBindings(
      settings,
      { ...activeProfile, ...(activeApiKey ? { apiKey: activeApiKey } : {}) },
      (message) => console.error(`[kapibala] ${message}`),
      requestedRole !== 'default',
      { [requestedRole]: temporaryOverrides },
    );
    const preference = args.shell ?? settings.shell?.preference ?? 'auto';
    if (!isValidShellPreference(preference)) throw new Error(`Unknown shell: ${preference}`);
    const isTrusted = isProjectTrusted(settings, manager.project.projectRoot);
    const leaseCoordinator = new WorkspaceLeaseCoordinator();
    const homeDirectory = os.homedir();
    const observability = new HostObservabilityHub({
      homeDir: homeDirectory,
      process: 'cli',
      debug: Boolean(args.debug),
      onDiagnostic: (message) => console.error(`[kapibala] ${message}`),
    });
    const executionCoordinator = new ExecutionRootCoordinator();
    const checkpointService = new CheckpointService({
      homeDir: homeDirectory,
      eventLogger: observability.forDomain('host.checkpoint'),
    });
    const worktreeService = new WorktreeService({
      homeDir: homeDirectory,
      coordinator: executionCoordinator,
      eventLogger: observability.forDomain('host.worktree'),
    });
    const approvalChannel = new CliApprovalChannel();
    const questionChannel = new CliQuestionChannel();
    const approvalHub = new SessionApprovalHub(approvalChannel, {
      eventLogger: observability.forDomain('host.permission'),
      sessionId: () => controller?.session.conversationId ?? 'cli',
    });
    const rootApprovalChannel = approvalHub.createRootChannel();
    const sharedPermissionsConfig = new PermissionsConfigService({
      homeDir: homeDirectory,
      projectRoot: projectIdentity.projectRoot,
      eventLogger: observability.forDomain('host.permission'),
      onDiagnostic: (message) => console.error(`[kapibala] ${message}`),
    });
    const sharedBlobStore = new BlobStore({
      homeDir: homeDirectory,
      eventLogger: observability.forDomain('core.media'),
    });
    const resolveSubagentScopedRules = (): ScopedPermissionRuleEntry[] => {
      const sessionRules: ScopedPermissionRuleEntry[] = (
        controller?.session.getSessionPermissionRules() ?? []
      ).map((rule) => ({ scope: 'session', rule }));
      return [...sessionRules, ...sharedPermissionsConfig.getEffectiveScopedRules()];
    };
    const buildSubagentOptions = () => ({
      manager,
      models,
      settings,
      preference,
      isTrusted,
      approvalChannel,
      approvalHub,
      runtime: agentRuntime,
      leaseCoordinator,
      homeDirectory,
      executionCoordinator,
      eventLogger: observability.logger,
      resolvePermissionRuleEntries: resolveSubagentScopedRules,
      resolveImageBlob: sharedBlobStore.createBlobResolver(),
      stageImageBlob: sharedBlobStore.createBlobStager(),
    });
    const agentRegistry = new AgentRegistry(
      getCliAgentRoots(settings, { cwd: startupCwd, projectRoot: projectIdentity.projectRoot }),
    );
    await agentRegistry.refresh();
    // `--agent` 只改变后续委派的默认代理，不改变根会话模型、工具或系统提示词。
    if ('agent' in args) {
      const rawAgent = typeof args.agent === 'string' ? args.agent.trim() : '';
      if (!rawAgent) {
        throw new Error('选项 --agent 需要指定自定义代理名称（请用 /agents list 查看可用代理）');
      }
    }
    const startupAgentName =
      typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined;
    if (startupAgentName) {
      const agent = agentRegistry.get(startupAgentName);
      if (!agent || !agent.available || agent.mode === 'primary') {
        throw new Error(
          `自定义代理不可用或仅限主任务: ${startupAgentName}（请用 /agents list 查看可用代理）`,
        );
      }
    }
    agentRuntime = new AgentRuntime({
      worktreeProvider: worktreeService.asSubagentWorktreeProvider(),
      runner: (...runnerArgs) => createCliSubagentRunner(buildSubagentOptions())(...runnerArgs),
      // 续聊执行器与首次派发共享同一套装配；缺失时 send_agent 会明确拒绝而非静默失败。
      resumer: (...resumerArgs) => createCliSubagentResumer(buildSubagentOptions())(...resumerArgs),
      // 重启后从委派头重建幂等索引：同一 requestId 不会重复派发第二个委派会话。
      restoredRequests: readDelegationRequestEntries(manager),
      validateModelOverride: (modelId: string) => settings.profiles.some((p) => p.id === modelId),
      outboxPath: path.join(projectIdentity.projectRoot, '.kapibala', 'outbox.jsonl'),
      agentRegistry,
    });
    // 记忆按逻辑项目根选桶，普通会话与绑定的受管 Worktree 共用同一份记忆。
    const memoryStore = new ProjectMemoryStore({
      homeDirectory,
      workspaceRoot: projectIdentity.projectRoot,
      eventLogger: observability.forDomain('host.memory'),
    });
    const builtinTools = new ToolRegistry();
    try {
      registerBuiltinTools(builtinTools, {
        cwd: startupCwd,
        shell: preference,
        disableShell: args['disable-shell'] || settings.shell?.enabled === false,
        runtime: agentRuntime,
        memory: memoryStore,
      });
    } catch (error: unknown) {
      if (preference !== 'auto') throw error;
      console.error(
        `[kapibala] 命令解释器不可用，本次禁用 run_command: ${(error as Error).message}`,
      );
    }
    const mcpOptions = resolveCliMcpOptions({
      projectRoot: projectIdentity.projectRoot,
      isProjectTrusted: isTrusted,
      noMcp: args.mcp === false || Boolean(args['no-mcp']),
    });
    for (const diag of mcpOptions.diagnostics) {
      if (diag.severity === 'error') {
        console.error(theme.danger(`[kapibala] MCP 配置错误: ${diag.message}`));
      } else if (diag.severity === 'warning') {
        console.error(theme.warning(`[kapibala] MCP 配置警告: ${diag.message}`));
      }
    }
    const oneShotPrompt = args.prompt || (args._.length > 0 ? args._.join(' ') : null);
    if (requestedMode === 'Plan' && (oneShotPrompt || !inputCoordinator.interactive))
      throw new Error('INTERACTIVE_PLAN_REQUIRED');
    let createdStartupWorktree: Awaited<ReturnType<WorktreeService['create']>> | undefined;
    try {
      await manager.importLegacy();
      if (startupWorktree?.enabled) {
        const rawRelCwd = path.relative(projectIdentity.projectRoot, startupCwd);
        const relativeCwd =
          rawRelCwd && !rawRelCwd.startsWith('..') && !path.isAbsolute(rawRelCwd)
            ? rawRelCwd
            : undefined;
        createdStartupWorktree = await worktreeService.create({
          projectRoot: projectIdentity.projectRoot,
          ...(startupWorktree.branch ? { branch: startupWorktree.branch.trim() } : {}),
          ...(typeof oneShotPrompt === 'string' && oneShotPrompt.trim()
            ? { name: oneShotPrompt.trim() }
            : {}),
          ...(relativeCwd ? { relativeCwd } : {}),
        });
      }
      let initialHandle: import('@kiturone/kapibala').ManagedSession;
      try {
        initialHandle =
          restoredHandle ??
          (await openStartupSession(manager, {
            continue: args.continue,
            resume: args.resume,
            worktree: startupWorktree,
            worktreeBinding: createdStartupWorktree?.binding,
          }));
      } catch (openErr) {
        if (createdStartupWorktree) {
          await worktreeService
            .remove({ id: createdStartupWorktree.record.id, force: true })
            .catch(() => {});
          createdStartupWorktree = undefined;
        }
        throw openErr;
      }
      const sessionWatches = new WeakMap<AgentSession, WatchService>();
      const activateSessionWatches = (target: AgentSession) => {
        const svc = sessionWatches.get(target);
        setActiveWatchService(svc);
        svc?.start().catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`[kapibala] 恢复会话监视状态失败: ${msg}`);
        });
      };
      const factory = async (handle: import('@kiturone/kapibala').ManagedSession) => {
        const persistedWorktree = handle.store.getWorktreeBinding
          ? handle.store.getWorktreeBinding()
          : handle.header?.worktree;
        let execRoot = projectIdentity.projectRoot;
        let execCwd = startupCwd;
        if (persistedWorktree) {
          if (
            fs.existsSync(persistedWorktree.worktreePath) &&
            worktreeService.verifyLink(projectIdentity.projectRoot, persistedWorktree.worktreePath)
          ) {
            execRoot = fs.realpathSync.native(persistedWorktree.worktreePath);
            execCwd =
              createdStartupWorktree && persistedWorktree.id === createdStartupWorktree.binding.id
                ? createdStartupWorktree.executionCwd
                : execRoot;
          } else {
            throw new Error(
              `会话绑定的受管工作树不可用或回链校验未通过: ${persistedWorktree.worktreePath}`,
            );
          }
        }
        const blobStore = new BlobStore({
          eventLogger: observability.forDomain('core.media', handle.conversationId),
          sessionId: handle.conversationId,
        });
        const permissionsConfig = new PermissionsConfigService({
          projectRoot: projectIdentity.projectRoot,
          eventLogger: observability.forDomain('host.permission', handle.conversationId),
          sessionId: handle.conversationId,
          onDiagnostic: (message) => console.error(`[kapibala] ${message}`),
        });
        // 重新打开会话时读取最新记忆，旧文件损坏或暂时不可读不阻断启动。
        let memoryInjection: string | undefined;
        try {
          memoryInjection = memoryStore.readInjectionSync();
        } catch {
          /* 记忆可通过显式管理入口修复，模型对话仍可继续。 */
        }
        const created = new AgentSession({
          leaseCoordinator,
          loggingDirectory: path.join(os.homedir(), '.kapibala'),
          auditRecoveryDirectory: path.join(os.homedir(), '.kapibala/audit'),
          eventLogger: observability.logger,
          ...(memoryInjection ? { projectMemory: memoryInjection } : {}),
          resolveImageBlob: blobStore.createBlobResolver(),
          stageImageBlob: blobStore.createBlobStager(handle.conversationId),
          defaultProfile: models.defaultBinding.profile,
          skills: getCliSkillOptions(settings, {
            cwd: execCwd,
            projectRoot: projectIdentity.projectRoot,
            pluginLogger: observability.forDomain('host.plugin', handle.conversationId),
            sessionId: handle.conversationId,
          }),
          // Fork 技能复用普通派发的两阶段事务：受理即返回，父提交后异步激活。
          forkSkillLauncher: createForkSkillLauncher({
            runtime: agentRuntime!,
            leaseCoordinator,
            sessionId: handle.conversationId,
            workspaceRoot: execRoot,
            executionCwd: execCwd,
          }),
          defaultProvider: models.defaultBinding.provider,
          store: handle.store,
          conversationId: handle.conversationId,
          workspaceRoot: execRoot,
          executionCwd: execCwd,
          rootDir: execRoot,
          projectRoot: projectIdentity.projectRoot,
          cwd: execCwd,
          gitBranch: persistedWorktree?.branch ?? manager.project.gitBranch,
          logger: args.debug ? (message) => console.error(`[DEBUG] ${message}`) : undefined,
          onDiagnostic: (message) => console.error(`[kapibala] ${message}`),
          mode: controller?.session.getMode() ?? mode,
          permissionRules: settings.permissionRules,
          resolvePermissionRuleEntries: () => permissionsConfig.getEffectiveScopedRules(),
          onPersistApprovalRule: async (scope, rule) => {
            await permissionsConfig.upsertRule(scope, rule);
          },
          approvalChannel: rootApprovalChannel,
          questionHandler: questionChannel.handle,
          planOrigin: oneShotPrompt || !inputCoordinator.interactive ? 'headless' : 'interactive',
        });
        if (!oneShotPrompt && inputCoordinator.interactive)
          created.setPlanReviewHandler(questionChannel.reviewPlan);
        if (persistedWorktree) {
          try {
            registerBuiltinTools(created.tools, {
              cwd: execCwd,
              shell: preference,
              disableShell: args['disable-shell'] || settings.shell?.enabled === false,
              runtime: agentRuntime,
              memory: memoryStore,
            });
          } catch (toolErr: unknown) {
            if (preference !== 'auto') throw toolErr;
          }
        } else {
          for (const tool of builtinTools.list()) created.tools.register(tool);
        }
        // 监视服务先登记不立即启动：等会话 init 成功并正式发布为活动会话后再激活轮询，
        // 防止 /resume 准备失败时提前销毁旧会话监视，也避免 -p 单次模式残留后台轮询。
        const watchInbox = new WatchInbox(handle.store);
        const watches = new WatchService({
          workspaceRoot: execRoot,
          store: handle.store,
          processRegistry: created.processRegistry,
          eventLogger: observability.forDomain('host.watch', handle.conversationId),
          sessionId: handle.conversationId,
          deliver: async (notification, branchId) => {
            const written = await watchInbox.consume(notification, branchId);
            if (written && branchId === handle.store.getActiveBranchId()) {
              await created.syncExternalHistory();
            }
            return written;
          },
          isIdle: () => !created.isBusy() && !inputCoordinator.isBusy(),
          resume: (input, signal) => runWatchResume(created, input, signal),
        });
        sessionWatches.set(created, watches);
        for (const tool of createWatchTools(watches)) created.tools.register(tool);
        const hookLogger = observability.forDomain('host.hook', handle.conversationId);
        const hooksConfig = new HooksConfigService({
          projectRoot: projectIdentity.projectRoot,
          eventLogger: hookLogger,
          sessionId: handle.conversationId,
        });
        attachHooksToSession(created, hooksConfig, {
          projectRoot: projectIdentity.projectRoot,
          executionRoot: execRoot,
          shellPreference: preference,
          eventLogger: hookLogger,
        });
        attachProjectTools({
          session: created,
          root: execRoot,
          projectRoot: projectIdentity.projectRoot,
          homeDirectory,
          conversationId: handle.conversationId,
          trusted: isTrusted,
          observability,
        });
        models.attach(created, controller ? models.selectedRole : requestedRole);
        try {
          await attachMcpToSession(
            created,
            mcpOptions,
            inputCoordinator,
            inputCoordinator.interactive,
            observability.forDomain('host.mcp', created.conversationId),
          );
        } catch (attachErr: unknown) {
          const msg = attachErr instanceof Error ? attachErr.message : String(attachErr);
          console.error(`[kapibala] MCP 启动异常，已降级会话启动: ${msg}`);
        }
        // 跨引擎派发工具惰性解析外部服务（会话工厂早于服务初始化执行）；无服务时返回可操作错误。
        created.tools.register(
          createDelegateExternalTool({
            getExternal: () => externalService,
            worktrees: worktreeService,
            approvalChannel,
          }),
        );
        return created;
      };
      const initial = await factory(initialHandle);
      await initial.init();
      controller = new ActiveSessionController({
        manager,
        factory,
        current: { session: initial, handle: initialHandle },
        onDiagnostic: (message) => console.error(`[kapibala] ${message}`),
        onSwitched: (event) => {
          approvalHub.cache.clear();
          if (controller) activateSessionWatches(controller.session);
          console.log(`活动会话: ${event.conversationId}`);
        },
      });
      const active = controller;
      if (args.resume || args.continue) {
        console.log(
          `已加载会话 ${active.session.conversationId}（${active.session.getHistory().length} 条消息）`,
        );
        if (active.handle.branchDrift)
          console.log(
            `分支环境已变化: ${active.handle.branchDrift.createdBranch ?? '无'} → ${active.handle.branchDrift.currentBranch ?? '无'}；保持本次工作目录。`,
          );
      }
      const dispatcher = createDefaultCommandDispatcher();
      externalService = new ExternalSessionService({
        homeDir: os.homedir(),
        checkpoints: checkpointService,
        worktrees: worktreeService,
        executionCoordinator,
        eventLogger: observability.forDomain('host.external'),
        isWorkspaceTrusted: (root) =>
          isProjectTrusted(settings, root) ||
          isProjectTrusted(
            loadSettings({ cwd: root, homeDir: os.homedir(), includeProject: false }).settings,
            root,
          ),
      });
      const commandContext: CommandContext = {
        get session() {
          return active.session;
        },
        get executionRoot() {
          return active.session.workspaceRoot;
        },
        controller: active,
        dispatcher,
        eventLogger: observability.logger,
        clearApprovalCache: () => {
          approvalHub.cache.clear();
          active.session.clearApprovalCache();
        },
        runtime: agentRuntime,
        ...(startupAgentName ? { defaultAgent: startupAgentName } : {}),
        external: externalService,
        checkpoints: checkpointService,
        worktrees: worktreeService,
        executionCoordinator,
        settings,
        settingsPath: sourcePath,
        projectRoot: projectIdentity.projectRoot,
        // 导入能力在命令显式调用时才扫描，不预热；信任状态与目标作用域每次按当前参数重算。
        scanImportableSkills: (scope) =>
          scanImportableSkills({
            homeDir: os.homedir(),
            projectRoot: projectIdentity.projectRoot,
            projectTrusted: isProjectTrusted(settings, projectIdentity.projectRoot),
            settings,
            scope,
          }),
        importSkills: (request) =>
          importSkills({
            homeDir: os.homedir(),
            projectRoot: projectIdentity.projectRoot,
            projectTrusted: isProjectTrusted(settings, projectIdentity.projectRoot),
            settings,
            scope: request.scope,
            items: request.items,
            overwrite: request.overwrite,
          }),
        onModelSwitched: (newProfileId) => {
          const { settings: fresh, sourcePath: freshPath } = loadSettings();
          Object.assign(settings, fresh);
          commandContext.settingsPath = freshPath;
          const profile =
            settings.profiles.find((candidate) => candidate.id === newProfileId) ??
            BUILTIN_PROFILES.find((candidate) => candidate.id === newProfileId);
          if (!profile) throw new Error(`未找到模型 Profile '${newProfileId}'`);
          models.switchDefault(active.session, profile.id);
        },
        onRoleBound: (role, id) => models.bindRole(active.session, role, id),
        onRoleSelected: (role) => models.selectRole(active.session, role),
        onCredentialsUpdated: (id) => models.refreshCredentials(active.session, id),
        onBeforeRemoveWorktree: async (record) => {
          if (!externalService) return;
          const idleExternals = externalService
            .listSessions(projectIdentity.projectRoot)
            .filter(
              (ext) =>
                ext.status === 'idle' &&
                ext.worktree &&
                isSamePath(ext.worktree.worktreePath, record.worktreePath),
            );
          for (const ext of idleExternals) {
            await externalService.closeSession(ext.id, projectIdentity.projectRoot).catch(() => {});
          }
        },
        onExit: () => {
          inputCoordinator.close();
        },
      };
      if (createdStartupWorktree) {
        console.log(
          theme.info(
            `${theme.glyphs.worktree} 已创建并进入受管独立工作树 [${createdStartupWorktree.binding.id}] (${createdStartupWorktree.binding.branch}) -> ${createdStartupWorktree.binding.worktreePath}`,
          ),
        );
      }
      if (oneShotPrompt && typeof oneShotPrompt === 'string' && oneShotPrompt.trim()) {
        try {
          assertBudgetPricingReady(
            active.session.getActiveProfile().pricing,
            headless.maxBudgetUsd,
          );
        } catch (err: unknown) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = HEADLESS_EXIT_CODES.invalidConfig;
          return;
        }
        const exitCode = await runOneShot({
          session: active.session,
          controller: active,
          inputCoordinator,
          prompt: oneShotPrompt.trim(),
          debug: Boolean(args.debug),
          outputDetail,
          approvalChannel,
          projectRoot: projectIdentity.projectRoot,
          checkpoints: checkpointService,
          executionCoordinator,
          runtime: agentRuntime,
          outputFormat: headless.outputFormat,
          includeThinking: headless.includeThinking,
          maxTurns: headless.maxTurns,
          maxBudgetUsd: headless.maxBudgetUsd,
          dontAsk: headless.dontAsk,
          onApprovalBlocked: headless.onApprovalBlocked,
          stdoutGuard,
        });
        if (exitCode) process.exitCode = exitCode;
        return;
      }
      activateSessionWatches(active.session);
      await startREPL({
        session: active.session,
        controller: active,
        inputCoordinator,
        dispatcher,
        context: commandContext,
        debug: Boolean(args.debug),
        outputDetail,
        approvalChannel,
        questionChannel,
      });
    } finally {
      setActiveWatchService(undefined);
      approvalHub.dispose();
      if (externalService) await externalService.dispose();
      if (agentRuntime) await agentRuntime.close();
      if (controller) await controller.close();
      else await manager.close();
    }
  } finally {
    stdoutGuard?.uninstall();
    inputCoordinator.close();
    if (!controller) await manager.close();
  }
}
