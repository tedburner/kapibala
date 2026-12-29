import {
  type AgentSession,
  AnthropicProvider,
  type EventLogger,
  ModelError,
  type ModelProfile,
  type ModelProvider,
  type ModelRole,
  OpenAICompatibleProvider,
  OpenAIResponsesProvider,
  type PrimaryModelRole,
  assembleCanonicalToolResults,
  resolveContextWindow,
} from '@kiturone/kapibala';
import { VisionBridgeProvider } from './media/vision-bridge.js';
import {
  AccountPoolProvider,
  collectPoolSecrets,
  loadCredentialPools,
  resolveCredentialPoolForGroup,
} from './pool/index.js';
import { PrivacyRedactingProvider, getOrCreateSessionPrivacyVault } from './privacy/index.js';
import { providerCategory } from './providers.js';
import {
  type UserSettings,
  credentialGroup,
  detectProviderFamily,
  resolveApiKeyDetailed,
  resolveBaseURL,
} from './settings.js';

/** 主任务角色全集（含 default）；--role 与 /model route 只接受这里的取值。 */
export const PRIMARY_MODEL_ROLES = ['default', 'planning', 'execution', 'fast'] as const;
/** 可在 modelRouting 中显式绑定 Profile 的角色（含 summary）；主任务角色未绑定时运行在 default 之上。 */
export const ROUTABLE_MODEL_ROLES = ['planning', 'execution', 'fast', 'summary'] as const;

/** 校验 CLI 主任务角色；summary 只服务摘要，不能作为 --role 或 route 主任务。 */
export function parsePrimaryModelRole(value: unknown): PrimaryModelRole {
  if (value === undefined) return 'default';
  if (typeof value === 'string' && PRIMARY_MODEL_ROLES.includes(value as PrimaryModelRole))
    return value as PrimaryModelRole;
  throw new Error('Invalid model role; use default, planning, execution or fast');
}

/**
 * 解析模型的有效可用密钥（优先独立凭据，其次同厂商启用中的多账号额度池）。
 *
 * 前置约束：仅用于可用性判定、顾问自动选型与余额查询；实际模型请求必须经
 * {@link createModelBinding} 与 `AccountPoolProvider` 实时读盘选槽，禁止将池密钥固化为兜底凭据。
 */
export function resolveEffectiveApiKey(
  profile: ModelProfile,
  settings?: Pick<UserSettings, 'profiles'>,
  homeDir?: string,
): { readonly key: string; readonly source: 'standalone' | 'pool' } | undefined {
  const standalone = resolveApiKeyDetailed(profile, settings);
  if (standalone?.key) {
    return { key: standalone.key, source: 'standalone' };
  }
  const actual: ModelProfile = {
    ...profile,
    baseURL: resolveBaseURL(profile).replace(/\/+$/, ''),
  };
  const group = credentialGroup(actual);
  const resolvedPool = resolveCredentialPoolForGroup(loadCredentialPools(homeDir), group);
  const accounts = resolvedPool?.pool.accounts ?? [];
  const poolAccount =
    accounts.find(
      (account) => account.enabled && account.status !== 'dead' && account.apiKey.trim().length > 0,
    ) ?? accounts.find((account) => account.enabled && account.apiKey.trim().length > 0);
  if (poolAccount) {
    return { key: poolAccount.apiKey, source: 'pool' };
  }
  return undefined;
}

/** 一份就绪的角色绑定：端点一致的 Profile 快照与按其协议构造的 Provider 成对出现。 */
export interface CliModelBinding {
  profile: ModelProfile;
  provider: ModelProvider;
}

/**
 * 按 Profile 显式协议创建原子绑定，不根据名称猜协议，不发送分类或探测请求。
 * @param profile 用户或目录 Profile；环境端点覆盖同步进入返回 Profile。
 * @param settings 用于同厂商密钥解析的有效设置。
 * @param options 未使用的 default 或明确配置的 summary 可保留缺密钥占位；真正使用时失败。
 * @returns 实际端点一致的 Profile 与 Provider；选中角色缺密钥或未知协议在请求前失败。
 */
