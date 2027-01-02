import type { AgentSession, ModelRole, PrimaryModelRole } from '@kiturone/kapibala';
import type {
  CheckpointService,
  ExecutionRootCoordinator,
  ExternalSessionService,
  SkillImportResult,
  SkillImportScan,
  SkillImportSelection,
  UserSettings,
  WorktreeRecord,
  WorktreeService,
} from '@kiturone/kapibala-host/internal';
import type { ActiveSessionController } from '../active-session.js';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandOutput } from '../command-output.js';
import type { SelectConfig } from '../ui/select.js';
import type { CommandDefinition } from './catalog.js';

/**
 * 命令处理器的宿主环境：能力全部以回调注入，命令层不得直接触达终端或输入协调器。
 * `session` 始终是当前活动会话，切换后由宿主换新，处理器不得跨轮次缓存。
 */
export interface CommandContext {
  /** 仅由本机 REPL 显式注入，缺失时不得回退到全局用户目录。 */
  bots?: () => import('@kiturone/kapibala-host/internal').BotRuntime;
  teams?: () => import('@kiturone/kapibala-host/internal').TeamRuntime;
  session: AgentSession;
  settings: UserSettings;
  /** 宿主接收命令结果与诊断；缺省保留文本模式 stdout/stderr，不影响秘密输入端口。 */
  output?: CommandOutput;
  /** 实际生效的配置文件路径；仅使用内置默认（未加载文件）时缺省。 */
  settingsPath?: string;
  /**
   * 全局配置根目录（HOME 语义）；命令介导的全局写入（默认模型、路由、密钥）经它透传，
   * 隔离环境（如桌面 e2e 的 KPBL_DESKTOP_HOME）不传会把变更写穿到真实用户 HOME。
   */
  homeDir?: string;
  /** 模型切换已在宿主侧生效（含设置重载与绑定重建）后回调。 */
  onModelSwitched: (newProfileId: string) => void;
  /** 角色绑定持久化成功后回调，宿主据此同步运行时绑定。 */
  onRoleBound?: (role: Exclude<ModelRole, 'default'>, profileId: string) => void;
  /** `/model route <role>` 的主任务角色选择回调，由宿主执行严格校验与切换。 */
  onRoleSelected?: (role: PrimaryModelRole) => void;
  /** 密钥写入成功后回调，宿主据此重建同组全部角色绑定。 */
  onCredentialsUpdated?: (profileId: string) => void;
  onExit: () => void | Promise<void>;
  readSecret?: (prompt: string) => Promise<string>;
  confirm?: (prompt: string) => Promise<boolean>;
  controller?: ActiveSessionController;
  dispatcher?: CommandDispatcher;
  /** 输入协调器是否正被问答占用；变更门禁会参考它避免打断进行中的确认。 */
  isInputBusy?: () => boolean;
  /** 阻塞式问答；undefined 返回值表示用户取消，命令应按取消语义收尾。 */
  question?: (prompt: string) => Promise<string | undefined>;
  select?: <T>(config: SelectConfig<T>) => Promise<T | null>;
  renderEvent?: (event: import('@kiturone/kapibala').SessionEvent) => void;
  /** 宿主按本轮渲染与活动会话取消规则消费技能运行流；只读命令不得调用。 */
  runSkill?: (name: string, task: string) => Promise<void>;
  /** 后台子代理任务树运行时调度器，供 /agents 等命令直接查询与调度。 */
  runtime?: import('@kiturone/kapibala').AgentRuntime;
  /** 启动参数 `--agent` 指定的默认派发代理；只影响后续委派，不改变根会话身份。 */
  defaultAgent?: string;
  /** 宿主按受控准备与活动会话取消规则消费提示词任务流；只读命令不得调用。 */
  runPreparedTask?: (
    task: string,
    prepare: (
      context: import('@kiturone/kapibala').PreparedTaskContext,
    ) => Promise<import('@kiturone/kapibala').PreparedTaskResult>,
  ) => Promise<void>;
  /**
   * 待发送引用草稿；`/quote` 挂载身份，下一条用户输入发送时注入并清空。
   * 宿主不提供时 `/quote` 明确报告「当前宿主不支持」，不静默降级。
   */
  references?: import('../quote-draft.js').QuoteDraft;
  /** 项目根（绝对路径）；宿主提供后导入命令才能定位项目级技能目录。 */
  projectRoot?: string;
  /**
   * 当前会话的监视服务门面；桌面等无全局单例的宿主经此注入 `/watches` 列表与取消能力，
   * 缺省回退到 CLI 单会话 `getActiveWatchService()`。
   */
  watches?: {
    list(): import('@kiturone/kapibala-host/internal').WatchView[];
    cancel(watchId: string): Promise<void>;
  };
  /**
   * 扫描外部 Harness 的可导入技能；只在命令显式调用时执行一次，不预热。
   * 宿主不提供时 `/skill import` 明确报告不支持，不返回空表冒充「没有可导入项」。
   */
  scanImportableSkills?: (scope?: 'global' | 'project') => Promise<SkillImportScan>;
  /** 执行技能导入；正文读取、原子写与溯源全部由宿主完成，命令层只传来源身份。 */
  importSkills?: (request: {
    scope: 'global' | 'project';
    items: SkillImportSelection[];
    overwrite?: boolean;
  }) => Promise<SkillImportResult>;
  /** 外部代理工作台服务；CLI REPL 与桌面宿主共用同一编排实例。 */
  external?: ExternalSessionService;
  /** 宿主级 Shadow Git 工作区检查点服务（供 `/checkpoints` 与 `/branch --restore-files` 调用）。 */
  checkpoints?: CheckpointService;
  /** 宿主级受管 Git Worktree 服务（供 `/worktrees`、`/delegate --worktree` 与 `/external start --worktree` 调用）。 */
  worktrees?: WorktreeService;
  /** 横跨本地会话与外部代理会话的物理执行根运行追踪与移除门闩协调器。 */
  executionCoordinator?: ExecutionRootCoordinator;
  /** 多步交互命令期间锁定输入协调器会话，防止后台子代理审批在步骤切换间隙抢占输入。 */
  withCommandSession?: <T>(action: () => Promise<T>) => Promise<T>;
  /** 当前会话实际物理执行根路径；绑定受管工作树时为 `worktreePath`，缺省取 `session.workspaceRoot`。 */
  executionRoot?: string;
  /** 检查点还原成功后通知宿主刷新累计 Diff 徽标与会话观察面。 */
  onCheckpointRestored?: () => void | Promise<void>;
  /** 移除受管工作树前由宿主关闭绑定于该路径的空闲会话与终端句柄。 */
  onBeforeRemoveWorktree?: (record: WorktreeRecord) => void | Promise<void>;
  /** 可选结构化运行日志与安全审计记录器；权限规则与钩子命令优先复用宿主统一中枢。 */
  eventLogger?: import('@kiturone/kapibala').EventLogger;
  /** 清理宿主与当前会话的审批记忆缓存（含 SessionApprovalHub 共享树缓存），防止已撤销权限被缓存继续放行。 */
  clearApprovalCache?: () => void;
}

