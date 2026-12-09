import type {
  AgentRuntime,
  AgentSession,
  MemoryFileStore,
  PermissionRule,
} from '@kiturone/kapibala';
import { startSharedCronService } from './cron/index.js';
import { createDelegateExternalTool } from './external/delegate-tool.js';
import { HooksConfigService, attachHooksToSession } from './hooks/index.js';
import { LspService, attachPostEditDiagnostics } from './lsp/index.js';
import type { HostObservabilityHub } from './observability.js';
import { registerBuiltinTools } from './tool-registration.js';
import type { WorktreeService } from './worktree/service.js';

/** 为托管会话挂载内置工具（含 `cron_*`）、外部委派工具、生命周期钩子与受信任项目的 LSP 诊断。 */
export function attachManagedSessionCapabilities(params: {
  readonly session: AgentSession;
  readonly root: string;
  readonly projectRoot: string;
  readonly homeDirectory: string;
  readonly conversationId: string;
  readonly preference: string;
  readonly disableShell: boolean;
  readonly trusted: boolean;
  readonly runtime?: AgentRuntime;
  readonly memoryStore?: MemoryFileStore;
  readonly observability: HostObservabilityHub;
  readonly worktrees?: WorktreeService;
  readonly getExternal?: Parameters<typeof createDelegateExternalTool>[0]['getExternal'];
  readonly rootApproval: Parameters<typeof createDelegateExternalTool>[0]['approvalChannel'];
}): void {
  const cron = startSharedCronService({
    homeDirectory: params.homeDirectory,
    logger: params.observability.forDomain('host.automation', params.conversationId),
    worktrees: params.worktrees,
  });
  registerBuiltinTools(params.session.tools, {
    cwd: params.root,
    shell: params.preference,
    disableShell: params.disableShell,
    runtime: params.runtime,
    memory: params.memoryStore,
    cron,
  });
  if (params.getExternal && params.worktrees) {
    params.session.tools.register(
      createDelegateExternalTool({
        getExternal: params.getExternal,
        worktrees: params.worktrees,
        approvalChannel: params.rootApproval,
      }),
    );
  }
  const hookLogger = params.observability.forDomain('host.hook', params.conversationId);
  const hooksConfig = new HooksConfigService({
    homeDir: params.homeDirectory,
    projectRoot: params.projectRoot,
    eventLogger: hookLogger,
    sessionId: params.conversationId,
  });
  attachHooksToSession(params.session, hooksConfig, {
    projectRoot: params.projectRoot,
    executionRoot: params.root,
    shellPreference: params.preference,
    eventLogger: hookLogger,
  });
  // 项目信任与服务器批准均存续才启动；受管工作树从实际修改位置读取源码。
  if (params.trusted) {
    const lsp = LspService.forProject({
      homeDirectory: params.homeDirectory,
      projectRoot: params.projectRoot,
      eventLogger: params.observability.forDomain('host.lsp'),
    });
    attachPostEditDiagnostics(params.session, lsp, params.root);
  }
}

/** 合并会话级初始模型与宿主强制拒绝工具列表（如自动化禁止自繁殖，优先级高于用户规则）。 */
export function applyManagedSessionSettings<
  T extends {
    readonly defaultModel?: string;
    readonly permissionRules?: readonly PermissionRule[];
  },
>(base: T, initialProfileId?: string, forcedDenyTools?: readonly string[]): T {
  const withModel = initialProfileId ? { ...base, defaultModel: initialProfileId } : base;
  if (!forcedDenyTools?.length) return withModel;
  const denyRules: PermissionRule[] = forcedDenyTools.map((tool) => ({ action: 'deny', tool }));
  return { ...withModel, permissionRules: [...denyRules, ...(withModel.permissionRules ?? [])] };
}