export function createModelBinding(
  profile: ModelProfile,
  settings: Pick<UserSettings, 'profiles' | 'privacy' | 'visionBridge'>,
  options: {
    allowMissingCredentials?: boolean;
    baseURLOverride?: string;
    sessionId?: string;
    homeDir?: string;
    logger?: EventLogger;
    /** 内部递归防护标记：视觉桥自身构造视觉模型绑定时置 true，严禁再套视觉桥。 */
    skipVisionBridge?: boolean;
  } = {},
): CliModelBinding {
  const resolved = resolveApiKeyDetailed(profile, settings);
  // 大窗口自定义模型未显式声明 maxOutputTokens 时默认放宽至 16384，避免长回复或工具 JSON 在 4096 处被截断；
  // 不回写磁盘配置，且小于 128K 的模型仍保持底层保守预留。
  const defaultMaxOutput =
    profile.maxOutputTokens === undefined &&
    resolveContextWindow(profile.contextWindow).tokens >= 128_000
      ? 16_384
      : undefined;
  const actual: ModelProfile = {
    ...profile,
    ...(defaultMaxOutput !== undefined ? { maxOutputTokens: defaultMaxOutput } : {}),
    baseURL: (options.baseURLOverride ?? resolveBaseURL(profile)).replace(/\/+$/, ''),
  };
  const group = credentialGroup(actual);
  const resolvedPool = resolveCredentialPoolForGroup(loadCredentialPools(options.homeDir), group);
  const configuredPool = resolvedPool?.pool;
  const firstEnabledPoolAccount = configuredPool?.accounts.find(
    (account) => account.enabled && account.apiKey.trim().length > 0,
  );
  const standaloneApiKey = resolved?.key;
  const hasPoolAccount = Boolean(firstEnabledPoolAccount && resolvedPool);
  if (!standaloneApiKey && !hasPoolAccount) {
    if (!options.allowMissingCredentials)
      throw new Error(`模型 '${profile.id}' 没有可用密钥，请配置该厂商密钥。`);
    return {
      profile: actual,
      provider: {
        name: actual.provider,
        credentialsReady: false,
        binding: {
          protocol: actual.provider,
          baseURL: actual.baseURL,
          modelName: actual.modelName,
          workspaceId: actual.anthropicWorkspaceId,
        },
        create() {
          return {
            [Symbol.asyncIterator]() {
              return {
                async next(): Promise<never> {
                  throw new ModelError('模型绑定没有可用密钥，请配置厂商密钥后重试。', {
                    code: 'MODEL_CREDENTIALS_MISSING',
                    stage: 'request',
                    retryable: false,
                  });
                },
              };
            },
          };
        },
        assembleToolResults: assembleCanonicalToolResults,
      },
    };
  }
  const createBaseProvider = (apiKey: string): ModelProvider => {
    const common = {
      baseURL: actual.baseURL,
      apiKey,
      modelName: actual.modelName,
      supportsVision: actual.supportsVision === true,
    };
    switch (actual.provider) {
      case 'anthropic':
        return new AnthropicProvider({ ...common, workspaceId: actual.anthropicWorkspaceId });
      case 'openai-responses':
        return new OpenAIResponsesProvider({
          ...common,
          supportsThinking: actual.supportsThinking,
        });
      case 'openai-compatible':
        return new OpenAICompatibleProvider({
          ...common,
          supportsThinking: actual.supportsThinking,
          // DeepSeek 官方端点默认回放推理内容；chatCapabilities.replayReasoningContent 显式声明优先。
          replayReasoningContent: detectProviderFamily(profile) === 'deepseek',
          chatCapabilities: actual.chatCapabilities,
        });
      default:
        throw new Error(`模型 '${profile.id}' 的 provider 协议不受支持。`);
    }
  };

  // 第 3 层：同 Provider 多账号额度池与故障转移（仅在已配置多账号池时包装；严禁把池内密钥固化进 fallbackProvider）
  const standaloneProvider = standaloneApiKey ? createBaseProvider(standaloneApiKey) : undefined;
  let provider: ModelProvider =
    hasPoolAccount && resolvedPool
      ? new AccountPoolProvider({
          providerGroup: resolvedPool.key,
          modelId: actual.id,
          homeDir: options.homeDir,
          sessionId: options.sessionId,
          logger: options.logger,
          createInnerProvider: createBaseProvider,
          ...(standaloneProvider
            ? { fallbackProvider: standaloneProvider }
            : {
                providerName: actual.provider,
                binding: {
                  protocol: actual.provider,
                  baseURL: actual.baseURL,
                  modelName: actual.modelName,
                  workspaceId: actual.anthropicWorkspaceId,
                },
                credentialsReady: true,
              }),
        })
      : standaloneProvider!;

  // 第 2 层：发模型前本地透明隐私脱敏
  const privacyConfig = settings.privacy;
  const category = providerCategory(actual);
  if (
    privacyConfig?.enabled &&
    !privacyConfig.unredactedProviders?.includes(category) &&
    !privacyConfig.unredactedProviders?.includes(actual.id)
  ) {
    provider = new PrivacyRedactingProvider({
      inner: provider,
      config: privacyConfig,
      vault: options.sessionId ? getOrCreateSessionPrivacyVault(options.sessionId) : undefined,
      sessionId: options.sessionId,
      logger: options.logger,
    });
  }

  // 第 1 层（最外层）：纯文本模型前置视觉桥（转述文字自动落入第 2 层脱敏）
  const visionConfig = settings.visionBridge;
  if (
    !options.skipVisionBridge &&
    visionConfig?.enabled &&
    visionConfig.modelId &&
    visionConfig.modelId !== actual.id
  ) {
    const visionProfile = settings.profiles.find((p) => p.id === visionConfig.modelId);
    if (visionProfile) {
      const visionCategory = providerCategory(visionProfile);
      const visionUnredacted =
        privacyConfig?.unredactedProviders?.includes(visionCategory) === true ||
        privacyConfig?.unredactedProviders?.includes(visionProfile.id) === true;
      provider = new VisionBridgeProvider({
        inner: provider,
        config: visionConfig,
        targetSupportsVision: actual.supportsVision === true,
        targetModelId: actual.id,
        privacyConfig,
        visionProviderUnredacted: visionUnredacted,
        sessionId: options.sessionId,
        logger: options.logger,
        createVisionProvider: () =>
          createModelBinding(visionProfile, settings, {
            homeDir: options.homeDir,
            sessionId: options.sessionId,
            logger: options.logger,
            skipVisionBridge: true,
          }).provider,
      });
    }
  }
  return { profile: actual, provider };
}