/** 命令处理器：args 已按定义切分（rawTail 命令为单元素）；抛错由 dispatcher 统一捕获输出。 */
export type CommandHandler = (args: string[], ctx: CommandContext) => Promise<void> | void;

/**
 * 不带斜杠也生效的命令白名单别名。
 *
 * 只放「用户凭直觉一定会敲」的退出类命令：裸 `exit` 若不被识别，会被当成普通提问
 * 发给模型，既白烧一次 API 调用、又让用户以为程序卡住。
 *
 * 刻意做成**白名单**而不是「裸词也算命令」：后者会把 `help`、`status` 这类
 * 正常词汇（甚至英文提问里的词）误判成命令，反而更危险。
 * 必须是单个词（`exit now` 仍按普通提问处理），避免误伤自然语言。
 */
const BARE_ALIASES = new Map<string, string>([
  ['exit', 'exit'],
  ['quit', 'quit'],
]);

/**
 * 斜杠命令的路由与执行门禁。
 * dispatch 返回 false 表示输入不是命令（应交给模型）；变更类命令在会话/输入忙碌期被拒绝，
 * 只读命令始终放行。同名或别名重复注册会抛错，不产生半注册状态。
 */
export class CommandDispatcher {
  private readonly handlers = new Map<string, CommandHandler>();
  private readonly definitions = new Map<string, CommandDefinition>();
  /** 变更互斥门：一个变更类命令执行期间，其它变更类命令即使状态已空闲也不得重入。 */
  private mutationActive = false;

