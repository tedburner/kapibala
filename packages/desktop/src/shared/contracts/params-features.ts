import { z } from 'zod';
import { workspaceSortSchema } from '../observations.js';
import { swarmRequest } from '../swarm-contracts.js';
import {
  inlineCollaborationIntentSchema,
  v0116ReferenceSelectionSchema,
} from './cross-project-collab.js';
import { externalConfigCategory } from './external-terminal.js';
import {
  approval,
  conversation,
  evidence,
  hookScopeSchema,
  permissionRuleInputSchema,
  permissionRuleScopeSchema,
  worktreeCreateOption,
} from './presentation.js';
import {
  empty,
  error,
  handoffPayload,
  id,
  imageAttachmentSchema,
  imageMediaTypeSchema,
  message,
  questionResolutionSchema,
  session,
  text,
  workspace,
} from './primitives.js';

/** 桌面会话运行、工作树、检查点、预览、终端与工作台相关 RPC 入参校验表。 */
export const PARAMS_FEATURES = {
  'session.pin': conversation.extend({ pinned: z.boolean() }),
  /** 会话看板只读聚合；每次按当前 canonical 历史重算，页面只消费聚合结果。 */
  'session.evidence': session,
  /** 按需上下文探针：同时覆盖受管本地会话与外部代理会话优雅降级。 */
  'session.contextInspect': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      externalSessionId: id.optional(),
    })
    .strict(),
  /** 在当前分支或指定记录处分叉并自动生成前序背景摘要。 */
  'session.branchWithSummary': conversation.extend({
    branchName: z.string().trim().min(1).max(128).optional(),
    baseRecordId: id.optional(),
  }),
  /** 提交或跳过 `ask_question` 结构化交互澄清卡答案。 */
  'session.answerQuestion': session.extend({
    requestId: id,
    resolution: questionResolutionSchema,
  }),
  'run.start': session
    .extend({
      operationId: z.uuid(),
      input: z.string().max(512_000),
      /** 重试：宿主先截断上一轮再按同一输入重跑；缺省为普通发送。 */
      regenerate: z.boolean().optional(),
      /** 重试时是否同步按检查点还原上一轮归因磁盘文件。 */
      restoreFiles: z.boolean().optional(),
      /** 还原检查点命中手动改动冲突时是否强制覆盖。 */
      force: z.boolean().optional(),
      /** 重试时可选指定历史轮次用户消息 ID；缺省重试最后一轮。 */
      targetMessageId: id.optional(),
      /** 跨代理接力上下文：以受控 `promptSource` 注入请求，不在用户气泡平铺历史文本。 */
      handoff: handoffPayload.optional(),
      /** 跨会话/跨项目文件引用身份选择（客户端只传身份，宿主在运行锁内读取冻结并脱敏展开）。 */
      references: z.array(v0116ReferenceSelectionSchema).max(16).optional(),
      /** 已入库的多模态图片附件元数据列表（单条消息上限 5 张）。 */
      attachments: z.array(imageAttachmentSchema).max(5).optional(),
      /** 随本轮原子绑定的多 Agent 协作审查意图。 */
      collaboration: inlineCollaborationIntentSchema.optional(),
    })
    .refine((data) => data.input.length > 0 || (data.attachments?.length ?? 0) > 0, {
      message: 'Either text input or image attachments must be provided',
    }),
  'media.stageBlob': z
    .object({
      base64: z.string().min(1).max(700_000),
      name: z.string().max(256).optional(),
      sourcePath: z.string().max(1024).optional(),
    })
    .strict(),
  'media.stageBlobChunk': z
    .object({
      uploadId: z.uuid(),
      index: z.number().int().nonnegative(),
      total: z.number().int().min(1).max(32),
      chunk: z.string().min(1).max(600_000),
      name: z.string().max(256).optional(),
      sourcePath: z.string().max(1024).optional(),
    })
    .strict(),
  'media.stageWorkspaceFile': z
    .object({
      workspaceId: id,
      relativePath: z.string().min(1).max(1024),
      worktreeId: id.optional(),
    })
    .strict(),
  'media.readBlobDataUrl': z
    .object({
      blobSha256: z.string().regex(/^[a-f0-9]{64}$/),
      mediaType: imageMediaTypeSchema,
      chunkIndex: z.number().int().nonnegative().optional(),
    })
    .strict(),
  /** 专用重生上一轮或指定历史轮次回答入口；支持原子联动回退目标轮次检查点文件。 */
  'run.regenerate': session.extend({
    operationId: z.uuid().optional(),
    input: z.string().max(512_000).optional(),
    restoreFiles: z.boolean().optional(),
    force: z.boolean().optional(),
    targetMessageId: id.optional(),
  }),
  'run.cancel': session.extend({ runId: id }),
  'run.status': session,
  'approval.reply': session.extend({
    approvalId: id,
    runId: id,
    choice: z.enum([
      'allow_once',
      'allow_session',
      'allow_project',
      'allow_global',
      'deny_once',
      'deny_session',
      'cancel',
    ]),
  }),
  'run.swarm': swarmRequest,
  'run.command': session.extend({ input: z.string().min(1).max(4096) }).strict(),
  'run.commandList': empty,
  /** 仅返回当前会话可调用的技能，与 CLI 补全一致。诊断与激活信息走 session.inspect。 */
  'run.skillCatalog': session,
  /** 命令交互应答：question/select/readSecret 的对话框回传；value 缺省视为取消。 */
  'interaction.reply': session.extend({
    requestId: id,
    value: z.string().max(32_768).optional(),
  }),
  /** 沙箱内文件路径枚举（相对路径清单），供 composer `@` 文件补全与工作台 `Files` 树使用；支持服务端搜索与指定受管工作树。 */
  'workspace.listFiles': z
    .object({
      workspaceId: id,
      query: z.string().max(512).optional(),
      worktreeId: id.optional(),
    })
    .strict(),
  /** 工作台 `Files` 标签只读读取单个工作区或受管工作树文件（512 KiB 封顶，硬禁区拦截 `.kapibala` 与敏感 `.env`）。 */
  'workspace.readFile': z
    .object({
      workspaceId: id,
      path: z.string().min(1).max(4096),
      worktreeId: id.optional(),
    })
    .strict(),
  'checkpoint.list': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      conversationId: id.optional(),
      externalSessionId: id.optional(),
    })
    .strict(),
  'checkpoint.diff': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      conversationId: id.optional(),
      externalSessionId: id.optional(),
      ordinal: z.number().int().nonnegative().optional(),
      fromOrdinal: z.number().int().nonnegative().optional(),
      toOrdinal: z.number().int().nonnegative().optional(),
      includeLiveWorktree: z.boolean().optional(),
    })
    .strict(),
  'checkpoint.restore': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      conversationId: id.optional(),
      externalSessionId: id.optional(),
      targetOrdinal: z.number().int().min(-1),
      force: z.boolean().optional(),
    })
    .strict(),
  'worktree.list': z.object({ workspaceId: id }).strict(),
  'worktree.checkout': z
    .object({ workspaceId: id, branch: id, create: z.boolean().optional() })
    .strict(),
  'worktree.create': z
    .object({
      workspaceId: id,
      name: z.string().max(200).optional(),
      branch: z.string().min(1).max(256).optional(),
      baseRef: z.string().min(1).max(256).optional(),
    })
    .strict(),
  'worktree.status': z.object({ workspaceId: id, id }).strict(),
  'worktree.diff': z.object({ workspaceId: id, id }).strict(),
  'worktree.previewMerge': z.object({ workspaceId: id, id }).strict(),
  'worktree.applyMerge': z
    .object({
      workspaceId: id,
      id,
      previewToken: id,
      commitMessage: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  'worktree.remove': z.object({ workspaceId: id, id, force: z.boolean().optional() }).strict(),
  'terminal.listShells': z.object({ workspaceId: id }).strict(),
  'terminal.ensure': z
    .object({
      workspaceId: id,
      sessionKey: id,
      shellId: id.optional(),
      cols: z.number().int().min(2).max(500).optional(),
      rows: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'terminal.create': z
    .object({
      workspaceId: id,
      sessionKey: id,
      shellId: id.optional(),
      replaceTerminalId: id.optional(),
      cols: z.number().int().min(2).max(500).optional(),
      rows: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'terminal.write': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      data: z.string().max(65_536),
    })
    .strict(),
  'terminal.resize': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      cols: z.number().int().min(2).max(500),
      rows: z.number().int().min(1).max(200),
    })
    .strict(),
  'terminal.clear': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
    })
    .strict(),
  'terminal.close': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
    })
    .strict(),
  'external.harnesses': z.object({ workspaceId: id.optional() }).strict(),
  'external.quota': z.object({ workspaceId: id, harnessId: id }).strict(),
  'external.saveHarness': z
    .object({
      id,
      builtin: z.boolean(),
      name: z.string().min(1).max(128).optional(),
      command: z.string().max(4096).optional(),
      args: z.array(z.string().max(4096)).max(128).optional(),
      envFrom: z.array(id).max(64).optional(),
      registryId: id.optional(),
      enabled: z.boolean().optional(),
    })
    .strict(),
  'external.resetHarness': z.object({ id }).strict(),
  'external.toggleHarness': z.object({ id, enabled: z.boolean() }).strict(),
  'external.deleteHarness': z.object({ id }).strict(),
  'external.testHarness': z
    .object({
      id: id.optional(),
      workspaceId: id.optional(),
      draft: z
        .object({
          name: z.string().min(1).max(128),
          command: z.string().min(1).max(4096),
          args: z.array(z.string().max(4096)).max(128),
          envFrom: z.array(id).max(64).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  'external.list': z.object({ workspaceId: id }).strict(),
  'external.open': z
    .object({
      workspaceId: id,
      harnessId: id,
      title: z.string().max(200).optional(),
      prompt: z.string().max(512_000).optional(),
      modelId: z.string().min(1).max(256).optional(),
      modeId: z.string().min(1).max(256).optional(),
      thoughtLevel: z.string().min(1).max(256).optional(),
      handoff: handoffPayload.optional(),
      worktree: worktreeCreateOption.optional(),
      references: z.array(v0116ReferenceSelectionSchema).max(16).optional(),
      collaboration: inlineCollaborationIntentSchema.optional(),
    })
    .strict(),
  'external.snapshot': session,
  'external.subscribe': session.extend({ subscriptionId: z.uuid() }),
  'external.unsubscribe': z.object({ subscriptionId: z.uuid() }).strict(),
  'external.prompt': session.extend({
    text: z.string().min(1).max(512_000),
    configOverrides: z
      .object({
        modelId: z.string().min(1).max(256).optional(),
        modeId: z.string().min(1).max(256).optional(),
        thoughtLevel: z.string().min(1).max(256).optional(),
      })
      .strict()
      .optional(),
    handoff: handoffPayload.optional(),
    references: z.array(v0116ReferenceSelectionSchema).max(16).optional(),
    collaboration: inlineCollaborationIntentSchema.optional(),
  }),
  'external.setConfig': session.extend({
    configId: z.string().min(1).max(128),
    category: externalConfigCategory,
    value: z.string().min(1).max(256),
  }),
  'external.approve': session.extend({
    approvalId: id,
    optionId: id.optional(),
    cancel: z.boolean().optional(),
  }),
  'external.cancel': session,
  'external.close': session,
  'external.delete': session,
  'presentation.subscribe': session.extend({ subscriptionId: z.uuid() }),
  'presentation.unsubscribe': session.extend({ subscriptionId: z.uuid() }),
  'presentation.resync': session.extend({ subscriptionId: z.uuid() }),
  'presentation.installed': session.extend({
    subscriptionId: z.uuid(),
    snapshotId: id,
    sequence: z.number().int().nonnegative(),
  }),
  'diagnostics.queryLogs': z
    .object({
      channel: z.enum(['all', 'operation', 'audit']).optional(),
      minLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']).optional(),
      domain: z.string().max(64).optional(),
      sessionId: z.string().max(256).optional(),
      keyword: z.string().max(256).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'diagnostics.getLogStats': empty,
  'diagnostics.openLogsDir': empty,
  'diagnostics.exportBundle': empty,
  'diagnostics.reportClientError': z
    .object({
      source: z.enum(['error-boundary', 'uncaught-error', 'unhandled-rejection']),
      errorName: z.string().max(256),
      surface: z.string().max(512).optional(),
      message: z.string().max(2000).optional(),
      componentStack: z.string().max(8192).optional(),
    })
    .strict(),
  /** 仅允许 Main 进程向 Agent Host 调用以打包脱敏诊断包，页面直连一律在 Main 拒绝。 */
  'diagnostics.buildBundle': z
    .object({
      appVersion: z.string().max(128),
      platform: z.string().max(64),
      arch: z.string().max(64),
    })
    .strict(),
  /** 仅允许 Main 进程将窗口/守护生命周期事件转发给 Agent Host 落盘。 */
  'diagnostics.recordMainEvent': z
    .object({
      level: z.enum(['info', 'warn', 'error']),
      event: z.string().min(1).max(120),
      sessionId: z.string().max(256).optional(),
      fields: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .optional(),
    })
    .strict(),
  'permissions.list': z
    .object({
      workspaceId: id.optional(),
      sessionId: id.optional(),
    })
    .strict(),
  'permissions.upsert': z
    .object({
      workspaceId: id.optional(),
      sessionId: id.optional(),
      scope: permissionRuleScopeSchema,
      rule: permissionRuleInputSchema,
    })
    .strict(),
  'permissions.remove': z
    .object({
      workspaceId: id.optional(),
      sessionId: id.optional(),
      scope: permissionRuleScopeSchema,
      ruleId: id,
    })
    .strict(),
  'permissions.approveProject': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    })
    .strict(),
  'hooks.list': z
    .object({
      workspaceId: id.optional(),
    })
    .strict(),
  'hooks.toggle': z
    .object({
      workspaceId: id.optional(),
      hookId: id,
      enabled: z.boolean(),
      scope: hookScopeSchema.optional(),
    })
    .strict(),
  'hooks.approveProject': z
    .object({
      workspaceId: id,
      sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    })
    .strict(),
} as const;
