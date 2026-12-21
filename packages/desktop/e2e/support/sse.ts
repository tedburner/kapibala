import type { ServerResponse } from 'node:http';

/**
 * 桌面 e2e 的 OpenAI 兼容 SSE 剧本桩。
 *
 * 设计取舍：各 spec 只描述「这一轮模型说什么、何时暂停」，协议帧格式
 * （`chat.completion.chunk`、`finish_reason`、`usage`、`[DONE]`）统一在此编码；
 * `check-desktop` 静态禁止 spec 内再手写这些字面量，新增用例被迫走本模块，
 * 便于中途状态断言与取消/断流剧本复用。
 *
 * 失败边界：连接已被客户端取消或响应已结束时，帧写入静默跳过而不是抛错，
 * 取消语义由调用方通过 `response.on('close')` 自行断言。`createSseGate()`
 * 产生的暂停不会因响应关闭自动释放，调用方必须在 `finally` 中 `open()`，
 * 否则夹具清理会被挂起的 handler 拖住。
 */

/** 一次工具调用在 `tool_calls` delta 中的最小描述。 */
export interface ChatToolCall {
  id: string;
  name: string;
  /** 结构化参数会被 JSON 序列化；字符串原样透传（用于精确控制编码）。 */
  arguments: string | Record<string, unknown>;
  /** 省略时按数组顺序编号。 */
  index?: number;
}

/** OpenAI 兼容 usage 负载，保留额外字段以覆盖缓存命中明细等场景。 */
export interface SseUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  [key: string]: unknown;
}

/** `chatChunk` 的可选帧字段。 */
export interface ChatChunkOptions {
  id?: string;
  finishReason?: string | null;
  usage?: SseUsage;
}

/** 写 SSE 响应头（200 + text/event-stream）；已写过头时跳过，不结束响应。 */
export function sseHead(response: ServerResponse): void {
  if (!response.headersSent) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  }
}

/** 写单条 `data:` 帧：对象按 JSON 编码，字符串原样写出（用于 `[DONE]`）。 */
export function sseWrite(response: ServerResponse, payload: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
}

/** 构造一帧 `chat.completion.chunk` 负载。 */
export function chatChunk(delta: Record<string, unknown>, options: ChatChunkOptions = {}) {
  return {
    id: options.id ?? 'fixture',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: options.finishReason ?? null }],
    ...(options.usage ? { usage: options.usage } : {}),
  };
}

/** 写一帧 `chat.completion.chunk`（不结束响应，可继续写后续帧或等待闸门）。 */
export function sseChunk(
  response: ServerResponse,
  delta: Record<string, unknown>,
  options: ChatChunkOptions = {},
): void {
  sseHead(response);
  sseWrite(response, chatChunk(delta, options));
}

/** 把工具调用列表编码为 `delta.tool_calls`。 */
export function toolCallsDelta(calls: readonly ChatToolCall[]): Record<string, unknown> {
  return {
    tool_calls: calls.map((call, index) => ({
      index: call.index ?? index,
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments:
          typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
      },
    })),
  };
}

/** 写 `[DONE]` 尾帧（不结束响应）。 */
export function sseDone(response: ServerResponse): void {
  sseWrite(response, '[DONE]');
}

/** 完整文本回复：content 帧 → stop 帧（可带 usage）→ `[DONE]` → end。 */
export function replyText(
  response: ServerResponse,
  text: string,
  options: { id?: string; usage?: SseUsage } = {},
): void {
  sseHead(response);
  sseWrite(response, chatChunk({ content: text }, { id: options.id }));
  sseWrite(response, chatChunk({}, { id: options.id, finishReason: 'stop', usage: options.usage }));
  sseDone(response);
  response.end();
}

/** 完整工具调用回复：tool_calls 帧 → 结束帧（可带 usage）→ `[DONE]` → end。 */
export function replyToolCalls(
  response: ServerResponse,
  calls: ChatToolCall | readonly ChatToolCall[],
  options: { id?: string; finishReason?: string | null; usage?: SseUsage } = {},
): void {
  const list = Array.isArray(calls) ? calls : [calls];
  sseHead(response);
  sseWrite(response, chatChunk(toolCallsDelta(list), { id: options.id }));
  sseWrite(
    response,
    chatChunk(
      {},
      {
        id: options.id,
        finishReason: options.finishReason === undefined ? 'tool_calls' : options.finishReason,
        usage: options.usage,
      },
    ),
  );
  sseDone(response);
  response.end();
}

/** 一次性放行闸门：在真实 SSE 流中途暂停，断言中间态后由用例放行。 */
export interface SseGate {
  /** 等待调用方放行。 */
  wait(): Promise<void>;
  /** 放行（幂等）。 */
  open(): void;
}

/** 创建一次性放行闸门；用于「先送半段、断言中途状态、再放行收尾」的剧本。 */
export function createSseGate(): SseGate {
  let settle: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let opened = false;
  return {
    wait: () => pending,
    open: () => {
      if (opened) return;
      opened = true;
      settle();
    },
  };
}
