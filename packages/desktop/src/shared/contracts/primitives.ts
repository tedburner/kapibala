import { z } from 'zod';
import { workspaceSortSchema } from '../observations.js';

/** 桌面固定编码预算；不接受页面或环境变量扩大上限。 */
export const LIMITS = Object.freeze({
  frame: 1024 * 1024,
  snapshot: 8 * 1024 * 1024,
  chunk: 256 * 1024,
  dataWindow: 4 * 1024 * 1024,
  controlWindow: 64 * 1024,
  requests: 64,
  sessions: 8,
  runs: 4,
  approvals: 128,
  operations: 1024,
  history: 64 * 1024 * 1024,
  /** 单个代码/参数/结果文本的最大展示字符数（UTF-16 单元）；只约束渲染，不截断落盘数据。 */
  displayBudget: 64 * 1024,
  requestTimeout: 30_000,
  /** 外部代理首次会话握手总预算（覆盖冷启动自解压与 authenticate）。 */
  externalOpenTimeout: 65_000,
  /** 安装包流式下载的 RPC 总预算（空闲断连另由主进程 60s 看门狗逐块拦截，不得被常规 30s RPC 超时截断）。 */
  downloadTimeout: 30 * 60_000,
  approvalTimeout: 120_000,
});
export const id = z.string().min(1).max(256);
export const text = z.string();
export const empty = z.object({}).strict();
export const session = z.object({ workspaceId: id, sessionId: id }).strict();
export const theme = z.enum(['light', 'dark', 'system']);
export const mode = z.enum(['Approval', 'Plan', 'Auto', 'FullAccess']);
export const role = z.enum(['default', 'planning', 'execution', 'fast']);
export const modelPricing = z
  .object({
    currency: z.enum(['CNY', 'USD']),
    inputPerMillion: z.number().nonnegative(),
    outputPerMillion: z.number().nonnegative(),
    cacheReadPerMillion: z.number().nonnegative().optional(),
    cacheWritePerMillion: z.number().nonnegative().optional(),
  })
  .strict();

export const profile = z
  .object({
    id: id.regex(/^[a-zA-Z0-9._-]+$/),
    name: z.string().min(1).max(128),
    provider: z.enum(['openai-compatible', 'openai-responses', 'anthropic']),
    modelName: z.string().min(1).max(256),
    baseURL: z.url().refine((url) =>
      (() => {
        const parsed = new URL(url);
        return (
          ['http:', 'https:'].includes(parsed.protocol) &&
          !parsed.username &&
          !parsed.password &&
          !parsed.search &&
          !parsed.hash
        );
      })(),
    ),
    apiKeyEnv: z.string().max(128),
    /** 自定义厂商展示名；内置模型缺省，填写后桌面左栏按该名称独立成组。 */
    vendorName: z.string().max(64).optional(),
    /** 停用态：只影响选择入口，缺省视为启用。 */
    disabled: z.boolean().optional(),
    contextWindow: z.number().int().positive().max(10_000_000).optional(),
    maxOutputTokens: z.number().int().positive().max(10_000_000).optional(),
    supportsThinking: z.boolean().optional(),
    supportsVision: z.boolean().optional(),
    pricing: modelPricing.optional(),
  })
  .strict();
/** 输入 Profile 不含已有密钥；凭证仅通过专用提交入口接收。 */
export const ProfileDraftSchema = profile;
/** 白名单 Profile 字段，不能以序列化原始设置代替公共目录。 */
export type ProfileDraft = z.infer<typeof profile>;
export const credential = z
  .object({
    configured: z.boolean(),
    source: z.enum(['none', 'inline', 'shared', 'env', 'family-env']),
    group: text,
    env: text.optional(),
    fromProfileId: text.optional(),
  })
  .strict();
export const publicProfile = profile.extend({
  effectiveBaseURL: z.string(),
  builtin: z.boolean(),
  /** 读投影恒返回布尔，页面不必再判 undefined。 */
  disabled: z.boolean(),
  /** 归属范围：global 可在设置页管理；project 来自项目级配置，页面只读展示、不提供操作入口。 */
  scope: z.enum(['global', 'project']),
  /** 厂商分组键，与 providers[].key 同源（detectProviderFamily / 'custom'）；页面据此把模型归入左侧厂商列表。 */
  providerKey: z.string(),
  credential,
});
export const settings = z
  .object({
    noAuthEnv: id,
    profiles: z.array(publicProfile),
    defaultModel: id,
    routing: z.record(z.string(), z.string()),
    /** 新建会话的默认审批档位；FullAccess 不会出现在全局默认里。 */
    permissionMode: mode,
    providers: z.array(
      z.object({ key: text, name: text, description: text, custom: z.boolean() }).strict(),
    ),
    projectOverride: z.boolean(),
  })
  .strict();
/** 项目名称只作显示别名，不能包含控制字符，不参与目录、信任或历史桶身份。 */
export const ProjectNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) =>
    Array.from(value).every(
      (character) => character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127,
    ),
  );
export const workspace = z
  .object({
    id,
    kind: z.enum(['default', 'project']),
    name: text,
    root: text,
    trusted: z.boolean(),
    trustToken: id,
    recentId: id.optional(),
    createdAt: z.number().optional(),
  })
  .strict();
export const error = z
  .object({ code: z.string().max(100), message: z.string().max(2000) })
  .strict();
