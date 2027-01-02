import { z } from 'zod';

const id = z.string().min(1).max(200);
const text = z.string().max(100_000);
const empty = z.object({}).strict();

const privacyCustomRuleSchema = z
  .object({
    id: z.string().min(1).max(128),
    kind: z.string().min(1).max(64),
    pattern: z.string().min(1).max(256),
    flags: z.string().max(16).optional(),
  })
  .strict();

const privacyConfigSchema = z
  .object({
    enabled: z.boolean(),
    secrets: z.boolean().optional(),
    pii: z.boolean().optional(),
    customWords: z.array(z.string().max(128)).max(200).optional(),
    wordsAnyCase: z.boolean().optional(),
    wordsWhole: z.boolean().optional(),
    customRules: z.array(privacyCustomRuleSchema).max(64).optional(),
    unredactedProviders: z.array(z.string().max(128)).max(100).optional(),
    allowRawImagesToVision: z.boolean().optional(),
  })
  .strict();

const visionConfigSchema = z
  .object({
    enabled: z.boolean(),
    modelId: z.string().max(200),
    concurrency: z.number().int().min(1).max(4).optional(),
    timeoutMs: z.number().int().min(5_000).max(300_000).optional(),
    promptTemplate: z.string().max(4_000).optional(),
  })
  .strict();

/** v0.1.15 新增 RPC 参数 Schema（独立拆分以保持 `contracts.ts` 行数防线）。 */
export const V0115_PARAMS = {
  'collab.sideAsk': z
    .object({
      workspaceId: id,
      sessionId: id,
      question: z.string().min(1).max(16_384),
    })
    .strict(),
  'collab.scanExternalHistory': z
    .object({
      source: z.enum(['all', 'claude-code', 'codex']).optional(),
    })
    .strict(),
  'collab.importExternalHistory': z
    .object({
      workspaceId: id,
      source: z.enum(['claude-code', 'codex']),
      externalId: id,
    })
    .strict(),
  'privacy.get': empty,
  'privacy.save': z.object({ config: privacyConfigSchema }).strict(),
  'privacy.preview': z
    .object({
      sampleText: z.string().max(32_768),
      config: privacyConfigSchema,
    })
    .strict(),
  'privacy.sessionSummary': z.object({ sessionId: id }).strict(),
  'pool.list': empty,
  'pool.add': z
    .object({
      providerGroup: z.string().min(1).max(128),
      label: z.string().max(128),
      apiKey: z.string().min(1).max(512),
      strategy: z.enum(['priority', 'least_used', 'round_robin']).optional(),
    })
    .strict(),
  'pool.remove': z
    .object({
      providerGroup: z.string().min(1).max(128),
      accountId: id,
    })
    .strict(),
  'pool.reset': z
    .object({
      providerGroup: z.string().min(1).max(128),
      accountId: id,
    })
    .strict(),
  'pool.balance': z
    .object({
      profileId: id.optional(),
      forceRefresh: z.boolean().optional(),
    })
    .strict(),
  'catalog.status': empty,
  'catalog.refresh': empty,
  'catalog.suggestions': empty,
  'catalog.applySuggestions': z
    .object({
      profileIds: z.array(id).max(200).optional(),
    })
    .strict(),
  'vision.get': empty,
  'vision.save': z.object({ config: visionConfigSchema }).strict(),
  'channels.status': empty,
  'channels.save': z
    .object({
      channel: z.enum(['feishu', 'slack']),
      enabled: z.boolean(),
      appId: z.string().max(200).optional(),
      appSecret: z.string().max(512).optional(),
      botToken: z.string().max(512).optional(),
      appToken: z.string().max(512).optional(),
      botUserId: z.string().max(200).optional(),
      ownerUserId: z.string().max(200).optional(),
      enabledChatIds: z.array(z.string().max(200)).max(200).optional(),
      workspaceRoot: z.string().max(2048).optional(),
    })
    .strict(),
  'github.probe': z.object({ workspaceId: id, worktreeId: id.optional() }).strict(),
  'github.issues': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      state: z.enum(['open', 'closed', 'all']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  'github.prs': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      state: z.enum(['open', 'closed', 'merged', 'all']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  'github.prDiff': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      prNumber: z.number().int().positive(),
    })
    .strict(),
  'github.write': z.discriminatedUnion('action', [
    z
      .object({
        workspaceId: id,
        worktreeId: id.optional(),
        action: z.literal('comment_issue'),
        number: z.number().int().positive(),
        body: z.string().min(1).max(32_768),
        confirmedByUser: z.boolean(),
      })
      .strict(),
    z
      .object({
        workspaceId: id,
        worktreeId: id.optional(),
        action: z.literal('create_pr'),
        title: z.string().trim().min(1).max(512),
        body: z.string().min(1).max(32_768),
        base: z.string().max(200).optional(),
        draft: z.boolean().optional(),
        confirmedByUser: z.boolean(),
      })
      .strict(),
    z
      .object({
        workspaceId: id,
        worktreeId: id.optional(),
        action: z.literal('review_pr'),
        number: z.number().int().positive(),
        event: z.enum(['comment', 'approve', 'request-changes']).optional(),
        body: z.string().min(1).max(32_768),
        confirmedByUser: z.boolean(),
      })
      .strict(),
  ]),
} as const;

