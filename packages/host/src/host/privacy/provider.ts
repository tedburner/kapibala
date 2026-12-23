import {
  type CanonicalMessage,
  type ContentBlock,
  type EventLogger,
  ModelError,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from '@kiturone/kapibala';
import { DEFAULT_PRIVACY_SCAN_TIMEOUT_MS, PrivacySessionVault } from './engine.js';
import type { PrivacyRedactionConfig } from './rules.js';
import { StreamingPutbackTransformer } from './stream-putback.js';

/** `PrivacyRedactingProvider` 构造选项。 */
export interface PrivacyRedactingProviderOptions {
  readonly inner: ModelProvider;
  readonly config: PrivacyRedactionConfig;
  readonly vault?: PrivacySessionVault;
  readonly logger?: EventLogger;
  readonly sessionId?: string;
  readonly scanTimeoutMs?: number;
}

/**
 * 发往模型前的本地透明隐私脱敏 Provider 装饰器。
 *
 * 设计取舍与安全边界：
 * - 在 `create(req)` 入口对 `systemPrompt`、`messages` 文本块及 `tool_result` 执行同步脱敏；
 * - 响应流中对 `text_delta`、`thinking_delta`、`tool_call_delta`、`tool_call_finish.input` 与 `finalContent` 无损回填；
 * - **Fail-Closed**：脱敏扫描抛出任何异常或超时均直接抛出不可重试 `ModelError(code: 'PRIVACY_REDACTION_FAILED')`，绝不降级明文发出。
 */
export class PrivacyRedactingProvider implements ModelProvider {
  readonly name: string;
  readonly binding?: ModelProvider['binding'];
  readonly credentialsReady?: boolean;
  readonly vault: PrivacySessionVault;
  private readonly inner: ModelProvider;
  private readonly config: PrivacyRedactionConfig;
  private readonly logger?: EventLogger;
  private readonly sessionId: string;
  private readonly scanTimeoutMs: number;

  constructor(options: PrivacyRedactingProviderOptions) {
    this.inner = options.inner;
    this.config = options.config;
    this.vault = options.vault ?? new PrivacySessionVault();
    this.logger = options.logger;
    this.sessionId = options.sessionId ?? 'unknown';
    this.scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_PRIVACY_SCAN_TIMEOUT_MS;
    this.name = options.inner.name;
    this.binding = options.inner.binding;
    this.credentialsReady = options.inner.credentialsReady;
  }

  assembleToolResults(
    results: Parameters<ModelProvider['assembleToolResults']>[0],
  ): CanonicalMessage[] {
    return this.inner.assembleToolResults(results);
  }

  async *create(req: ModelRequest): AsyncIterable<ModelEvent> {
    if (!this.config.enabled) {
      yield* this.inner.create(req);
      return;
    }

    let redactedRequest: ModelRequest;
    const totalHits = { total: 0, secrets: 0, pii: 0, custom: 0 };
    const requestDeadlineMs = Date.now() + this.scanTimeoutMs;

    // 隐私脱敏开启且未显式允许原图外发时，禁止任何原始图片块或附件直发外部视觉模型（Fail-Closed）。
    if (!this.config.allowRawImagesToVision) {
      const hasRawImages = req.messages.some((message) =>
        message.content.some(
          (block) =>
            block.type === 'image' ||
            (block.type === 'tool_result' &&
              Array.isArray(block.attachments) &&
              block.attachments.length > 0),
        ),
      );
      if (hasRawImages) {
        if (this.logger) {
          await this.logger.recordAudit({
            level: 'warn',
            event: 'privacy.blocked_fail_closed',
            domain: 'host.privacy',
            sessionId: this.sessionId,
            fields: {
              failClosedReason: 'privacy_blocks_raw_images',
              privacyEnabled: true,
            },
          });
        }
        throw new ModelError(
          '已开启本地隐私脱敏，默认禁止将原始图片直接发送给外部模型；请在隐私设置中显式开启「允许视觉模型接收原始图片」或将本地模型加入免脱敏白名单。',
          {
            code: 'PRIVACY_VISION_BLOCKED',
            stage: 'request',
            retryable: false,
          },
        );
      }
    }

    try {
      const redactSegment = (text: string): string => {
        const res = this.vault.redactText(text, this.config, this.scanTimeoutMs, requestDeadlineMs);
        totalHits.total += res.hits.total;
        totalHits.secrets += res.hits.secrets;
        totalHits.pii += res.hits.pii;
        totalHits.custom += res.hits.custom;
        return res.text;
      };

      const redactedSystemPrompt = req.systemPrompt
        ? redactSegment(req.systemPrompt)
        : req.systemPrompt;
      const redactedMessages: CanonicalMessage[] = req.messages.map((message) => ({
        ...message,
        content: message.content.map((block): ContentBlock => {
          if (block.type === 'text') {
            return { ...block, text: redactSegment(block.text) };
          }
          if (block.type === 'thinking') {
            // 带密码学签名的思考块（Anthropic/Gemini）在响应端已保持原样未回填，此处不改写以免验签失败；
            // 无签名思考块（如 DeepSeek reasoning_content 回放）必须重新脱敏防止明文泄漏。
            return block.signature ? block : { ...block, thinking: redactSegment(block.thinking) };
          }
          if (block.type === 'tool_result') {
            return { ...block, content: redactSegment(block.content) };
          }
          if (block.type === 'tool_use') {
            return {
              ...block,
              input: this.redactObject(block.input, redactSegment),
            };
          }
          return block;
        }),
      }));

      redactedRequest = {
        ...req,
        systemPrompt: redactedSystemPrompt,
        messages: redactedMessages,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (this.logger) {
        await this.logger.recordAudit({
          level: 'error',
          event: 'privacy.blocked_fail_closed',
          domain: 'host.privacy',
          sessionId: this.sessionId,
          fields: {
            failClosedReason: reason.slice(0, 120),
            privacyEnabled: true,
          },
        });
      }
      throw new ModelError(`本地隐私脱敏失败，已按 Fail-Closed 原则阻断本次模型请求：${reason}`, {
        code: 'PRIVACY_REDACTION_FAILED',
        stage: 'request',
        retryable: false,
      });
    }

    if (totalHits.total > 0 && this.logger) {
      await this.logger.recordAudit({
        level: 'info',
        event: 'privacy.redacted_summary',
        domain: 'host.privacy',
        sessionId: this.sessionId,
        fields: {
          redactionCount: totalHits.total,
          secretHits: totalHits.secrets,
          piiHits: totalHits.pii,
          customHits: totalHits.custom,
          privacyEnabled: true,
        },
      });
    }

    const textPutback = new StreamingPutbackTransformer(this.vault, false);
    const thinkingPutback = new StreamingPutbackTransformer(this.vault, false);
    const toolArgPutbacks = new Map<string, StreamingPutbackTransformer>();

    let sawMessageStop = false;
    for await (const event of this.inner.create(redactedRequest)) {
      if (event.type === 'text_delta') {
        const out = textPutback.push(event.text);
        if (out) yield { ...event, text: out };
        continue;
      }
      if (event.type === 'thinking_delta') {
        const out = thinkingPutback.push(event.thinking);
        if (out) yield { ...event, thinking: out };
        continue;
      }
      if (event.type === 'thinking_block_stop') {
        const rem = thinkingPutback.flush();
        if (rem) yield { type: 'thinking_delta', thinking: rem, blockId: event.blockId };
        yield event;
        continue;
      }
      if (event.type === 'tool_call_start') {
        // 工具调用开始前先刷出文本尾缓冲，避免半截占位符字符跨块乱序。
        const remText = textPutback.flush();
        if (remText) yield { type: 'text_delta', text: remText };
        yield event;
        continue;
      }
      if (event.type === 'tool_call_delta') {
        let transformer = toolArgPutbacks.get(event.id);
        if (!transformer) {
          transformer = new StreamingPutbackTransformer(this.vault, true);
          toolArgPutbacks.set(event.id, transformer);
        }
        const out = transformer.push(event.argumentChunk);
        if (out) yield { ...event, argumentChunk: out };
        continue;
      }
      if (event.type === 'tool_call_finish') {
        const transformer = toolArgPutbacks.get(event.id);
        if (transformer) {
          const rem = transformer.flush();
          if (rem) yield { type: 'tool_call_delta', id: event.id, argumentChunk: rem };
          toolArgPutbacks.delete(event.id);
        }
        yield {
          ...event,
          input: this.vault.unmaskValue(event.input),
        };
        continue;
      }
      if (event.type === 'message_stop') {
        sawMessageStop = true;
        const remText = textPutback.flush();
        if (remText) yield { type: 'text_delta', text: remText };
        const remThinking = thinkingPutback.flush();
        if (remThinking) yield { type: 'thinking_delta', thinking: remThinking };
        for (const [id, transformer] of toolArgPutbacks) {
          const rem = transformer.flush();
          if (rem) yield { type: 'tool_call_delta', id, argumentChunk: rem };
        }
        toolArgPutbacks.clear();
        const restoredFinalContent = event.finalContent?.map((block): ContentBlock => {
          if (block.type === 'text') {
            return { ...block, text: this.vault.unmaskText(block.text) };
          }
          if (block.type === 'thinking') {
            // 带 signature 的思考块不可篡改，避免多轮回传时触发上游签名校验失败。
            return block.signature
              ? block
              : { ...block, thinking: this.vault.unmaskText(block.thinking) };
          }
          if (block.type === 'tool_use') {
            return { ...block, input: this.vault.unmaskValue(block.input) };
          }
          return block;
        });
        yield {
          ...event,
          ...(restoredFinalContent ? { finalContent: restoredFinalContent } : {}),
        };
        continue;
      }
      yield event;
    }

    // 异常 EOF（未收到 message_stop）时补刷残余滑动缓冲，避免尾部字符静默丢失。
    if (!sawMessageStop) {
      const remText = textPutback.flush();
      if (remText) yield { type: 'text_delta', text: remText };
      const remThinking = thinkingPutback.flush();
      if (remThinking) yield { type: 'thinking_delta', thinking: remThinking };
      for (const [id, transformer] of toolArgPutbacks) {
        const rem = transformer.flush();
        if (rem) yield { type: 'tool_call_delta', id, argumentChunk: rem };
      }
      toolArgPutbacks.clear();
    }
  }

  private redactObject(
    obj: Record<string, unknown>,
    redactSegment: (text: string) => string,
  ): Record<string, unknown> {
    const redactAny = (val: unknown): unknown => {
      if (typeof val === 'string') return redactSegment(val);
      if (Array.isArray(val)) return val.map(redactAny);
      if (val && typeof val === 'object') {
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val)) {
          next[k] = redactAny(v);
        }
        return next;
      }
      return val;
    };
    return redactAny(obj) as Record<string, unknown>;
  }
}
