import { randomUUID } from 'node:crypto';
import { type ModelProfile, resolveContextWindow } from '@kiturone/kapibala';
import {
  API_KEY_ENV_NONE,
  BUILTIN_PROFILES,
  type UserSettings,
  describeCredentialGroup,
  ensureProfile,
  listProviderMetas,
  loadGlobalSettingsForWrite,
  loadSettings,
  mutateGlobalSettings,
  providerCategory,
  redactText,
  resolveApiKeyDetailed,
  resolveBaseURL,
  updateProfileApiKey,
} from '@kiturone/kapibala-host/host';
import { probeModelCatalog } from '@kiturone/kapibala-host/internal';
import { type Output, type ProfileDraft, ProfileDraftSchema } from '../shared/contracts.js';
import type { Workspaces } from './workspaces.js';

/** 全局配置服务只通过短事务提交字段；保存即写盘，不保留预览态或秘密副本。 */
export class SettingsService {
  constructor(private readonly workspaces: Workspaces) {}
  /** 全局可管理模型的 id 集合：内置 + 用户级 profile；不在其中的条目来自项目级配置。 */
  private globalProfileIds(): Set<string> {
    return new Set(
      this.merge(loadGlobalSettingsForWrite({ homeDir: this.workspaces.home })).profiles.map(
        (item) => item.id,
      ),
    );
  }
  /** 白名单目录与凭证来源；项目未信任时只读全局，不回显已有密钥。 */
  read(workspaceId?: string): Output<'settings.read'> {
    const globalIds = this.globalProfileIds();
    const workspace = workspaceId ? this.workspaces.get(workspaceId) : undefined;
    const loaded = loadSettings({
      homeDir: this.workspaces.home,
      cwd: workspace?.root,
      includeProject: workspace?.trusted ?? false,
    });
    return {
      noAuthEnv: API_KEY_ENV_NONE,
      profiles: loaded.settings.profiles.map((item) =>
        this.publicProfile(item, loaded.settings, globalIds),
      ),
      defaultModel: loaded.settings.defaultModel,
      // 过滤空值与未绑定角色键，确保内存态对象严格满足 contracts.ts 中 z.record(z.string(), z.string()) 契约。
      routing: Object.fromEntries(
        Object.entries(loaded.settings.modelRouting ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
        ),
      ),
      // loadSettings 已把全局 FullAccess 降级为 Approval；这里只做投影，不再二次裁决。
      permissionMode: loaded.settings.permissionMode ?? 'Approval',
      providers: listProviderMetas(loaded.settings.profiles).map((item) => ({
        key: item.key,
        name: item.name,
        description: item.desc,
        custom: Boolean(item.custom),
      })),
      projectOverride: Boolean(
        workspace?.trusted &&
          loaded.sourcePath !== undefined &&
          loaded.sourcePath.includes(workspace.root),
      ),
    };
  }
  /**
   * 一次落盘：校验通过后直接写本地 settings.json，并回读刚落盘的 Profile。
   *
   * 端点、协议或凭证环境变量变更，以及内置 Profile 的结构改动都必须另存新 id——
   * 避免把已可用的配置原地改成不可用。密钥留空时沿用同组已存凭证，
   * 既没有新密钥也没有可复用凭证才拒绝保存。
   *
   * 自定义 openai-compatible Profile 留空上下文窗口时，保存前做一次只读窗口探测
   * （GET {baseURL}/models）：探测成功则回填端点声明的窗口，失败静默跳过，
   * 由运行时按统一默认值估算 —— 探测永不阻塞或拒绝保存。
   */
  async saveProfile(
    draft: ProfileDraft,
    apiKey?: string,
    editId?: string,
  ): Promise<Output<'settings.saveProfile'>> {
    draft = ProfileDraftSchema.parse(draft);
    const settings = this.global();
    const original = settings.profiles.find((item) => item.id === draft.id);
    if (editId && editId !== draft.id && original) throw new Error('SETTINGS_CONFLICT');
    if (
      original &&
      original.id === draft.id &&
      (original.provider !== draft.provider ||
        original.baseURL !== draft.baseURL ||
        original.apiKeyEnv !== draft.apiKeyEnv)
    )
      throw new Error('SAVE_AS_NEW_PROFILE');
    const builtin = BUILTIN_PROFILES.find((item) => item.id === draft.id);
    if (
      builtin &&
      ['provider', 'baseURL', 'modelName', 'apiKeyEnv', 'contextWindow'].some((field) =>
        field === 'contextWindow'
          ? resolveContextWindow(builtin.contextWindow).tokens !==
            (draft.contextWindow ?? resolveContextWindow(builtin.contextWindow).tokens)
          : Reflect.get(builtin, field) !== Reflect.get(draft, field),
      )
    )
      throw new Error('SAVE_AS_NEW_PROFILE');
    if (apiKey === undefined) {
      const resolved = resolveApiKeyDetailed({ ...original, ...draft }, settings);
      if ((!resolved || resolved.source === 'none') && draft.apiKeyEnv !== API_KEY_ENV_NONE)
        throw new Error('CONFIG_REQUIRED');
    }
    // 窗口探测放在本地校验全部通过之后：非法草稿不该触发网络请求。
    // 已存配置声明过窗口（或草稿显式填写）时跳过 —— 用户显式值与既有声明优先，绝不覆盖。
    if (
      draft.contextWindow === undefined &&
      draft.provider === 'openai-compatible' &&
      !BUILTIN_PROFILES.some((item) => item.id === draft.id) &&
      !(original && original.contextWindow !== undefined)
    ) {
      const resolved = resolveApiKeyDetailed({ ...original, ...draft }, settings);
      const credential =
        apiKey ?? (resolved && resolved.source !== 'none' ? resolved.key : undefined);
      const probe = await probeModelCatalog({
        baseURL: resolveBaseURL({ ...original, ...draft }),
        provider: draft.provider,
        modelName: draft.modelName,
        credential,
        timeoutMs: 5_000,
      });
      if (probe.contextWindow !== undefined)
        draft = { ...draft, contextWindow: probe.contextWindow };
    }
    mutateGlobalSettings(
      (raw) => {
        const current = raw.profiles.findIndex((item) => item.id === draft.id);
        if (current < 0) ensureProfile(raw, { ...draft });
        else raw.profiles[current] = { ...raw.profiles[current], ...draft };
        if (apiKey !== undefined) updateProfileApiKey(raw, draft.id, apiKey);
      },
      { homeDir: this.workspaces.home },
    );
    const saved = this.global();
    const profile = saved.profiles.find((item) => item.id === draft.id);
    if (!profile) throw new Error('PROFILE_UNAVAILABLE');
    return {
      profile: this.publicProfile(profile, saved, new Set(saved.profiles.map((item) => item.id))),
    };
  }
  /**
   * 批量原子保存多个自定义模型草稿并同步停用取消勾选的同端点已有模型：
   * 单次 `mutateGlobalSettings` 落盘，按 `(provider, 归一化 baseURL, modelName)` 去重，
   * 取消勾选仅写 `disabled: true` 并迁移默认/路由引用而不物理删除，密钥按凭证组只存一份。
   */
  async saveProfiles(
    drafts: readonly ProfileDraft[],
    disableIds: readonly string[] = [],
    apiKey?: string,
  ): Promise<Output<'settings.saveProfiles'>> {
    const parsedDrafts = drafts.map((item) => ProfileDraftSchema.parse(item));
    const uniqueDisableIds = [...new Set(disableIds.filter((item) => item.length > 0))];
    if (parsedDrafts.length === 0 && uniqueDisableIds.length === 0) {
      throw new Error('SETTINGS_EMPTY_BATCH');
    }
    const normalizeUrl = (url: string) => url.trim().replace(/\/+$/, '');
    const endpointKey = (provider: string, baseURL: string, modelName: string) =>
      `${provider}\0${normalizeUrl(baseURL)}\0${modelName.trim()}`;

    // 同一批次内按 (provider, baseURL, modelName) 去重，保留首次出现的草稿。
    const dedupedDrafts: ProfileDraft[] = [];
    const seenKeys = new Set<string>();
    for (const draft of parsedDrafts) {
      const key = endpointKey(draft.provider, draft.baseURL, draft.modelName);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      dedupedDrafts.push(draft);
    }

    const settings = this.global();
    const builtinIds = new Set(BUILTIN_PROFILES.map((item) => item.id));
    if (apiKey === undefined) {
      for (const draft of dedupedDrafts) {
        const original =
          settings.profiles.find((item) => item.id === draft.id) ??
          settings.profiles.find(
            (item) =>
              !builtinIds.has(item.id) &&
              endpointKey(item.provider, item.baseURL, item.modelName) ===
                endpointKey(draft.provider, draft.baseURL, draft.modelName),
          );
        const resolved = resolveApiKeyDetailed({ ...original, ...draft }, settings);
        if ((!resolved || resolved.source === 'none') && draft.apiKeyEnv !== API_KEY_ENV_NONE) {
          throw new Error('CONFIG_REQUIRED');
        }
      }
    }

    const savedIds: string[] = [];
    const affectedIds = new Set<string>();
    let addedCount = 0;
    let enabledCount = 0;
    let disabledCount = 0;

    mutateGlobalSettings(
      (raw) => {
        for (const draft of dedupedDrafts) {
          const targetKey = endpointKey(draft.provider, draft.baseURL, draft.modelName);
          let matchIndex = raw.profiles.findIndex((item) => item.id === draft.id);
          if (matchIndex < 0) {
            matchIndex = raw.profiles.findIndex(
              (item) =>
                !builtinIds.has(item.id) &&
                endpointKey(item.provider, item.baseURL, item.modelName) === targetKey,
            );
          }
          if (matchIndex >= 0) {
            const existing = raw.profiles[matchIndex]!;
            const wasDisabled = Boolean(existing.disabled);
            if (builtinIds.has(existing.id)) {
              raw.profiles[matchIndex] = { ...existing, disabled: false };
            } else {
              raw.profiles[matchIndex] = {
                ...existing,
                ...draft,
                id: existing.id,
                disabled: false,
              };
            }
            if (wasDisabled) enabledCount += 1;
            savedIds.push(existing.id);
            affectedIds.add(existing.id);
          } else {
            const usedIds = new Set([...builtinIds, ...raw.profiles.map((item) => item.id)]);
            const nextId = usedIds.has(draft.id) ? `custom-${randomUUID().slice(0, 8)}` : draft.id;
            ensureProfile(raw, { ...draft, id: nextId, disabled: false });
            addedCount += 1;
            savedIds.push(nextId);
            affectedIds.add(nextId);
          }
        }
        if (apiKey !== undefined && savedIds.length > 0) {
          updateProfileApiKey(raw, savedIds[0]!, apiKey);
        }
        const keepEnabled = new Set(savedIds);
        for (const disableId of uniqueDisableIds) {
          if (keepEnabled.has(disableId)) continue;
          const profile = this.merge(raw).profiles.find((item) => item.id === disableId);
          if (!profile || profile.disabled) continue;
          const index = raw.profiles.findIndex((item) => item.id === disableId);
          if (index >= 0) raw.profiles[index] = { ...raw.profiles[index]!, disabled: true };
          else raw.profiles.push({ ...profile, disabled: true });
          this.reassignReferences(raw, disableId);
          disabledCount += 1;
          affectedIds.add(disableId);
        }
      },
      { homeDir: this.workspaces.home },
    );

    const saved = this.global();
    const globalIds = new Set(saved.profiles.map((item) => item.id));
    const profiles = saved.profiles
      .filter((item) => affectedIds.has(item.id))
      .map((item) => this.publicProfile(item, saved, globalIds));
    return { profiles, addedCount, enabledCount, disabledCount };
  }
  /**
   * 按 Base URL 只读探测模型目录，供自定义端点直接选模型。
   *
   * 只发一次 GET {baseURL}/models：8 秒超时、1MB 响应上限、500 条结果上限，失败以固定错误码
   * 交给页面翻译；本次输入的密钥只用于这一次请求，不落盘、不进预览令牌。留空时用 profileId
   * 指向的已存凭证（同组复用），避免用户重复输入。
   * 鉴权头按协议分支：anthropic 端点必须同时携带 x-api-key 与 anthropic-version
   * （官方 API 不认纯 Bearer），与 Core Provider、probeModelCatalog 同源；
   * 缺省协议时依次回退 profileId 已存 Profile 与 openai-compatible。
   */
  async listModels(
    baseURL: string,
    apiKey?: string,
    profileId?: string,
    provider?: 'openai-compatible' | 'anthropic' | 'openai-responses',
  ): Promise<string[]> {
    const endpoint = new URL(baseURL);
    if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('MODEL_LIST_INVALID');
    endpoint.search = '';
    endpoint.hash = '';
    const url = `${endpoint.href.replace(/\/$/, '')}/models`;
    const settings = this.global();
    const profile = profileId ? settings.profiles.find((item) => item.id === profileId) : undefined;
    const protocol = provider ?? profile?.provider ?? 'openai-compatible';
    const stored = resolveApiKeyDetailed(
      profile ?? {
        id: '__probe__',
        name: '__probe__',
        provider: protocol,
        modelName: '__probe__',
        baseURL,
        apiKeyEnv: 'CUSTOM_API_KEY',
      },
      settings,
    );
    const credential = apiKey ?? (stored && stored.source !== 'none' ? stored.key : undefined);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (credential) {
      if (protocol === 'anthropic') {
        headers['x-api-key'] = credential;
        headers.Authorization = `Bearer ${credential}`;
        headers['anthropic-version'] = '2023-06-01';
        if (profile?.anthropicWorkspaceId)
          headers['anthropic-workspace-id'] = profile.anthropicWorkspaceId;
      } else {
        headers.Authorization = `Bearer ${credential}`;
      }
    }
    // 用显式 AbortController 而不是 AbortSignal.timeout：超时必须同时覆盖建连与响应体读取，
    // 否则网关先回响应头再拖住正文时，探测会一直挂在 response.text() 上。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    let body: string;
    try {
      let response: Response;
      try {
        response = await fetch(url, { headers, signal: controller.signal });
      } catch {
        throw new Error(
          controller.signal.aborted ? 'MODEL_LIST_TIMEOUT' : 'MODEL_LIST_UNAVAILABLE',
        );
      }
      if (!response.ok) throw new Error('MODEL_LIST_UNAVAILABLE');
      try {
        body = await response.text();
      } catch {
        throw new Error(
          controller.signal.aborted ? 'MODEL_LIST_TIMEOUT' : 'MODEL_LIST_UNAVAILABLE',
        );
      }
    } finally {
      clearTimeout(timer);
    }
    if (body.length > 1_000_000) throw new Error('MODEL_LIST_INVALID');
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error('MODEL_LIST_INVALID');
    }
    const record = (value: unknown): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null;
    // 兼容三类常见形状：OpenAI `{data:[{id}]}`、Ollama `{models:[{name|model}]}`、裸数组。
    const entries = Array.isArray(parsed)
      ? parsed
      : record(parsed) && Array.isArray(parsed.data)
        ? parsed.data
        : record(parsed) && Array.isArray(parsed.models)
          ? parsed.models
          : undefined;
    if (!entries) throw new Error('MODEL_LIST_INVALID');
    const models = [
      ...new Set(
        entries
          .map((entry) => {
            if (typeof entry === 'string') return entry;
            if (!record(entry)) return '';
            const id = entry.id ?? entry.name ?? entry.model;
            return typeof id === 'string' ? id : '';
          })
          .map((value) => value.trim())
          .filter((value) => value.length > 0 && value.length <= 256),
      ),
    ]
      .sort()
      .slice(0, 500);
    if (entries.length > 0 && models.length === 0) throw new Error('MODEL_LIST_INVALID');
    return models;
  }
  /** 默认模型仅影响未来装配，不替换已打开会话的临时选择；内置模型由代码清单提供，只写引用不物化条目。 */
  setDefault(id: string): void {
    mutateGlobalSettings(
      (raw) => {
        if (!this.merge(raw).profiles.some((item) => item.id === id))
          throw new Error('PROFILE_UNAVAILABLE');
        raw.defaultModel = id;
      },
      { homeDir: this.workspaces.home },
    );
  }
  /**
   * 全局默认审批档位：只影响之后新建的会话；已打开会话沿用自身记住的档位。
   * FullAccess 不在入参白名单内，配置层面不能把「完全访问」设为默认。
   */
  setPermissionMode(mode: 'Approval' | 'Plan' | 'Auto'): void {
    mutateGlobalSettings(
      (raw) => {
        raw.permissionMode = mode;
      },
      { homeDir: this.workspaces.home },
    );
  }
  /** 单角色字段提交；内置模型由代码清单提供只写引用，清除路由不删除 Profile 或复制其它模型目录。 */
  setRouting(role: 'planning' | 'execution' | 'fast' | 'summary', id?: string): void {
    mutateGlobalSettings(
      (raw) => {
        if (id && !this.merge(raw).profiles.some((item) => item.id === id))
          throw new Error('PROFILE_UNAVAILABLE');
        raw.modelRouting = { ...raw.modelRouting };
        if (id) raw.modelRouting[role] = id;
        else delete raw.modelRouting[role];
      },
      { homeDir: this.workspaces.home },
    );
  }
  /**
   * 启用/停用模型：只写 disabled 开关，协议、端点与已存密钥原样保留。
   *
   * 停用当前默认模型或路由引用时，把引用迁到第一个仍启用的模型；
   * 否则新会话会默认装配一个已从选择入口消失的模型。全部停用时保留原引用。
   */
  setEnabled(profileId: string, enabled: boolean): void {
    mutateGlobalSettings(
      (raw) => {
        const profile = this.merge(raw).profiles.find((item) => item.id === profileId);
        if (!profile) throw new Error('PROFILE_UNAVAILABLE');
        const index = raw.profiles.findIndex((item) => item.id === profileId);
        if (index >= 0) raw.profiles[index] = { ...raw.profiles[index], disabled: !enabled };
        else raw.profiles.push({ ...profile, disabled: !enabled });
        if (!enabled) this.reassignReferences(raw, profileId);
      },
      { homeDir: this.workspaces.home },
    );
  }
  /**
   * 删除模型：自定义模型移除条目，内置模型只写停用态。
   *
   * 内置模型由代码清单提供，物理删除无法持久；而清空用户覆盖会连带丢掉已存密钥，
   * 所以统一按「停用并保留密钥」处理，重新启用即可恢复。
   */
  deleteProfile(profileId: string): void {
    mutateGlobalSettings(
      (raw) => {
        const profile = this.merge(raw).profiles.find((item) => item.id === profileId);
        if (!profile) throw new Error('PROFILE_UNAVAILABLE');
        if (BUILTIN_PROFILES.some((item) => item.id === profileId)) {
          const index = raw.profiles.findIndex((item) => item.id === profileId);
          if (index >= 0) raw.profiles[index] = { ...raw.profiles[index], disabled: true };
          // 无用户覆盖时补一条停用墓碑，避免内置默认值再次把条目带回可选列表。
          else raw.profiles.push({ ...profile, apiKey: undefined, disabled: true });
        } else {
          const next = raw.profiles.filter((item) => item.id !== profileId);
          if (next.length === raw.profiles.length) throw new Error('PROFILE_UNAVAILABLE');
          raw.profiles = next;
        }
        this.reassignReferences(raw, profileId);
      },
      { homeDir: this.workspaces.home },
    );
  }
  /**
   * 探测一次连接：复用 {@link listModels} 的已存凭证、超时与响应上限。
   *
   * 失败不抛 RPC 错误，而是翻译成可展示的中文短句交给页面，
   * 让「测试连接」按钮始终能给出结论。
   */
  async testProfile(profileId: string): Promise<Output<'settings.testProfile'>> {
    const profile = this.global().profiles.find((item) => item.id === profileId);
    if (!profile) throw new Error('PROFILE_UNAVAILABLE');
    try {
      const models = await this.listModels(profile.baseURL, undefined, profileId, profile.provider);
      return {
        ok: true,
        message:
          models.length > 0
            ? `连接成功，可用模型 ${models.length} 个。`
            : '连接成功，但端点未返回模型列表。',
      };
    } catch (error) {
      return { ok: false, message: this.probeMessage(error) };
    }
  }
  /** 把探测错误码翻成页面可直接展示的中文；未知错误保留原文便于排障。 */
  private probeMessage(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    if (code === 'MODEL_LIST_TIMEOUT') return '连接超时：请检查 Base URL 与网络后重试。';
    if (code === 'MODEL_LIST_UNAVAILABLE') return '连接失败：请检查 Base URL 与 API Key。';
    if (code === 'MODEL_LIST_INVALID') return '端点返回的不是模型目录，请检查 Base URL。';
    return code || '连接失败，请检查配置后重试。';
  }
  /**
   * 把指向被停用/删除模型的默认与路由引用迁到第一个启用模型。
   *
   * 没有任何启用模型时保留原引用：此时无替代项可指，静默清空只会让配置更难恢复。
   */
  private reassignReferences(raw: UserSettings, removedId: string): void {
    const merged = this.merge(raw).profiles;
    const fallback = merged.find((item) => item.id !== removedId && !item.disabled)?.id;
    if (!fallback) return;
    if (raw.defaultModel === removedId) raw.defaultModel = fallback;
    if (raw.modelRouting) {
      const routing = { ...raw.modelRouting };
      for (const [role, id] of Object.entries(routing))
        if (id === removedId) routing[role as keyof typeof routing] = fallback;
      raw.modelRouting = routing;
    }
  }
  /** 公共文字出口保留当前所有已知凭证；不把集合或配置对象交给 Main/Renderer。 */
  redact(value: string, workspaceId?: string): string {
    if (workspaceId) return this.captureRedactor(workspaceId)(value);
    const settings = this.global();
    const secrets = settings.profiles.flatMap((profile) => {
      const resolved = resolveApiKeyDetailed(profile, settings);
      return resolved?.source !== 'none' && resolved?.key ? [resolved.key] : [];
    });
    return redactText(value, secrets);
  }
  /** 运行受理时捕获脱敏集合，直到该 run 收口前保留旧凭证，覆盖在途审批说明。 */
  captureRedactor(workspaceId: string): (text: string) => string {
    const workspace = this.workspaces.get(workspaceId, true);
    const settings = loadSettings({ homeDir: this.workspaces.home, cwd: workspace.root }).settings;
    const secrets = settings.profiles.flatMap((profile) => {
      const resolved = resolveApiKeyDetailed(profile, settings);
      return resolved?.source !== 'none' && resolved?.key ? [resolved.key] : [];
    });
    const globalSettings = this.global();
    for (const profile of globalSettings.profiles) {
      const resolved = resolveApiKeyDetailed(profile, globalSettings);
      if (resolved?.source !== 'none' && resolved?.key) secrets.push(resolved.key);
    }
    return (text) => redactText(text, secrets);
  }
  private global(): UserSettings {
    return this.merge(loadGlobalSettingsForWrite({ homeDir: this.workspaces.home }));
  }
  private merge(raw: UserSettings): UserSettings {
    const profiles = new Map(BUILTIN_PROFILES.map((item) => [item.id, { ...item }]));
    for (const item of raw.profiles) profiles.set(item.id, { ...profiles.get(item.id), ...item });
    return { ...raw, profiles: [...profiles.values()] };
  }
  private publicProfile(
    profile: ModelProfile,
    settings: UserSettings,
    globalIds: ReadonlySet<string>,
  ): Output<'settings.read'>['profiles'][number] {
    const resolved = resolveApiKeyDetailed(profile, settings);
    const secrets = settings.profiles.flatMap((item) => {
      const key = resolveApiKeyDetailed(item, settings);
      return key?.source !== 'none' && key?.key ? [key.key] : [];
    });
    const clean = (value: string) => redactText(value, secrets);
    const endpoint = new URL(profile.baseURL);
    endpoint.username = '';
    endpoint.password = '';
    endpoint.search = '';
    endpoint.hash = '';
    const publicEndpoint = endpoint.href.replace(/\/$/, profile.baseURL.endsWith('/') ? '/' : '');
    return {
      id: profile.id,
      name: clean(profile.name),
      provider: profile.provider,
      modelName: clean(profile.modelName),
      baseURL: clean(publicEndpoint),
      apiKeyEnv: profile.apiKeyEnv,
      vendorName: profile.vendorName ? clean(profile.vendorName) : undefined,
      // 保留落盘声明语义：未声明窗口（undefined）原样透出，不把运行时估算值物化回草稿，
      // 否则一次编辑保存就会把估算值冻结成显式声明，保存前探测也从此失效；
      // 已声明的简写形式（如 '32K'）归一为数字 tokens，供表单回显与保存。
      contextWindow:
        profile.contextWindow === undefined
          ? undefined
          : resolveContextWindow(profile.contextWindow).tokens,
      maxOutputTokens: profile.maxOutputTokens,
      supportsThinking: profile.supportsThinking,
      supportsVision: profile.supportsVision,
      pricing: profile.pricing ? { ...profile.pricing } : undefined,
      effectiveBaseURL: (() => {
        const actual = new URL(resolveBaseURL(profile));
        actual.username = '';
        actual.password = '';
        actual.search = '';
        actual.hash = '';
        return clean(actual.href);
      })(),
      builtin: BUILTIN_PROFILES.some((item) => item.id === profile.id),
      /** 停用态只影响选择入口，读投影统一给出布尔值。 */
      disabled: Boolean(profile.disabled),
      /** 归属范围：global 可在本页管理；project 来自项目级配置，本页只读展示。 */
      scope: globalIds.has(profile.id) ? 'global' : 'project',
      // 厂商分组复用 CLI /model 菜单的同一套推断，页面分组与菜单分组永不漂移。
      providerKey: providerCategory(profile),
      credential: {
        configured: Boolean(resolved && resolved.source !== 'none'),
        source: resolved?.source ?? 'none',
        group: describeCredentialGroup(profile),
        env: profile.apiKeyEnv,
        fromProfileId: resolved?.fromProfileId,
      },
    };
  }
}