/** 错误只输出稳定业务码和安全说明，不携带 stack 或内部 cause。 */
export type DesktopError = z.infer<typeof error>;
/** 多模态栅格图片 MIME 枚举（拒绝 PDF / SVG 二进制直传）。 */
export const imageMediaTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** 内容寻址图片附件展示元数据（零 Base64）。 */
export const imageAttachmentSchema = z
  .object({
    blobSha256: z.string().regex(/^[a-f0-9]{64}$/),
    mediaType: imageMediaTypeSchema,
    byteLength: z
      .number()
      .int()
      .positive()
      .max(10 * 1024 * 1024),
    width: z.number().int().positive().max(65_535).optional(),
    height: z.number().int().positive().max(65_535).optional(),
    name: z.string().max(256).optional(),
    sourcePath: z.string().max(1024).optional(),
  })
  .strict();

/** 工具产物只投影宿主已按允许根校验过的图片；路径与扩展名都是宿主下发值。 */
export const artifact = z
  .object({
    kind: z.literal('image'),
    path: text,
    ext: text,
    /** 宿主观察到的大小（字节）；缺省表示未取得，渲染层按普通图片尝试读取。 */
    size: z.number().optional(),
  })
  .strict();
export const tool = z
  .object({
    callId: id,
    name: text,
    /** 显示名（host 层解析的中文短名 / MCP 归一名）；只影响 UI，不参与权限判定。 */
    displayName: text,
    invocation: text,
    /** 动作动词与唯一对象 chip；缺省时渲染层退回 invocation。 */
    verb: text.optional(),
    chip: text.optional(),
    mono: z.boolean().optional(),
    input: text,
    status: z.enum(['running', 'succeeded', 'failed', 'interrupted']),
    result: text.optional(),
    durationMs: z.number().optional(),
    resultMessageId: text.optional(),
    elapsedMs: z.number().optional(),
    outputBytes: z.number().optional(),
    /** 缺省表示本次调用不投影产物；失败终态与非图片扩展一律缺省（SVG 纳入图片）。 */
    artifacts: z.array(artifact).optional(),
    /** 工具结果附带的内容寻址图片附件（如 `read_file` 读图）。 */
    attachments: z.array(imageAttachmentSchema).max(5).optional(),
  })
  .strict();
export const block = z
  .object({
    id: text,
    kind: z.enum(['text', 'thinking', 'tool', 'image']),
    text,
    state: z.enum(['streaming', 'completed', 'interrupted']),
    revision: z.number(),
    tool: tool.optional(),
    image: imageAttachmentSchema.optional(),
    /** 技能信封文本块的来源技能名；页面据此折叠为徽章，正文不再整段展开。 */
    skillName: text.optional(),
  })
  .strict();
/** 单条助手消息的模型消耗；只用于展示，旧记录缺失时整块省略。 */
export const usage = z
  .object({
    promptTokens: z.number().nonnegative(),
    completionTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
  })
  .strict();
export const turnMeta = z
  .object({
    agentName: text.optional(),
    modelLabel: text.optional(),
    effortLabel: text.optional(),
    modeLabel: text.optional(),
  })
  .strict();
export const handoffPayload = z
  .object({
    fromTitle: z.string().max(200),
    context: z.string().min(1).max(64_000),
  })
  .strict();
export const questionOptionSchema = z
  .object({
    label: z.string().min(1).max(256),
    description: z.string().max(1024).optional(),
  })
  .strict();
export const questionItemSchema = z
  .object({
    id,
    header: z.string().max(128).optional(),
    question: z.string().min(1).max(2048),
    multiSelect: z.boolean().optional(),
    options: z.array(questionOptionSchema).min(2).max(5),
  })
  .strict();
export const questionAnswerSchema = z
  .object({
    selectedLabels: z.array(z.string().min(1).max(256)).max(16),
    customText: z.string().max(4096).optional(),
  })
  .strict();
export const questionResolutionSchema = z
  .object({
    status: z.enum(['answered', 'skipped', 'unavailable']),
    answers: z.record(z.string(), questionAnswerSchema),
  })
  .strict();
export const message = z
  .object({
    id: text,
    role: z.enum(['user', 'assistant', 'system', 'tool']),
    state: z.enum(['streaming', 'completed', 'interrupted']),
    persisted: z.boolean(),
    blocks: z.array(block),
    usage: usage.optional(),
    turnMeta: turnMeta.optional(),
  })
  .strict();
export const identity = z
  .object({
    conversationId: id,
    branchId: id,
    viewEpoch: z.number().int().nonnegative(),
  })
  .strict();
export const result = z.enum(['completed', 'failed', 'aborted']);
export const notice = z
  .object({ id: text, level: z.enum(['info', 'warning', 'error']), text })
  .strict();
/** 任务清单只读投影；四态包含 cancelled，宿主按历史重算后整体下发。 */
export const todoItem = z
  .object({
    id: text,
    title: text,
    status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']),
  })
  .strict();
export const todos = z
  .object({
    items: z.array(todoItem),
    updatedAt: z.number().optional(),
    revision: z.number().int().nonnegative(),
  })
  .strict();
export const retryStatus = z
  .object({
    step: z.number().int().nonnegative(),
    attempt: z.number().int().positive(),
    maxRetries: z.number().int().nonnegative(),
    delayMs: z.number().nonnegative(),
    nextRetryAt: z.number().nonnegative(),
    category: text,
    message: text,
  })
  .strict();
export const diffSummary = z
  .object({
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })
  .strict();
/** 受管 Git Worktree 只读摘要；工作树列表查询额外附带当前空间内的会话占用与可清理提示。 */