const channelStatusSchema = z
  .object({
    feishu: z
      .object({
        configured: z.boolean(),
        enabled: z.boolean(),
        connected: z.boolean(),
        appId: z.string().optional(),
        botUserId: z.string().optional(),
        ownerUserId: z.string().optional(),
        enabledChatCount: z.number().int().nonnegative(),
        enabledChatIds: z.array(z.string()),
        workspaceRoot: z.string().optional(),
        lastError: z.string().optional(),
      })
      .strict(),
    slack: z
      .object({
        configured: z.boolean(),
        enabled: z.boolean(),
        connected: z.boolean(),
        botUserId: z.string().optional(),
        ownerUserId: z.string().optional(),
        enabledChatCount: z.number().int().nonnegative(),
        enabledChatIds: z.array(z.string()),
        workspaceRoot: z.string().optional(),
        lastError: z.string().optional(),
      })
      .strict(),
  })
  .strict();

/** v0.1.15 新增 RPC 响应 Schema。 */
export const V0115_RESULTS = {
  'collab.sideAsk': z
    .object({
      answer: text,
      modelId: id,
      durationMs: z.number().int().nonnegative(),
    })
    .strict(),
  'collab.scanExternalHistory': z
    .object({
      candidates: z.array(
        z
          .object({
            source: z.enum(['claude-code', 'codex']),
            externalId: id,
            projectRoot: z.string().optional(),
            title: text,
            messageCount: z.number().int().nonnegative(),
            updatedAt: z.number().nonnegative(),
            fileSizeBytes: z.number().int().nonnegative(),
          })
          .strict(),
      ),
      diagnostics: z.array(text),
    })
    .strict(),
  'collab.importExternalHistory': z
    .object({
      conversationId: id,
      source: z.enum(['claude-code', 'codex']),
      externalId: id,
      importedMessages: z.number().int().nonnegative(),
      skippedLines: z.number().int().nonnegative(),
      title: text,
    })
    .strict(),
  'privacy.get': z.object({ config: privacyConfigSchema }).strict(),
  'privacy.save': z.object({ config: privacyConfigSchema }).strict(),
  'privacy.preview': z
    .object({
      redactedText: text,
      restoredText: text,
      summary: z
        .object({
          totalEntries: z.number().int().nonnegative(),
          secretHits: z.number().int().nonnegative(),
          piiHits: z.number().int().nonnegative(),
          customHits: z.number().int().nonnegative(),
          entries: z.array(
            z
              .object({
                placeholder: text,
                kind: text,
                category: z.enum(['secrets', 'pii', 'custom']),
                maskedPreview: text,
                hits: z.number().int().nonnegative(),
              })
              .strict(),
          ),
        })
        .strict(),
    })
    .strict(),
  'privacy.sessionSummary': z
    .object({
      enabled: z.boolean(),
      exemptModel: z.boolean().optional(),
      totalEntries: z.number().int().nonnegative(),
      secretHits: z.number().int().nonnegative(),
      piiHits: z.number().int().nonnegative(),
      customHits: z.number().int().nonnegative(),
      entries: z.array(
        z
          .object({
            placeholder: text,
            kind: text,
            category: z.enum(['secrets', 'pii', 'custom']),
            maskedPreview: text,
            hits: z.number().int().nonnegative(),
          })
          .strict(),
      ),
    })
    .strict(),
  'pool.list': z
    .object({
      pools: z.array(
        z
          .object({
            providerGroup: text,
            strategy: z.enum(['priority', 'least_used', 'round_robin']),
            accounts: z.array(
              z
                .object({
                  id,
                  label: text,
                  maskedKey: text,
                  priority: z.number().int().nonnegative(),
                  enabled: z.boolean(),
                  status: z.enum(['active', 'cooldown', 'exhausted', 'dead']),
                  requestCount: z.number().int().nonnegative(),
                  cooldownUntil: z.number().optional(),
                  lastErrorCode: text.optional(),
                })
                .strict(),
            ),
          })
          .strict(),
      ),
    })
    .strict(),
  'pool.add': z.object({ id, label: text }).strict(),
  'pool.remove': z.object({ removed: z.boolean() }).strict(),
  'pool.reset': z.object({ reset: z.boolean() }).strict(),
  'pool.balance': z
    .object({
      providerFamily: text,
      supported: z.boolean(),
      currency: text.optional(),
      availableBalance: z.number().optional(),
      totalBalance: z.number().optional(),
      cached: z.boolean().optional(),
      fetchedAt: z.number().nonnegative(),
      message: text.optional(),
    })
    .strict(),
  'catalog.status': z
    .object({
      source: z.enum(['bundled', 'cache', 'remote']),
      fetchedAt: z.number().nonnegative(),
      providerCount: z.number().int().nonnegative(),
      modelCount: z.number().int().nonnegative(),
      suggestionsCount: z.number().int().nonnegative(),
    })
    .strict(),
  'catalog.refresh': z
    .object({
      source: z.enum(['bundled', 'cache', 'remote']),
      fetchedAt: z.number().nonnegative(),
      providerCount: z.number().int().nonnegative(),
      modelCount: z.number().int().nonnegative(),
      suggestionsCount: z.number().int().nonnegative(),
    })
    .strict(),
  'catalog.suggestions': z
    .object({
      items: z.array(
        z
          .object({
            profileId: id,
            matchedModelId: id,
            fields: z.array(text),
            summary: text,
          })
          .strict(),
      ),
    })
    .strict(),
  'catalog.applySuggestions': z
    .object({
      appliedCount: z.number().int().nonnegative(),
    })
    .strict(),
  'vision.get': z.object({ config: visionConfigSchema }).strict(),
  'vision.save': z.object({ config: visionConfigSchema }).strict(),
  'channels.status': channelStatusSchema,
  'channels.save': channelStatusSchema,
  'github.probe': z
    .object({
      installed: z.boolean(),
      authenticated: z.boolean(),
      hasGitHubRemote: z.boolean().optional(),
      version: text.optional(),
      message: text.optional(),
    })
    .strict(),
  'github.issues': z
    .object({
      items: z.array(
        z
          .object({
            number: z.number().int(),
            title: text,
            state: text,
            author: text.optional(),
            labels: z.array(text),
            updatedAt: text.optional(),
            url: text.optional(),
          })
          .strict(),
      ),
    })
    .strict(),
  'github.prs': z
    .object({
      items: z.array(
        z
          .object({
            number: z.number().int(),
            title: text,
            state: text,
            author: text.optional(),
            headRefName: text.optional(),
            baseRefName: text.optional(),
            isDraft: z.boolean().optional(),
            updatedAt: text.optional(),
            url: text.optional(),
          })
          .strict(),
      ),
    })
    .strict(),
  'github.prDiff': z.object({ diff: text, truncated: z.boolean() }).strict(),
  'github.write': z.object({ ok: z.boolean(), output: text }).strict(),
} as const;

