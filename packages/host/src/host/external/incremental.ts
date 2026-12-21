import type { ExternalEvent } from './types.js';

/**
 * 外部代理源事件映射出的 Timeline 增量原语。
 *
 * 设计取舍：由四套驱动统一产出的 `ExternalEvent` 直接投影为增量，
 * 避免 Daemon 在流式输出期间反复构建全量 `ViewExternalSnapshot` 再求差；
 * 同时保持 `packages/host` 对 `packages/cli` 既有快照消费接口 100% 兼容。
 */
export interface ExternalIncrementalDelta {
  readonly sessionId: string;
  readonly turnId: string;
  readonly kind:
    | 'user_message'
    | 'assistant_delta'
    | 'thinking_delta'
    | 'tool_call'
    | 'approval_changed'
    | 'turn_settled'
    | 'system_notice';
  readonly messageId?: string;
  readonly blockId?: string;
  readonly toolCallId?: string;
  readonly text?: string;
  readonly payload?: Record<string, unknown>;
  readonly terminal?: boolean;
}

/**
 * 将单条 `ExternalEvent` 映射为 Timeline 增量原语；配置目录、计划列表等元数据事件返回 `null`
 * （由独立快照与修订通知保留，不混入 Timeline 正文流）。
 */
export function mapExternalEventToDelta(
  context: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly messageId: string;
  },
  event: ExternalEvent,
): ExternalIncrementalDelta | null {
  switch (event.type) {
    case 'user_delta':
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'user_message',
        messageId: `${context.messageId}:user`,
        blockId: 'user-text',
        text: event.text,
      };
    case 'text_delta':
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'assistant_delta',
        messageId: context.messageId,
        blockId: 'assistant-text',
        text: event.text,
      };
    case 'thought_delta':
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'thinking_delta',
        messageId: context.messageId,
        blockId: 'assistant-thinking',
        text: event.text,
      };
    case 'tool_upsert': {
      const terminal = event.tool.status !== 'running';
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'tool_call',
        toolCallId: event.tool.callId,
        terminal,
        payload: {
          name: event.tool.name,
          status: event.tool.status,
          ...(event.tool.invocation ? { invocation: event.tool.invocation } : {}),
        },
      };
    }
    case 'approval_requested':
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'approval_changed',
        payload: {
          status: 'requested',
          requestId: event.requestId,
          toolCallId: event.toolCallId,
          toolTitle: event.toolTitle,
        },
      };
    case 'approval_cancelled':
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'approval_changed',
        payload: {
          status: 'cancelled',
          requestId: event.requestId,
        },
      };
    case 'diagnostic':
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'system_notice',
        text: event.text,
        payload: { level: event.level },
      };
    case 'closed':
      return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        kind: 'system_notice',
        text: 'external_process_closed',
        payload: {
          code: event.code,
          signal: event.signal,
        },
      };
    case 'plan_updated':
    case 'config_updated':
      return null;
  }
}

/** 构造外部代理回合结算增量事件，触发 Timeline Coalescer 立即刷出残余缓冲。 */
export function makeTurnSettledDelta(
  sessionId: string,
  turnId: string,
  status: 'completed' | 'aborted' | 'failed',
): ExternalIncrementalDelta {
  return { sessionId, turnId, kind: 'turn_settled', terminal: true, payload: { status } };
}

/** 对外部代理增量事件正文与结构化载荷做字段级脱敏，保留非敏感元数据字段。 */
export function sanitizeExternalDelta(
  delta: ExternalIncrementalDelta,
  redact: (text: string) => string,
): ExternalIncrementalDelta {
  let payload: Record<string, unknown> | undefined;
  if (delta.payload) {
    payload = {};
    for (const [k, v] of Object.entries(delta.payload)) {
      if (typeof v === 'string') payload[k] = redact(v);
      else if (typeof v === 'number' || typeof v === 'boolean' || v === null) payload[k] = v;
    }
  }
  return {
    ...delta,
    ...(delta.text !== undefined ? { text: redact(delta.text) } : {}),
    ...(payload ? { payload } : {}),
  };
}
