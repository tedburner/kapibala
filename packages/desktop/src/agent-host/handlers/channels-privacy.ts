import {
  type CanonicalMessage,
  type EventLogger,
  type ModelProfile,
  SessionManager,
} from '@kiturone/kapibala';
import { loadSettings } from '@kiturone/kapibala-host/host';
import {
  createModelBinding,
  mutateGlobalSettings,
  providerCategory,
  resolveEffectiveApiKey,
  v0115HostApi,
} from '@kiturone/kapibala-host/internal';
import { type Method, PARAMS, type Params } from '../../shared/contracts.js';
import {
  getV0115ChannelManager,
  startV0115ChannelBridges,
  stopV0115ChannelBridges,
} from './channel-bridge.js';

export { startV0115ChannelBridges, stopV0115ChannelBridges };

/** 供 `collab.sideAsk` 读取活跃内存会话快照的最小只读接口，避免与 `SessionLock` 冲突。 */
export interface V0115LiveSessionView {
  readonly workspaceId: string;
  readonly getHistory: () => CanonicalMessage[];
  readonly getActiveModel?: () => string | undefined;
  readonly getSystemPrompt?: () => string | undefined;
}

/** `handleV0115DesktopRpc` 上下文：向桌面 Agent Host 暴露工作区解析、日志与通道管理器。 */
export interface V0115DesktopRpcContext {
  readonly homeDir?: string;
  readonly logger: EventLogger;
  readonly resolveRoot: (workspaceId: string, worktreeId?: string) => string;
  readonly getWorkspaceRoot: (workspaceId: string) => string;
  /** 可选的工作区信任状态查询；未提供时默认按非信任处理（不加载项目级 settings.json）。 */
  readonly isWorkspaceTrusted?: (workspaceId: string) => boolean;
  /** 可选的活跃会话只读视图；用于 `/btw` 直接复用内存历史、当前模型与系统提示词。 */
  readonly getLiveSession?: (sessionId: string) => V0115LiveSessionView | undefined;
}

function maskApiKey(apiKey: string): string {
  if (apiKey.length <= 8) return '****';
  return `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}`;
}

/**
 * 统一分发 v0.1.15 新增 RPC（协作流、隐私脱敏、额度池、目录、视觉桥、IM 通道与 GitHub 工作台）。
 * 未命中时返回 `{ handled: false }` 交由后续分发器处理。
 */