/** v0.1.15 新增 `DesktopAPI.v0115` 命名空间契约。 */
export interface V0115DesktopApiExtension {
  v0115: {
    sideAsk(
      params: z.infer<(typeof V0115_PARAMS)['collab.sideAsk']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['collab.sideAsk']>>;
    scanExternalHistory(
      params?: z.infer<(typeof V0115_PARAMS)['collab.scanExternalHistory']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['collab.scanExternalHistory']>>;
    importExternalHistory(
      params: z.infer<(typeof V0115_PARAMS)['collab.importExternalHistory']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['collab.importExternalHistory']>>;
    getPrivacy(): Promise<z.infer<(typeof V0115_RESULTS)['privacy.get']>>;
    savePrivacy(
      params: z.infer<(typeof V0115_PARAMS)['privacy.save']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['privacy.save']>>;
    previewPrivacy(
      params: z.infer<(typeof V0115_PARAMS)['privacy.preview']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['privacy.preview']>>;
    sessionPrivacySummary(
      params: z.infer<(typeof V0115_PARAMS)['privacy.sessionSummary']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['privacy.sessionSummary']>>;
    listPools(): Promise<z.infer<(typeof V0115_RESULTS)['pool.list']>>;
    addPoolAccount(
      params: z.infer<(typeof V0115_PARAMS)['pool.add']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['pool.add']>>;
    removePoolAccount(
      params: z.infer<(typeof V0115_PARAMS)['pool.remove']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['pool.remove']>>;
    resetPoolAccount(
      params: z.infer<(typeof V0115_PARAMS)['pool.reset']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['pool.reset']>>;
    queryBalance(
      params?: z.infer<(typeof V0115_PARAMS)['pool.balance']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['pool.balance']>>;
    catalogStatus(): Promise<z.infer<(typeof V0115_RESULTS)['catalog.status']>>;
    catalogRefresh(): Promise<z.infer<(typeof V0115_RESULTS)['catalog.refresh']>>;
    catalogSuggestions(): Promise<z.infer<(typeof V0115_RESULTS)['catalog.suggestions']>>;
    applyCatalogSuggestions(
      params?: z.infer<(typeof V0115_PARAMS)['catalog.applySuggestions']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['catalog.applySuggestions']>>;
    getVision(): Promise<z.infer<(typeof V0115_RESULTS)['vision.get']>>;
    saveVision(
      params: z.infer<(typeof V0115_PARAMS)['vision.save']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['vision.save']>>;
    channelsStatus(): Promise<z.infer<(typeof V0115_RESULTS)['channels.status']>>;
    saveChannel(
      params: z.infer<(typeof V0115_PARAMS)['channels.save']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['channels.save']>>;
    githubProbe(
      params: z.infer<(typeof V0115_PARAMS)['github.probe']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['github.probe']>>;
    githubIssues(
      params: z.infer<(typeof V0115_PARAMS)['github.issues']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['github.issues']>>;
    githubPrs(
      params: z.infer<(typeof V0115_PARAMS)['github.prs']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['github.prs']>>;
    githubPrDiff(
      params: z.infer<(typeof V0115_PARAMS)['github.prDiff']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['github.prDiff']>>;
    githubWrite(
      params: z.infer<(typeof V0115_PARAMS)['github.write']>,
    ): Promise<z.infer<(typeof V0115_RESULTS)['github.write']>>;
  };
}
