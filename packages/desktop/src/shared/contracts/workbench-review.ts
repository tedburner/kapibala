import { z } from 'zod';

const id = z.string().min(1).max(200);
const text = z.string().max(100_000);
const empty = z.object({}).strict();
const session = z.object({ workspaceId: id, sessionId: id }).strict();

/** 已归档原生会话只读预览 Schema（从 `contracts.ts` 抽出以维持主文件行数防线）。 */
export const archivedSessionPreviewSchema = z
  .object({
    conversationId: id,
    title: text,
    archived: z.boolean(),
    gitBranch: text.optional(),
    lastActivityAt: z.number().int().nonnegative(),
    messageCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    items: z
      .array(
        z
          .object({
            id: text,
            role: z.enum(['user', 'assistant']),
            timestamp: z.number().int().nonnegative(),
            text,
            toolSummaries: z
              .array(
                z
                  .object({
                    name: text,
                    summary: text,
                    isError: z.boolean().optional(),
                  })
                  .strict(),
              )
              .max(64),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

/** v0.1.14 新增 RPC 参数 Schema（独立拆分以维持 `contracts.ts` 体积防线）。 */
export const V0114_PARAMS = {
  'app.openInEditor': z
    .object({
      rootPath: z.string().min(1).max(2048),
      editor: z.enum(['auto', 'vscode', 'cursor', 'windsurf', 'zed']).optional(),
    })
    .strict(),
  'app.revealInFolder': z.object({ rootPath: z.string().min(1).max(2048) }).strict(),
  'app.saveExportFile': z
    .object({
      defaultName: z.string().min(1).max(160),
      content: z.string().max(8 * 1024 * 1024),
      format: z.enum(['markdown', 'html']),
    })
    .strict(),
  'git.status': z.object({ workspaceId: id, worktreeId: id.optional() }).strict(),
  'git.stage': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      paths: z.array(z.string().min(1).max(1024)).min(1).max(500),
    })
    .strict(),
  'git.unstage': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      paths: z.array(z.string().min(1).max(1024)).min(1).max(500),
    })
    .strict(),
  'git.discard': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      items: z
        .array(z.object({ path: z.string().min(1).max(1024), untracked: z.boolean() }).strict())
        .min(1)
        .max(200),
    })
    .strict(),
  'git.branches': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      offset: z.number().int().nonnegative().optional(),
    })
    .strict(),
  'git.checkout': z
    .object({ workspaceId: id, worktreeId: id.optional(), branch: z.string().min(1).max(200) })
    .strict(),
  'git.createBranch': z
    .object({ workspaceId: id, worktreeId: id.optional(), branch: z.string().min(1).max(200) })
    .strict(),
  'git.commit': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      indexVersion: z.string().length(64),
      branch: z.string().max(256),
      message: z.string().min(1).max(16_384),
    })
    .strict(),
  'git.draftCommitMessage': z
    .object({
      workspaceId: id,
      worktreeId: id.optional(),
      scope: z.enum(['staged', 'all']).optional(),
    })
    .strict(),
  'external.archive': session,
  'external.unarchive': session,
  'external.archived': z.object({ workspaceId: id }).strict(),
} as const;

/** v0.1.14 新增 RPC 响应 Schema（不含 `external.archived`，该项复用主文件 `externalSession`）。 */
export const V0114_RESULTS = {
  'app.openInEditor': z
    .object({ launched: z.boolean(), editor: z.string().max(64).optional() })
    .strict(),
  'app.revealInFolder': empty,
  'app.saveExportFile': z
    .object({ saved: z.boolean(), filePath: z.string().max(2048).optional() })
    .strict(),
  'git.status': z
    .object({
      indexVersion: z.string().length(64).optional(),
      isGitRepo: z.boolean(),
      branch: z.string().max(256),
      detached: z.boolean(),
      ahead: z.number().int().min(0),
      behind: z.number().int().min(0),
      files: z
        .array(
          z
            .object({
              originalPath: z.string().optional(),
              path: z.string().max(1024),
              status: z.enum([
                'modified',
                'added',
                'deleted',
                'renamed',
                'untracked',
                'conflicted',
              ]),
              staged: z.boolean(),
              unstaged: z.boolean(),
            })
            .strict(),
        )
        .max(2000),
      truncated: z.boolean(),
    })
    .strict(),
  'git.stage': empty,
  'git.unstage': empty,
  'git.discard': empty,
  'git.branches': z
    .object({
      current: z.string().max(256),
      branches: z.array(z.string().max(256)).max(500),
      nextOffset: z.number().int().positive().optional(),
    })
    .strict(),
  'git.checkout': empty,
  'git.createBranch': empty,
  'git.commit': z
    .object({
      hash: z.string().max(64),
      summary: z.string().max(512),
    })
    .strict(),
  'git.draftCommitMessage': z
    .object({
      message: z.string().max(16_384),
      truncated: z.boolean(),
      usedModel: z.string().max(200).optional(),
    })
    .strict(),
  'external.archive': z.object({ archived: z.boolean() }).strict(),
  'external.unarchive': z.object({ restored: z.boolean() }).strict(),
} as const;

/** v0.1.14 新增 `DesktopAPI.git` 命名空间契约（独立拆分以保持 `contracts.ts` 体积防线）。 */
export interface V0114DesktopApiExtension {
  git: {
    status(
      workspaceId: string,
      worktreeId?: string,
    ): Promise<z.infer<(typeof V0114_RESULTS)['git.status']>>;
    stage(params: z.infer<(typeof V0114_PARAMS)['git.stage']>): Promise<void>;
    unstage(params: z.infer<(typeof V0114_PARAMS)['git.unstage']>): Promise<void>;
    discard(params: z.infer<(typeof V0114_PARAMS)['git.discard']>): Promise<void>;
    branches(
      workspaceId: string,
      worktreeId?: string,
      offset?: number,
    ): Promise<z.infer<(typeof V0114_RESULTS)['git.branches']>>;
    checkout(params: z.infer<(typeof V0114_PARAMS)['git.checkout']>): Promise<void>;
    createBranch(params: z.infer<(typeof V0114_PARAMS)['git.createBranch']>): Promise<void>;
    commit(
      params: z.infer<(typeof V0114_PARAMS)['git.commit']>,
    ): Promise<z.infer<(typeof V0114_RESULTS)['git.commit']>>;
    draftCommitMessage(
      params: z.infer<(typeof V0114_PARAMS)['git.draftCommitMessage']>,
    ): Promise<z.infer<(typeof V0114_RESULTS)['git.draftCommitMessage']>>;
  };
}
