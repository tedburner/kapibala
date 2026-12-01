import {
  formatImageTextPlaceholder,
  resolveImageBlockBase64,
} from '../../capabilities/media/image.js';
import { AbortError, ContextOverflowError, ModelError } from '../../errors/index.js';
import type {
  CanonicalMessage,
  ImageBlobResolver,
  ImageBlock,
  ModelEvent,
  ModelRequest,
  ToolResultBlock,
  Usage,
} from '../../types/index.js';
import { type ModelProvider, assembleCanonicalToolResults } from '../index.js';
import type { ChatCapabilities } from '../router.js';
import {
  isContextOverflow,
  openModelResponse,
  parseToolArguments,
  safeTransportCode,
} from '../transport/http.js';
import { parseSSEFrames } from '../transport/sse.js';

/** Chat 端点配置；能力覆盖只改变请求字段和完成边界，不改变协议身份。 */
export interface OpenAIProviderOptions {
  baseURL: string;
  apiKey: string;
  modelName: string;
  supportsThinking?: boolean;
  /** 模型是否声明支持视觉输入；缺省允许按请求级 `supportsVision` 决定。 */
  supportsVision?: boolean;
  /** 回传 assistant 思考历史；默认仅为 DeepSeek 官方端点启用，自建兼容网关可显式开启。 */
  replayReasoningContent?: boolean;
  /** 显式端点能力；缺省保留 max_tokens、usage 和 temperature 请求基线，要求 DONE。 */
  chatCapabilities?: ChatCapabilities;
  /** 建立 HTTP 连接(收到响应头)的超时毫秒数；仅约束建连阶段，不限制流式读取总时长 */
  connectTimeoutMs?: number;
  /** SSE 分块读取最大空闲等待毫秒数；缺省 90 秒。 */
  streamIdleTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;

/** 协议结构错误统一失败；不回显原始参数或私有响应内容。 */
function invalidResponse(message: string): ModelError {
  return new ModelError(message, {
    code: 'MODEL_INVALID_RESPONSE',
    stage: 'stream',
    retryable: false,
  });
}

interface WireToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | WireContentPart[] | null;
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: WireToolCall[];
}

