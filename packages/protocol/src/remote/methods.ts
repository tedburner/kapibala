import { z } from 'zod';
import { REMOTE_LIMITS } from './limits.js';
import { RemoteApproval, RemoteMessage, RemoteRunReceipt, RemoteSnapshot } from './view.js';

/**
 * 首版远程方法表：方法名、请求与结果一一对应。
 * 前置约束：输入输出都走运行时校验；未知字段默认拒绝，避免两端对同一字段名给出不同含义。
 * 设计取舍：请求与结果分开声明，主机只按本表分发，新增能力必须同时出现在这里和主机白名单。
 */
const id = z.string().min(1).max(256);
const workspaceId = id;
const subscriptionId = z.uuid();
const operationId = z.uuid();

/** `workspace.list`：只返回当前设备获准的工作区。 */
export const WorkspaceListParams = z.object({}).strict();
export const WorkspaceListResult = z
  .object({
    workspaces: z.array(z.object({ id, name: z.string().max(256) }).strict()),
  })
  .strict();

/** `model.list`：当前工作区生效、启用且支持文本输入的模型目录。 */
export const ModelListParams = z.object({ workspaceId }).strict();
export const ModelCatalogEntry = z
  .object({
    id: id,
    name: z.string().max(256),
    vendorName: z.string().max(128).optional(),
    supportsVision: z.boolean().optional(),
    supportsThinking: z.boolean().optional(),
  })
  .strict();
export const ModelListResult = z
  .object({
    /** 白名单投影规范 JSON 的 SHA-256；模型下架或改名都会改变它。 */
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    defaultModelId: id.optional(),
    models: z.array(ModelCatalogEntry).max(512),
  })
  .strict();

/** `session.list`：只列原生 Kapibala 会话，按主机活动时间排序。 */
export const SessionListParams = z
  .object({
    workspaceId,
    page: z.number().int().positive().max(10_000).optional(),
  })
  .strict();
export const SessionSummary = z
  .object({
    conversationId: id,
    title: z.string().max(512),
    lastActivityAt: z.number(),
    messageCount: z.number().int().nonnegative(),
    pinned: z.boolean(),
    /** 只表达「有运行在推进」；具体阶段由附着后的快照给出。 */
    running: z.boolean(),
    approvalCount: z.number().int().nonnegative(),
  })
  .strict();
export const SessionListResult = z
  .object({
    page: z.number().int().positive(),
    pages: z.number().int().positive(),
    total: z.number().int().nonnegative(),
    items: z.array(SessionSummary).max(REMOTE_LIMITS.sessionPage),
  })
  .strict();

/** `session.attach`：附着不打开会话；快照在同一水位捕获。 */
export const SessionAttachParams = z.object({ workspaceId, conversationId: id }).strict();
export const SessionAttachResult = RemoteSnapshot;

/** `session.detach`：释放该订阅，幂等。 */
export const SessionDetachParams = z.object({ subscriptionId }).strict();
export const SessionDetachResult = z.object({}).strict();

/** `session.history`：按主机生成的游标读取更早的已落盘消息。 */
export const SessionHistoryParams = z
  .object({ subscriptionId, cursor: z.string().min(1).max(512) })
  .strict();
export const SessionHistoryResult = z
  .object({
    messages: z.array(RemoteMessage).max(REMOTE_LIMITS.pageMessages),
    nextCursor: z.string().max(512).optional(),
  })
  .strict();

/** `message.send`：追加一轮；显式选模型时必须同时给出目录修订号。 */
export const MessageSendParams = z
  .object({
    subscriptionId,
    operationId,
    text: z.string().min(1),
    modelId: id.optional(),
    modelRevision: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(value.text).length <= REMOTE_LIMITS.textBytes,
    'TEXT_TOO_LARGE',
  )
  .refine(
    (value) => (value.modelId === undefined) === (value.modelRevision === undefined),
    'MODEL_SELECTION_INCOMPLETE',
  );
export const MessageSendResult = RemoteRunReceipt;

/** `operation.get`：网络中断后的结果确认；未知操作显式返回 UNKNOWN。 */
export const OperationGetParams = z.object({ subscriptionId, operationId }).strict();
export const OperationGetResult = z
  .object({
    status: z.enum(['accepted', 'unknown']),
    receipt: RemoteRunReceipt.optional(),
  })
  .strict();

/** `approval.reply`：只接受一次性决定，复用主机统一截止时间与结算点。 */
export const ApprovalReplyParams = z
  .object({
    subscriptionId,
    approvalId: z.uuid(),
    runId: z.string().min(1).max(256),
    choice: z.enum(['allow_once', 'deny_once']),
  })
  .strict();
export const ApprovalReplyResult = z.object({ settled: z.boolean() }).strict();

/** 事件负载：服务换代、工作区摘要变化、模型目录变化与会话增量。 */
export const ServiceInvalidatedEvent = z
  .object({
    hostInstanceId: z.string().max(256),
    controlEpoch: z.number().int().nonnegative(),
    reason: z.string().max(64),
  })
  .strict();

/** 目录变化独立于单项目摘要，空目录也能通知已连接设备刷新。 */
export const WorkspaceListChangedEvent = z
  .object({ revision: z.number().int().nonnegative() })
  .strict();

export const WorkspaceSummaryChangedEvent = z
  .object({ workspaceId, revision: z.number().int().nonnegative() })
  .strict();

export const ModelChangedEvent = z
  .object({ workspaceId, revision: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();

/**
 * 会话增量。
 * `event` 是主机已验收的展示事件；协议层只保证它是对象与水位单调，
 * 具体形状由两端共享的展示归约器负责，避免把宿主内部类型固化进网络契约。
 */
export const SessionEventPayload = z
  .object({
    sessionEpoch: z.number().int().nonnegative(),
    seq: z.number().int().nonnegative(),
    event: z.record(z.string(), z.unknown()),
  })
  .strict();

export const ApprovalRequestedEvent = z.object({ approval: RemoteApproval }).strict();

export const ApprovalClosedEvent = z
  .object({ approvalId: z.uuid(), reason: z.enum(['resolved', 'timeout', 'aborted']) })
  .strict();

export const RunChangedEvent = z.object({ receipt: RemoteRunReceipt }).strict();

/** 首版方法名；主机白名单与访问端能力协商共用这一份字面量。 */
export const REMOTE_METHODS = Object.freeze({
  workspaceList: 'workspace.list',
  modelList: 'model.list',
  sessionList: 'session.list',
  sessionAttach: 'session.attach',
  sessionDetach: 'session.detach',
  sessionHistory: 'session.history',
  messageSend: 'message.send',
  operationGet: 'operation.get',
  approvalReply: 'approval.reply',
} as const);
export type RemoteMethodName = (typeof REMOTE_METHODS)[keyof typeof REMOTE_METHODS];