/** CLI 进程内模型宿主；跨历史会话保留选择，新进程默认 default，角色不改变权限。 */
export class CliModelBindings {
  private readonly bindings = new Map<ModelRole, CliModelBinding>();
  private readonly unavailable = new Map<ModelRole, string>();
  selectedRole: PrimaryModelRole = 'default';

  /** 装载已配置路由；未配摘要回退 default，已配摘要缺密钥保留目标在调用时失败，坏绑定降级不阻断启动。 */
  constructor(
    private readonly settings: UserSettings,
    defaultProfile: ModelProfile,
    private readonly diagnostic: (message: string) => void = () => {},
    allowMissingDefaultCredentials = false,
    private readonly roleOverrides: Partial<Record<ModelRole, Partial<ModelProfile>>> = {},
    private readonly bindingOptions: {
      readonly homeDir?: string;
      readonly sessionId?: string;
      readonly logger?: EventLogger;
    } = {},
  ) {
    this.bindings.set(
      'default',
      createModelBinding({ ...defaultProfile, ...roleOverrides.default }, settings, {
        allowMissingCredentials: allowMissingDefaultCredentials,
        baseURLOverride: roleOverrides.default?.baseURL,
        ...bindingOptions,
      }),
    );
    for (const role of ROUTABLE_MODEL_ROLES) {
      const id = settings.modelRouting?.[role];
      if (!id) continue;
      try {
        const profile = { ...this.findProfile(id), ...roleOverrides[role] };
        const binding = createModelBinding(profile, settings, {
          baseURLOverride: roleOverrides[role]?.baseURL,
          allowMissingCredentials: role === 'summary',
          ...bindingOptions,
        });
        this.bindings.set(role, binding);
        if (binding.provider.credentialsReady === false)
          this.diagnostic('summary 路由没有可用密钥，摘要调用前将明确失败。');
      } catch (error) {
        // summary 指向失效 Profile/非法协议时与其它角色一致降级，运行时回退 default，不阻断 CLI 启动。
        const message = `${role} 路由不可用：${error instanceof Error ? error.message : '配置无效'}`;
        this.unavailable.set(role, message);
        this.diagnostic(message);
      }
    }
  }

  get defaultBinding(): CliModelBinding {
    return this.bindings.get('default')!;
  }

  /** 查询指定模型角色是否已成功绑定。 */
  hasRole(role: ModelRole): boolean {
    return this.bindings.has(role);
  }

  /** 匹配父轮使用的角色绑定；旧快照仅在模型 ID 对应唯一可用角色时可以沿用。 */
  resolveForkRole(modelId: string, capturedRole?: PrimaryModelRole): PrimaryModelRole {
    const candidates = (capturedRole ? [capturedRole] : PRIMARY_MODEL_ROLES).filter((role) => {
      const binding = this.bindings.get(role);
      return binding?.profile.id === modelId && binding.provider.credentialsReady !== false;
    });
    if (candidates.length === 1) return candidates[0]!;
    throw new ModelError('Fork 父模型的场景绑定已变更或无法唯一匹配，请重新派发。', {
      code: 'MODEL_INVALID_REQUEST',
      stage: 'request',
      retryable: false,
    });
  }

  /** 为新建或恢复的 Session 应用有效绑定；子代理可独立选择而不更新宿主的活动角色。 */
  attach(
    session: AgentSession,
    role: PrimaryModelRole = this.selectedRole,
    rememberSelection = true,
    guard?: (profile: ModelProfile, provider: ModelProvider) => ModelProvider,
  ): void {
    for (const [role, binding] of this.bindings)
      if (role !== 'default')
        session.switchModel(
          binding.profile,
          role,
          guard?.(binding.profile, binding.provider) ?? binding.provider,
        );
    if (rememberSelection) this.selectRole(session, role);
    else session.selectModelRole(role);
  }