export async function handleV0115DesktopRpc(
  method: Method,
  params: unknown,
  ctx: V0115DesktopRpcContext,
): Promise<{ readonly handled: boolean; readonly result?: unknown }> {
  switch (method) {
    case 'collab.sideAsk': {
      const p = PARAMS[method].parse(params) as Params<'collab.sideAsk'>;
      const root = ctx.getWorkspaceRoot(p.workspaceId);
      const trusted = ctx.isWorkspaceTrusted ? ctx.isWorkspaceTrusted(p.workspaceId) : false;
      const loaded = loadSettings({ cwd: root, homeDir: ctx.homeDir, includeProject: trusted });
      const liveCandidate = ctx.getLiveSession?.(p.sessionId);
      const live = liveCandidate?.workspaceId === p.workspaceId ? liveCandidate : undefined;
      const activeModelId = live?.getActiveModel?.();
      let profile: ModelProfile | undefined;
      if (activeModelId) {
        profile = loaded.settings.profiles.find(
          (item) => item.id === activeModelId && !item.disabled,
        );
        if (!profile) {
          throw new Error(
            `当前活跃模型 '${activeModelId}' 未在配置中找到或已禁用，为避免上下文发往错误厂商，已中止旁路问询。`,
          );
        }
      } else {
        profile =
          loaded.settings.profiles.find(
            (item) => item.id === loaded.settings.defaultModel && !item.disabled,
          ) ?? loaded.settings.profiles.find((item) => !item.disabled);
      }
      if (!profile) throw new Error('未找到可用模型配置');
      const binding = createModelBinding(profile, loaded.settings, {
        homeDir: ctx.homeDir,
        sessionId: p.sessionId,
        logger: ctx.logger,
      });
      let messages: CanonicalMessage[] = [];
      let systemPrompt: string | undefined;
      if (live) {
        messages = live.getHistory();
        systemPrompt = live.getSystemPrompt?.();
      } else {
        const manager = new SessionManager({ cwd: root, homeDirectory: ctx.homeDir });
        try {
          const opened = await manager.open(p.sessionId);
          try {
            messages = await opened.store.load();
          } finally {
            await opened.release();
          }
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code !== 'SESSION_NOT_FOUND' && code !== 'ENOENT') {
            throw new Error(
              `读取会话历史失败，已中止旁路问询以避免丢失上下文：${err instanceof Error ? err.message : String(err)}`,
            );
          }
          // 仅新建未落盘会话允许空上下文直接旁路问询
        }
      }
      const res = await v0115HostApi.runSideAsk({
        provider: binding.provider,
        profile: binding.profile,
        messages,
        question: p.question,
        ...(systemPrompt ? { systemPrompt } : {}),
        logger: ctx.logger,
        sessionId: p.sessionId,
      });
      return {
        handled: true,
        result: { answer: res.answer, modelId: res.modelId, durationMs: res.durationMs },
      };
    }

    case 'collab.scanExternalHistory': {
      const p = PARAMS[method].parse(params) as Params<'collab.scanExternalHistory'>;
      const sources =
        p.source === 'claude-code'
          ? (['claude-code'] as const)
          : p.source === 'codex'
            ? (['codex'] as const)
            : undefined;
      const scan = v0115HostApi.scanExternalCliHistories({ homeDir: ctx.homeDir, sources });
      return {
        handled: true,
        result: {
          candidates: scan.candidates.map((c) => ({
            source: c.source,
            externalId: c.externalId,
            projectRoot: c.projectRoot,
            title: c.title,
            messageCount: c.messageCount,
            updatedAt: c.updatedAt,
            fileSizeBytes: c.fileSizeBytes,
          })),
          diagnostics: scan.diagnostics,
        },
      };
    }

    case 'collab.importExternalHistory': {
      const p = PARAMS[method].parse(params) as Params<'collab.importExternalHistory'>;
      const root = ctx.getWorkspaceRoot(p.workspaceId);
      const scan = v0115HostApi.scanExternalCliHistories({
        homeDir: ctx.homeDir,
        sources: [p.source],
      });
      const candidate = scan.candidates.find((c) => c.externalId === p.externalId);
      if (!candidate) throw new Error(`未找到可导入外部会话 '${p.externalId}'`);
      const manager = new SessionManager({ cwd: root, homeDirectory: ctx.homeDir });
      const res = await v0115HostApi.importExternalCliHistory({
        candidate,
        manager,
        homeDir: ctx.homeDir,
        logger: ctx.logger,
      });
      return { handled: true, result: res };
    }

    case 'privacy.get': {
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      return {
        handled: true,
        result: {
          config: loaded.settings.privacy ?? {
            enabled: false,
            secrets: true,
            pii: true,
            customWords: [],
            wordsAnyCase: false,
            wordsWhole: false,
            unredactedProviders: ['ollama'],
            allowRawImagesToVision: false,
          },
        },
      };
    }

    case 'privacy.save': {
      const p = PARAMS[method].parse(params) as Params<'privacy.save'>;
      let savedConfig = p.config;
      mutateGlobalSettings(
        (raw) => {
          // 保留磁盘中已有 customRules，避免桌面基础表单保存时覆盖清空自定义正则规则。
          const preservedRules =
            p.config.customRules === undefined ? raw.privacy?.customRules : p.config.customRules;
          savedConfig = {
            ...p.config,
            ...(preservedRules !== undefined ? { customRules: [...preservedRules] } : {}),
          };
          raw.privacy = savedConfig;
        },
        { homeDir: ctx.homeDir },
      );
      await v0115HostApi.auditPrivacyConfigUpdated(ctx.logger, savedConfig);
      return { handled: true, result: { config: savedConfig } };
    }

    case 'privacy.preview': {
      const p = PARAMS[method].parse(params) as Params<'privacy.preview'>;
      const res = v0115HostApi.previewPrivacyRedaction(p.sampleText, p.config);
      return { handled: true, result: res };
    }

    case 'privacy.sessionSummary': {
      const p = PARAMS[method].parse(params) as Params<'privacy.sessionSummary'>;
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      const summary = v0115HostApi.getSessionPrivacySummary(p.sessionId);
      const privacyConfig = loaded.settings.privacy;
      const activeModelId = ctx.getLiveSession?.(p.sessionId)?.getActiveModel?.();
      const activeProfile =
        (activeModelId
          ? loaded.settings.profiles.find((item) => item.id === activeModelId)
          : undefined) ??
        loaded.settings.profiles.find((item) => item.id === loaded.settings.defaultModel);
      const exemptModel = Boolean(
        privacyConfig?.enabled &&
          activeProfile &&
          (privacyConfig.unredactedProviders?.includes(providerCategory(activeProfile)) ||
            privacyConfig.unredactedProviders?.includes(activeProfile.id)),
      );
      return {
        handled: true,
        result: {
          enabled: privacyConfig?.enabled === true,
          exemptModel,
          ...summary,
        },
      };
    }

    case 'pool.list': {
      const file = v0115HostApi.loadCredentialPools(ctx.homeDir);
      return {
        handled: true,
        result: {
          pools: Object.values(file.pools).map((pool) => ({
            providerGroup: pool.providerGroup,
            strategy: pool.strategy,
            accounts: pool.accounts.map((acc) => ({
              id: acc.id,
              label: acc.label,
              maskedKey: maskApiKey(acc.apiKey),
              priority: acc.priority,
              enabled: acc.enabled,
              status: acc.status,
              requestCount: acc.requestCount,
              cooldownUntil: acc.cooldownUntil,
              lastErrorCode: acc.lastErrorCode,
            })),
          })),
        },
      };
    }

    case 'pool.add': {
      const p = PARAMS[method].parse(params) as Params<'pool.add'>;
      const created = v0115HostApi.addPoolAccount(
        p.providerGroup,
        { label: p.label, apiKey: p.apiKey, strategy: p.strategy },
        ctx.homeDir,
      );
      return { handled: true, result: { id: created.id, label: created.label } };
    }

    case 'pool.remove': {
      const p = PARAMS[method].parse(params) as Params<'pool.remove'>;
      return {
        handled: true,
        result: {
          removed: v0115HostApi.removePoolAccount(p.providerGroup, p.accountId, ctx.homeDir),
        },
      };
    }

    case 'pool.reset': {
      const p = PARAMS[method].parse(params) as Params<'pool.reset'>;
      return {
        handled: true,
        result: {
          reset: v0115HostApi.resetPoolAccountStatus(p.providerGroup, p.accountId, ctx.homeDir),
        },
      };
    }

    case 'pool.balance': {
      const p = PARAMS[method].parse(params) as Params<'pool.balance'>;
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      const targetId = p.profileId ?? loaded.settings.defaultModel;
      const profile =
        loaded.settings.profiles.find((item) => item.id === targetId) ??
        loaded.settings.profiles[0];
      if (!profile) throw new Error('未找到可查询余额的模型配置');
      const key = resolveEffectiveApiKey(profile, loaded.settings, ctx.homeDir)?.key;
      const res = await v0115HostApi.queryProviderBalance(profile, key, {
        forceRefresh: p.forceRefresh,
      });
      return { handled: true, result: res };
    }

    case 'catalog.status': {
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      const snap = v0115HostApi.loadModelsDevCatalog(ctx.homeDir);
      const suggestions = v0115HostApi.computeCatalogSuggestions(loaded.settings.profiles, snap);
      return {
        handled: true,
        result: {
          source: snap.source,
          fetchedAt: snap.fetchedAt,
          providerCount: snap.providerCount,
          modelCount: snap.entries.length,
          suggestionsCount: suggestions.length,
        },
      };
    }

    case 'catalog.refresh': {
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      const snap = await v0115HostApi.refreshModelsDevCatalog({
        homeDir: ctx.homeDir,
        logger: ctx.logger,
      });
      const suggestions = v0115HostApi.computeCatalogSuggestions(loaded.settings.profiles, snap);
      return {
        handled: true,
        result: {
          source: snap.source,
          fetchedAt: snap.fetchedAt,
          providerCount: snap.providerCount,
          modelCount: snap.entries.length,
          suggestionsCount: suggestions.length,
        },
      };
    }

    case 'catalog.suggestions': {
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      const snap = v0115HostApi.loadModelsDevCatalog(ctx.homeDir);
      const suggestions = v0115HostApi.computeCatalogSuggestions(loaded.settings.profiles, snap);
      return {
        handled: true,
        result: {
          items: suggestions.map((s) => {
            const fields = Object.keys(s.suggestedPatch);
            const parts: string[] = [];
            if (s.suggestedPatch.contextWindow !== undefined)
              parts.push(`window=${s.suggestedPatch.contextWindow}`);
            if (s.suggestedPatch.maxOutputTokens !== undefined)
              parts.push(`maxOut=${s.suggestedPatch.maxOutputTokens}`);
            if (s.suggestedPatch.supportsVision !== undefined)
              parts.push(`vision=${String(s.suggestedPatch.supportsVision)}`);
            if (s.suggestedPatch.supportsThinking !== undefined)
              parts.push(`thinking=${String(s.suggestedPatch.supportsThinking)}`);
            if (s.suggestedPatch.pricing !== undefined)
              parts.push(
                `price=${s.suggestedPatch.pricing.inputPerMillion}/${s.suggestedPatch.pricing.outputPerMillion}`,
              );
            return {
              profileId: s.profileId,
              matchedModelId: s.matchedModelId,
              fields,
              summary: parts.join(', '),
            };
          }),
        },
      };
    }

    case 'catalog.applySuggestions': {
      const p = PARAMS[method].parse(params) as Params<'catalog.applySuggestions'>;
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      const snap = v0115HostApi.loadModelsDevCatalog(ctx.homeDir);
      const suggestions = v0115HostApi.computeCatalogSuggestions(loaded.settings.profiles, snap);
      const allowSet = p.profileIds ? new Set(p.profileIds) : null;
      const byProfile = new Map(
        suggestions
          .filter((s) => !allowSet || allowSet.has(s.profileId))
          .map((s) => [s.profileId, s.suggestedPatch]),
      );
      let appliedCount = 0;
      if (byProfile.size > 0) {
        mutateGlobalSettings(
          (raw) => {
            for (const profile of raw.profiles) {
              const patch = byProfile.get(profile.id);
              if (!patch) continue;
              let touched = false;
              if (profile.contextWindow === undefined && patch.contextWindow !== undefined) {
                profile.contextWindow = patch.contextWindow;
                touched = true;
              }
              if (profile.maxOutputTokens === undefined && patch.maxOutputTokens !== undefined) {
                profile.maxOutputTokens = patch.maxOutputTokens;
                touched = true;
              }
              if (profile.supportsVision === undefined && patch.supportsVision !== undefined) {
                profile.supportsVision = patch.supportsVision;
                touched = true;
              }
              if (profile.supportsThinking === undefined && patch.supportsThinking !== undefined) {
                profile.supportsThinking = patch.supportsThinking;
                touched = true;
              }
              if (profile.pricing === undefined && patch.pricing !== undefined) {
                profile.pricing = patch.pricing;
                touched = true;
              }
              if (touched) appliedCount += 1;
            }
          },
          { homeDir: ctx.homeDir },
        );
      }
      return { handled: true, result: { appliedCount } };
    }

    case 'vision.get': {
      const loaded = loadSettings({ homeDir: ctx.homeDir, includeProject: false });
      return {
        handled: true,
        result: {
          config: loaded.settings.visionBridge ?? {
            enabled: false,
            modelId: '',
            concurrency: 2,
            timeoutMs: 120_000,
          },
        },
      };
    }

    case 'vision.save': {
      const p = PARAMS[method].parse(params) as Params<'vision.save'>;
      const sanitized = v0115HostApi.sanitizeVisionBridgeConfig(p.config);
      mutateGlobalSettings(
        (raw) => {
          raw.visionBridge = sanitized;
        },
        { homeDir: ctx.homeDir },
      );
      return { handled: true, result: { config: sanitized } };
    }

    case 'channels.status': {
      const mgr = getV0115ChannelManager(ctx);
      return { handled: true, result: mgr.getStatus() };
    }

    case 'channels.save': {
      const p = PARAMS[method].parse(params) as Params<'channels.save'>;
      const mgr = getV0115ChannelManager(ctx);
      const next = await mgr.updateChannel(p.channel, {
        enabled: p.enabled,
        ...(p.appId !== undefined ? { appId: p.appId } : {}),
        ...(p.appSecret !== undefined ? { appSecret: p.appSecret } : {}),
        ...(p.botToken !== undefined ? { botToken: p.botToken } : {}),
        ...(p.appToken !== undefined ? { appToken: p.appToken } : {}),
        ...(p.botUserId !== undefined ? { botUserId: p.botUserId } : {}),
        ...(p.ownerUserId !== undefined ? { ownerUserId: p.ownerUserId } : {}),
        ...(p.enabledChatIds !== undefined ? { enabledChatIds: p.enabledChatIds } : {}),
        ...(p.workspaceRoot !== undefined ? { workspaceRoot: p.workspaceRoot } : {}),
      });
      return { handled: true, result: next };
    }

    case 'github.probe': {
      const p = PARAMS[method].parse(params) as Params<'github.probe'>;
      const gh = new v0115HostApi.GitHubWorkbenchService({ logger: ctx.logger });
      return {
        handled: true,
        result: await gh.probe(ctx.resolveRoot(p.workspaceId, p.worktreeId)),
      };
    }

    case 'github.issues': {
      const p = PARAMS[method].parse(params) as Params<'github.issues'>;
      const gh = new v0115HostApi.GitHubWorkbenchService({ logger: ctx.logger });
      const items = await gh.listIssues(ctx.resolveRoot(p.workspaceId, p.worktreeId), {
        state: p.state,
        limit: p.limit,
      });
      return { handled: true, result: { items } };
    }

    case 'github.prs': {
      const p = PARAMS[method].parse(params) as Params<'github.prs'>;
      const gh = new v0115HostApi.GitHubWorkbenchService({ logger: ctx.logger });
      const items = await gh.listPullRequests(ctx.resolveRoot(p.workspaceId, p.worktreeId), {
        state: p.state,
        limit: p.limit,
      });
      return { handled: true, result: { items } };
    }

    case 'github.prDiff': {
      const p = PARAMS[method].parse(params) as Params<'github.prDiff'>;
      const gh = new v0115HostApi.GitHubWorkbenchService({ logger: ctx.logger });
      return {
        handled: true,
        result: await gh.getPullRequestDiff(
          ctx.resolveRoot(p.workspaceId, p.worktreeId),
          p.prNumber,
        ),
      };
    }

    case 'github.write': {
      const p = PARAMS[method].parse(params) as Params<'github.write'>;
      const gh = new v0115HostApi.GitHubWorkbenchService({ logger: ctx.logger });
      const root = ctx.resolveRoot(p.workspaceId, p.worktreeId);
      const req =
        p.action === 'comment_issue'
          ? {
              action: 'comment_issue' as const,
              number: p.number,
              body: p.body,
              confirmedByUser: p.confirmedByUser,
            }
          : p.action === 'create_pr'
            ? {
                action: 'create_pr' as const,
                title: p.title,
                body: p.body,
                base: p.base,
                draft: p.draft,
                confirmedByUser: p.confirmedByUser,
              }
            : {
                action: 'review_pr' as const,
                number: p.number,
                event: p.event ?? 'comment',
                body: p.body,
                confirmedByUser: p.confirmedByUser,
              };
      return { handled: true, result: await gh.submitConfirmedWrite(root, req) };
    }

    default:
      return { handled: false };
  }
}