  /** 以只读诊断定义快速注册（无 usage/描述，且不做变更门禁）；需要门禁的命令应走 registerDefinition。 */
  register(command: string, handler: CommandHandler): void {
    this.registerDefinition(
      {
        name: command,
        usage: `/${command}`,
        description: '',
        group: 'diagnostic',
        mutates: () => false,
        validate: () => undefined,
      },
      handler,
    );
  }

  /** 主入口与别名共享定义，先检查所有名称冲突再注册，失败不产生半注册状态。 */
  registerDefinition(definition: CommandDefinition, handler: CommandHandler): void {
    const names = [definition.name, ...(definition.aliases ?? [])].map((name) =>
      name.toLowerCase(),
    );
    if (new Set(names).size !== names.length || names.some((name) => this.handlers.has(name)))
      throw new Error('Duplicate command or alias registration');
    for (const name of names) {
      this.handlers.set(name, handler);
      this.definitions.set(name, definition);
    }
  }

  /** 按名称或别名取定义；入参可带前导斜杠。 */
  getDefinition(name: string): CommandDefinition | undefined {
    return this.definitions.get(name.toLowerCase().replace(/^\//, ''));
  }
  /** 全部定义；别名与主名共享同一份，这里已去重。 */
  getDefinitions(): CommandDefinition[] {
    return [...new Set(this.definitions.values())];
  }

  /**
   * 路由一条输入：斜杠命令或裸退出别名。执行前先做参数校验与变更门禁检查，
   * 处理器抛错只输出不外传。返回 false 表示非命令，调用方应转交模型处理。
   */
  async dispatch(rawInput: string, ctx: CommandContext): Promise<boolean> {
    const trimmed = rawInput.trim();

    let command: string | undefined;
    let args: string[] = [];

    if (trimmed.startsWith('/')) {
      const match = rawInput.trimStart().match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
      command = match?.[1]?.toLowerCase();
      const tail = match?.[2] ?? '';
      args = this.definitions.get(command ?? '')?.rawTail
        ? tail.length
          ? [tail]
          : []
        : tail.trim()
          ? tail.trim().split(/\s+/)
          : [];
      // 单独一个 "/" 视为已处理（避免落到模型）
      if (!command) return true;
    } else {
      const parts = trimmed.split(/\s+/);
      const alias =
        parts.length === 1 ? BARE_ALIASES.get(parts[0]?.toLowerCase() ?? '') : undefined;
      if (!alias) return false;
      command = alias;
    }

    const handler = this.handlers.get(command);
    if (!handler) {
      resolveCommandOutput(ctx).log(`未知命令: /${command}。输入 /help 查看支持的命令。`);
      return true;
    }

    try {
      const definition = this.definitions.get(command)!;
      const validation = definition.validate(args);
      if (validation) throw new Error(`${validation}。用法: ${definition.usage}`);
      const mutating = definition.mutates(args);
      if (
        mutating &&
        (this.mutationActive ||
          ctx.controller?.isBusy() ||
          ctx.session.isBusy?.() ||
          ctx.isInputBusy?.())
      )
        throw new Error('会话忙，请等待执行和清理完成后重试');
      if (mutating) this.mutationActive = true;
      try {
        await handler(args, ctx);
      } finally {
        if (mutating) this.mutationActive = false;
      }
    } catch (err: unknown) {
      resolveCommandOutput(ctx).log(`命令执行失败: ${(err as Error).message}`);
    }

    return true;
  }
}