  /** 严格选择已绑定角色；失败保持有效角色，未配或缺密钥不回退 default。 */
  selectRole(session: AgentSession, role: PrimaryModelRole): void {
    if (!this.bindings.has(role))
      throw new Error(
        this.unavailable.get(role) ?? `角色 ${role} 尚未配置，请使用 /model ${role} <id>。`,
      );
    session.selectModelRole(role);
    this.selectedRole = role;
  }

  /** 普通 /model 只更新本次默认绑定并选择 default，不修改下次启动模型。 */
  switchDefault(session: AgentSession, id: string): void {
    const binding = createModelBinding(this.findProfile(id), this.settings, {
      ...this.bindingOptions,
      sessionId: this.bindingOptions.sessionId ?? session.conversationId,
    });
    session.switchModel(binding.profile, 'default', binding.provider);
    session.selectModelRole('default');
    this.bindings.set('default', binding);
    this.roleOverrides.default = undefined;
    this.selectedRole = 'default';
  }

  /** 在配置持久化成功后更新角色绑定，保持当前角色选择。 */
  bindRole(session: AgentSession, role: Exclude<ModelRole, 'default'>, id: string): void {
    const binding = createModelBinding(this.findProfile(id), this.settings, {
      ...this.bindingOptions,
      sessionId: this.bindingOptions.sessionId ?? session.conversationId,
    });
    session.switchModel(binding.profile, role, binding.provider);
    this.bindings.set(role, binding);
    this.roleOverrides[role] = undefined;
    this.unavailable.delete(role);
  }

  /** 密钥写入成功后重建全部同组有效角色，保留临时端点和当前选择，不只刷新 default。 */
  refreshCredentials(session: AgentSession, profileId: string): void {
    const group = credentialGroup(this.findProfile(profileId));
    const refreshed = new Map<ModelRole, CliModelBinding>();
    for (const [role, binding] of this.bindings) {
      const source = this.findProfile(binding.profile.id);
      if (credentialGroup(source) !== group) continue;
      if (this.roleOverrides[role])
        this.roleOverrides[role] = { ...this.roleOverrides[role], apiKey: undefined };
      refreshed.set(
        role,
        createModelBinding(
          { ...binding.profile, apiKey: resolveApiKeyDetailed(source, this.settings)?.key },
          this.settings,
          {
            baseURLOverride: binding.profile.baseURL,
            ...this.bindingOptions,
            sessionId: this.bindingOptions.sessionId ?? session.conversationId,
          },
        ),
      );
    }
    for (const [role, binding] of refreshed) {
      session.switchModel(binding.profile, role, binding.provider);
      this.bindings.set(role, binding);
    }
    // 配置中已指定但之前缺密钥的角色也可能因同组新密钥变得可用。
    for (const role of ROUTABLE_MODEL_ROLES) {
      const id = this.settings.modelRouting?.[role];
      const source = this.settings.profiles.find((profile) => profile.id === id);
      if (id && source && !this.bindings.has(role) && credentialGroup(source) === group)
        this.bindRole(session, role, id);
    }
  }

  /** 按明确 ID 查找有效配置，不对拼写错误或失效引用提供其它模型。 */
  private findProfile(id: string): ModelProfile {
    const profile = this.settings.profiles.find((candidate) => candidate.id === id);
    if (!profile) throw new Error(`未找到模型 Profile '${id}'`);
    return profile;
  }

  /** 为托管会话构造模型绑定并透传 `homeDir`/`sessionId`/`logger`，避免遗漏凭据池与审计日志上下文。 */
  static forSession(
    settings: UserSettings,
    defaultProfile: ModelProfile,
    bindingOptions: {
      readonly homeDir?: string;
      readonly sessionId?: string;
      readonly logger?: EventLogger;
    },
  ): CliModelBindings {
    return new CliModelBindings(settings, defaultProfile, undefined, false, {}, bindingOptions);
  }
}

/** 收集可解析的模型凭证（含多账号额度池密钥）；忽略无密钥占位与过短值，避免把常见词整体替换。 */
export function collectConfiguredSecrets(
  settings: Pick<UserSettings, 'profiles'>,
  homeDir?: string,
): string[] {
  const fromProfiles = settings.profiles.flatMap((profile) => {
    const resolved = resolveApiKeyDetailed(profile, settings);
    return resolved && resolved.source !== 'none' && resolved.key.length >= 4 ? [resolved.key] : [];
  });
  return [...new Set([...fromProfiles, ...collectPoolSecrets(homeDir)])];
}