/** 将 canonical 历史投影为 Chat 请求，在完整终态和全部工具验证后交付可执行结果。 */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly name = 'openai-compatible';
  readonly baseURL: string;
  readonly apiKey: string;
  /** 未提供凭据时由 Session 在记录用户消息前拒绝请求。 */
  get credentialsReady(): boolean {
    return Boolean(this.apiKey.trim());
  }
  readonly modelName: string;
  readonly supportsThinking: boolean;
  readonly supportsVision?: boolean;
  readonly replayReasoningContent: boolean;
  readonly connectTimeoutMs: number;
  readonly streamIdleTimeoutMs?: number;
  readonly chatCapabilities: Readonly<ChatCapabilities>;

  /** 暴露实际请求目标供原子绑定校验，不包含凭据。 */
  get binding() {
    return {
      protocol: 'openai-compatible' as const,
      baseURL: this.baseURL,
      modelName: this.modelName,
    };
  }

  /**
   * 初始化 Chat 协议适配；显式端点能力优先，思考回传独立于模型 supportsThinking 标签。
   * @param options 请求目标、凭据和能力配置；缺省只有 DeepSeek 官方端点回传可见思考。
   */
  constructor(options: OpenAIProviderOptions) {
    this.baseURL = options.baseURL.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.modelName = options.modelName;
    this.supportsThinking = options.supportsThinking ?? false;
    this.supportsVision = options.supportsVision;
    this.chatCapabilities = Object.freeze({ ...options.chatCapabilities });
    this.replayReasoningContent =
      this.chatCapabilities.replayReasoningContent ??
      options.replayReasoningContent ??
      new URL(this.baseURL).hostname === 'api.deepseek.com';
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs;
  }

  /**
   * 发送 Chat 流式请求；默认同时要求合法 finish_reason 和 DONE，只有显式例外允许完整 EOF。
   * 全部工具的 ID、名称和对象参数在任何完成事件之前校验；截断、过滤或中断不交付工具。
   * @param req canonical 历史、工具、预算与取消信号；能力覆盖来自端点配置。
   * @returns 文本、可见思考和工具增量，完整响应最后产生 message_stop。
   * @throws ModelError 响应缺少合法终态、工具身份或完整对象参数时失败，不自动重放请求。
   */
  async *create(req: ModelRequest): AsyncIterable<ModelEvent> {
    const url = `${this.baseURL}/chat/completions`;
    const visionEnabled = req.supportsVision ?? this.supportsVision ?? true;
    const wireMessages = await this.translateMessagesToWire(
      req.messages,
      req.systemPrompt,
      visionEnabled,
      req.resolveImageBlob,
    );

    const wireTools =
      req.tools && req.tools.length > 0
        ? req.tools.map((t) => ({
            type: 'function' as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }))
        : undefined;

    const payload: Record<string, unknown> = {
      model: this.modelName,
      messages: wireMessages,
      stream: true,
    };
    if (this.chatCapabilities.supportsStreamingUsage !== false)
      payload.stream_options = { include_usage: true };
    if (this.chatCapabilities.supportsTemperature !== false)
      payload.temperature = req.temperature ?? 0.7;

    if (wireTools) {
      payload.tools = wireTools;
    }
    if (req.maxTokens) {
      payload[this.chatCapabilities.maxTokensField ?? 'max_tokens'] = req.maxTokens;
    }

    const opened = await openModelResponse({
      protocol: 'openai-compatible',
      url,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      payload,
      signal: req.signal,
      connectTimeoutMs: this.connectTimeoutMs,
      preserveErrorMessage: true,
    });

    try {
      // 状态机收集分片 tool_calls
      const pendingToolCalls = new Map<
        number,
        {
          id: string;
          name: string;
          argumentChunks: string[];
          emittedChunks: number;
          started: boolean;
        }
      >();
      let usage: Usage | undefined;
      let finishReason: string | undefined;
      let streamDone = false;
      const requestStartTime = Date.now();
      let ttftMs: number | undefined;

      for await (const frame of parseSSEFrames(opened.response.body!, {
        idleTimeoutMs: req.streamIdleTimeoutMs ?? this.streamIdleTimeoutMs,
        signal: req.signal,
      })) {
        if (req.signal?.aborted) throw new AbortError();
        const chunk = frame.data;
        if (chunk.trim() === '[DONE]') {
          streamDone = true;
          break;
        }
        if (!chunk) continue;

        let json: any;
        try {
          json = JSON.parse(chunk);
        } catch {
          throw new ModelError('Model response contained invalid JSON', {
            code: 'MODEL_INVALID_RESPONSE',
            stage: 'stream',
            retryable: false,
          });
        }
        if (!json || typeof json !== 'object' || Array.isArray(json))
          throw new ModelError('Model response contained an invalid event', {
            code: 'MODEL_INVALID_RESPONSE',
            stage: 'stream',
            retryable: false,
          });

        const wireError = json.error ?? (frame.event === 'error' ? json : undefined);
        if (wireError) {
          const message =
            typeof wireError.message === 'string' ? wireError.message : 'Model API stream error';
          const details = [wireError.type, wireError.code]
            .filter(
              (value) =>
                (typeof value === 'string' && value.length > 0) || typeof value === 'number',
            )
            .map((value) => String(value))
            .join(', ');
          const options = {
            providerCode:
              typeof wireError.code === 'string' || typeof wireError.code === 'number'
                ? String(wireError.code)
                : undefined,
            providerType: typeof wireError.type === 'string' ? wireError.type : undefined,
            providerMessage: typeof wireError.message === 'string' ? wireError.message : undefined,
            stage: 'stream' as const,
          };
          if (isContextOverflow(wireError))
            throw new ContextOverflowError(undefined, { ...options, message });
          throw new ModelError(details ? `${message} (${details})` : message, options);
        }

        if (json.usage) {
          usage = {
            promptTokens: json.usage.prompt_tokens ?? 0,
            completionTokens: json.usage.completion_tokens ?? 0,
            totalTokens: json.usage.total_tokens ?? 0,
          };
          const cached =
            json.usage.prompt_tokens_details?.cached_tokens ?? json.usage.prompt_cache_hit_tokens;
          if (Number.isSafeInteger(cached) && cached >= 0) usage.cachedPromptTokens = cached;
          const cacheCreation =
            json.usage.prompt_tokens_details?.cache_creation_tokens ??
            json.usage.cache_creation_input_tokens;
          if (Number.isSafeInteger(cacheCreation) && cacheCreation >= 0) {
            usage.cacheCreationTokens = cacheCreation;
          }
          const reasoning =
            json.usage.completion_tokens_details?.reasoning_tokens ?? json.usage.reasoning_tokens;
          if (Number.isSafeInteger(reasoning) && reasoning >= 0) {
            usage.reasoningTokens = reasoning;
          }
          const rawCost = json.usage.cost ?? json.usage.total_cost;
          if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0) {
            usage.reportedCostUsd = rawCost;
          }
        }

        const choice = json.choices?.[0];
        if (!choice) continue;
        if (finishReason !== undefined) {
          // 部分 OpenAI 兼容网关在终止帧之后还会补发一条只携带 usage 的空 choice
          //（delta 无内容、finish_reason 为 null，usage 已在上方解析）；标准 OpenAI 此处应为空数组。
          // 只放过这种纯元数据帧，真正带内容或新终止原因的尾部 choice 仍按协议违规处理。
          const trailing = choice.delta;
          const emptyTrailing =
            choice.finish_reason == null &&
            (!trailing ||
              (typeof trailing === 'object' &&
                !Array.isArray(trailing) &&
                !trailing.content &&
                !trailing.reasoning_content &&
                (!trailing.tool_calls || trailing.tool_calls.length === 0)));
          if (emptyTrailing) continue;
          throw invalidResponse('Model response contained a choice after its terminal state');
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          if (typeof choice.finish_reason !== 'string')
            throw invalidResponse('Model response contained an invalid finish reason');
          finishReason = choice.finish_reason;
        }

        const delta = choice.delta;
        if (!delta) continue;
        if (typeof delta !== 'object' || Array.isArray(delta))
          throw invalidResponse('Model response contained an invalid delta');
        if (delta.function_call)
          throw invalidResponse('Model response used an unsupported legacy function call');
        for (const field of ['content', 'reasoning_content'])
          if (delta[field] != null && typeof delta[field] !== 'string')
            throw invalidResponse('Model response contained an invalid text delta');
        if (delta.tool_calls != null && !Array.isArray(delta.tool_calls))
          throw invalidResponse('Model response contained invalid tool calls');

        if (
          (delta.content ||
            delta.reasoning_content ||
            (delta.tool_calls && delta.tool_calls.length > 0)) &&
          ttftMs === undefined
        ) {
          ttftMs = Date.now() - requestStartTime;
        }

        // 1. 普通文本增量
        if (delta.content) {
          yield { type: 'text_delta', text: delta.content };
        }

        // 2. 深度思考增量 (DeepSeek reasoning_content)
        if (delta.reasoning_content) {
          yield { type: 'thinking_delta', thinking: delta.reasoning_content };
        }

        // 3. 工具调用增量
        if (delta.tool_calls && Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            if (!tc || typeof tc !== 'object' || !Number.isSafeInteger(tc.index) || tc.index < 0)
              throw invalidResponse('Model response contained an invalid tool index');
            if (tc.type != null && tc.type !== 'function')
              throw invalidResponse('Model response contained an unsupported tool type');
            const index = tc.index;
            let entry = pendingToolCalls.get(index);
            if (!entry) {
              entry = {
                id: '',
                name: '',
                argumentChunks: [],
                emittedChunks: 0,
                started: false,
              };
              pendingToolCalls.set(index, entry);
            }
            for (const [field, value] of [
              ['id', tc.id],
              ['name', tc.function?.name],
            ] as const) {
              if (value === undefined || value === null) continue;
              if (
                typeof value !== 'string' ||
                !value.trim() ||
                (entry[field] && entry[field] !== value)
              )
                throw invalidResponse(
                  'Model response contained an invalid or changed tool identity',
                );
              entry[field] = value;
            }
            if (tc.function?.arguments !== undefined) {
              if (typeof tc.function.arguments !== 'string')
                throw invalidResponse('Model response contained an invalid tool argument delta');
              if (tc.function.arguments) entry.argumentChunks.push(tc.function.arguments);
            }
            if (entry.id && entry.name && !entry.started) {
              entry.started = true;
              yield { type: 'tool_call_start', id: entry.id, name: entry.name };
            }
            while (entry.started && entry.emittedChunks < entry.argumentChunks.length) {
              yield {
                type: 'tool_call_delta',
                id: entry.id,
                argumentChunk: entry.argumentChunks[entry.emittedChunks++],
              };
            }
          }
        }
      }

      if (req.signal?.aborted) throw new AbortError();
      if (!streamDone && this.chatCapabilities.requiresDone !== false)
        throw new ModelError('Model response stream ended without a completion marker', {
          code: 'MODEL_STREAM_INCOMPLETE',
          stage: 'stream',
        });
      if (finishReason === undefined)
        throw new ModelError('Model response stream ended without a completion marker', {
          // 已收到显式 [DONE] 却缺失 finish_reason 属于协议格式违规；requiresDone: false 下无 finish_reason 的裸 EOF 属断流。
          retryable: !streamDone,
          code: 'MODEL_STREAM_INCOMPLETE',
          stage: 'stream',
        });

      if (finishReason !== 'stop' && finishReason !== 'tool_calls' && finishReason !== 'length')
        throw invalidResponse('Model response contained an unsupported or filtered finish reason');
      // 截断语义与 Anthropic/Responses 一致：length 由 Loop 统一裁决——
      // 无工具的截断文本按最终回答交付，有工具的整批拒绝执行；本层不做提前收口。
      if (pendingToolCalls.size > 0 && !['tool_calls', 'length'].includes(finishReason))
        throw invalidResponse('Model response finish reason did not match its tool calls');
      if (pendingToolCalls.size === 0 && finishReason === 'tool_calls')
        throw invalidResponse('Model response finish reason did not match its tool calls');

      // 先验证整批工具，避免较早的合法调用在较晚的坏调用之前成为可执行结果。
      const ids = new Set<string>();
      const completedTools = [...pendingToolCalls.values()].map((tc) => {
        if (!tc.id || !tc.name || ids.has(tc.id))
          throw invalidResponse('Model response contained missing or duplicate tool identities');
        ids.add(tc.id);
        let parsedInput: Record<string, unknown>;
        try {
          parsedInput = parseToolArguments(tc.argumentChunks.join(''));
        } catch (err) {
          if (finishReason === 'length') {
            throw invalidResponse(
              'Model output reached maxTokens limit while generating tool arguments; increase maxOutputTokens in model settings',
            );
          }
          throw err;
        }
        return {
          type: 'tool_call_finish',
          id: tc.id,
          name: tc.name,
          input: parsedInput,
        } as const;
      });
      for (const tool of completedTools) yield tool;

      const durationMs = Date.now() - requestStartTime;
      yield { type: 'message_stop', usage, ttftMs, durationMs, finishReason };
    } catch (error) {
      if (req.signal?.aborted) {
        throw error instanceof AbortError ? error : new AbortError();
      }
      if (error instanceof ModelError || error instanceof AbortError) throw error;
      const transportCode = safeTransportCode(error);
      throw new ModelError(
        `Model response stream failed${transportCode ? ` (${transportCode})` : ''}`,
        {
          code: 'MODEL_STREAM_INTERRUPTED',
          transportCode,
          stage: 'stream',
        },
      );
    } finally {
      opened.close();
    }
  }

  /**
   * 将工具结果装配为 canonical tool 消息，wire 角色仅在下一请求投影时转换。
   * @param results 已完成的工具结果，保持调用 ID 与内容，不重放工具。
   * @returns 逐条克隆的 canonical tool 消息，允许消息级落盘。
   */
  assembleToolResults(results: ToolResultBlock[]): CanonicalMessage[] {
    return assembleCanonicalToolResults(results);
  }

  /**
   * 将历史投影为 Chat 消息；合并连续 user，剔除空 assistant，保持工具调用与结果身份。
   * 仅显式允许的端点回传可见思考；签名、脱敏思考和原生私有 Item 不适用于 Chat。
   * @param messages canonical 历史；只投影文本、可选可见思考和工具语义。
   * @param systemPrompt 可选全局提示词，去除首尾空白后作为首条 system。
   * @returns 与输入历史独立的 Chat wire 消息数组。
   */
  private async translateMessagesToWire(
    messages: CanonicalMessage[],
    systemPrompt?: string,
    visionEnabled = true,
    resolveImageBlob?: ImageBlobResolver,
  ): Promise<WireMessage[]> {
    const wire: WireMessage[] = [];
    let pendingToolImages: ImageBlock[] = [];

    const flushPendingToolImages = async (): Promise<void> => {
      if (!pendingToolImages.length) return;
      const images = pendingToolImages;
      pendingToolImages = [];
      const parts: WireContentPart[] = [
        { type: 'text', text: 'Attached image(s) from tool result(s):' },
      ];
      for (const img of images) {
        const data = await resolveImageBlockBase64(img, resolveImageBlob);
        if (data) {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mediaType};base64,${data}` },
          });
        } else {
          parts.push({
            type: 'text',
            text: formatImageTextPlaceholder(img, { reason: '图片缓存不可用' }),
          });
        }
      }
      wire.push({ role: 'user', content: parts });
    };

    if (systemPrompt?.trim()) {
      wire.push({ role: 'system', content: systemPrompt.trim() });
    }

    for (const msg of messages) {
      if (msg.role !== 'tool') {
        await flushPendingToolImages();
      }
      if (msg.role === 'system') {
        const text = msg.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
        if (text) wire.push({ role: 'system', content: text });
      } else if (msg.role === 'user') {
        const hasImages = msg.content.some((b) => b.type === 'image');
        if (!hasImages || !visionEnabled) {
          const textParts: string[] = [];
          for (const b of msg.content) {
            if (b.type === 'text') textParts.push(b.text);
            else if (b.type === 'image') {
              textParts.push(formatImageTextPlaceholder(b, { unsupportedVision: true }));
            }
          }
          const text = textParts.join('\n');
          const previous = wire[wire.length - 1];
          if (previous?.role === 'user' && typeof previous.content === 'string') {
            previous.content = [previous.content, text].filter(Boolean).join('\n\n');
          } else if (previous?.role === 'user' && Array.isArray(previous.content)) {
            if (text) previous.content.push({ type: 'text', text });
          } else {
            wire.push({ role: 'user', content: text });
          }
        } else {
          const parts: WireContentPart[] = [];
          for (const b of msg.content) {
            if (b.type === 'text') {
              if (b.text) parts.push({ type: 'text', text: b.text });
            } else if (b.type === 'image') {
              const data = await resolveImageBlockBase64(b, resolveImageBlob);
              if (data) {
                parts.push({
                  type: 'image_url',
                  image_url: { url: `data:${b.mediaType};base64,${data}` },
                });
              } else {
                parts.push({
                  type: 'text',
                  text: formatImageTextPlaceholder(b, { reason: '图片缓存不可用' }),
                });
              }
            }
          }
          const previous = wire[wire.length - 1];
          if (previous?.role === 'user') {
            const prevParts: WireContentPart[] = Array.isArray(previous.content)
              ? previous.content
              : previous.content
                ? [{ type: 'text', text: previous.content }]
                : [];
            previous.content = [...prevParts, ...parts];
          } else {
            wire.push({ role: 'user', content: parts });
          }
        }
      } else if (msg.role === 'assistant') {
        const text = msg.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n');

        const toolCalls: WireToolCall[] = [];
        for (const block of msg.content) {
          if (block.type === 'tool_use') {
            toolCalls.push({
              id: block.id,
              type: 'function',
              function: {
                name: block.name,
                arguments: JSON.stringify(block.input),
              },
            });
          }
        }

        // 失败轮次或中断可能留下空 assistant；不要把它发给要求严格消息序列的端点。
        if (!text && toolCalls.length === 0) continue;

        wire.push({
          role: 'assistant',
          content: text || (this.replayReasoningContent ? '' : null),
          ...(this.replayReasoningContent
            ? {
                reasoning_content: msg.content
                  .filter((block) => block.type === 'thinking')
                  .map((block) => block.thinking)
                  .join(''),
              }
            : {}),
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
        });
      } else if (msg.role === 'tool') {
        for (const block of msg.content) {
          if (block.type === 'tool_result') {
            if (block.attachments?.length) {
              if (!visionEnabled) {
                const degraded = [
                  block.content,
                  ...block.attachments.map((att) =>
                    formatImageTextPlaceholder(att, { unsupportedVision: true }),
                  ),
                ]
                  .filter(Boolean)
                  .join('\n');
                wire.push({
                  role: 'tool',
                  tool_call_id: block.toolUseId,
                  content: degraded,
                });
              } else {
                // 严格闭合整批纯文本 role: 'tool' 后再统一追加一条合成 role: 'user' 承载全部 image_url。
                wire.push({
                  role: 'tool',
                  tool_call_id: block.toolUseId,
                  content: block.content,
                });
                pendingToolImages.push(...block.attachments);
              }
            } else {
              wire.push({
                role: 'tool',
                tool_call_id: block.toolUseId,
                content: block.content,
              });
            }
          }
        }
      }
    }

    await flushPendingToolImages();
    return wire;
  }
}
