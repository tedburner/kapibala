import { createHash } from 'node:crypto';
import {
  type CanonicalMessage,
  type ContentBlock,
  type EventLogger,
  type ImageBlock,
  ModelError,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from '@kiturone/kapibala';
import type { PrivacyRedactionConfig } from '../privacy/rules.js';

/** 视觉桥默认图片转述提示词。 */
export const DEFAULT_VISION_BRIDGE_PROMPT =
  '请准确、详尽地描述这张图片的内容供无法看图的主模型推理。完整转录图中可见代码、报错、终端输出、UI 标签与数值；若是图表请说明类型与关键数据；不要猜测无法辨认的内容，不要附加寒暄。';

/** Vision Bridge（纯文本模型前置视觉桥）配置；关闭状态下允许 `modelId` 为空并合法保存。 */
export interface VisionBridgeConfig {
  readonly enabled: boolean;
  readonly modelId: string;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly promptTemplate?: string;
}

/** 校验并规范化视觉桥配置；关闭状态允许留空模型（防止用户关不掉视觉桥）。 */
export function sanitizeVisionBridgeConfig(input: Partial<VisionBridgeConfig>): VisionBridgeConfig {
  const enabled = input.enabled === true;
  const modelId = (input.modelId ?? '').trim();
  if (enabled && !modelId) {
    throw new Error('开启视觉桥时必须指定一个支持视觉的模型 ID。');
  }
  const rawConcurrency =
    typeof input.concurrency === 'number' && Number.isFinite(input.concurrency)
      ? input.concurrency
      : 2;
  const rawTimeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
      ? input.timeoutMs
      : 120_000;
  const concurrency = Math.max(1, Math.min(4, Math.trunc(rawConcurrency)));
  const timeoutMs = Math.max(5_000, Math.min(300_000, Math.trunc(rawTimeoutMs)));
  const promptTemplate =
    (input.promptTemplate ?? '').trim().slice(0, 4_000) || DEFAULT_VISION_BRIDGE_PROMPT;
  return { enabled, modelId, concurrency, timeoutMs, promptTemplate };
}

/** LRU 视觉转述缓存上限（纯文本摘要，单条 ≤ 8 KiB，总内存 ≤ 4 MiB）。 */
const MAX_VISION_CACHE_ENTRIES = 512;

/** `VisionBridgeProvider` 构造选项。 */
export interface VisionBridgeProviderOptions {
  readonly inner: ModelProvider;
  readonly config: VisionBridgeConfig;
  readonly targetSupportsVision: boolean;
  readonly targetModelId: string;
  readonly privacyConfig?: PrivacyRedactionConfig;
  readonly visionProviderUnredacted?: boolean;
  readonly logger?: EventLogger;
  readonly sessionId?: string;
  /** 创建视觉模型底层 Provider（绝不再包一层 VisionBridge，防递归死循环）。 */
  readonly createVisionProvider: () => ModelProvider;
}

/**
 * 纯文本模型前置视觉桥 Provider 装饰器。
 *
 * 设计取舍与安全边界：
 * - 位于 `PrivacyRedactingProvider` 之上：视觉模型转述出的文字会自动进入下一层隐私脱敏后再发给主模型；
 * - **隐私联动门禁**：当隐私脱敏已开启且 `allowRawImagesToVision !== true` 且视觉模型不在免脱敏白名单时，
 *   直接 Fail-Closed 阻断原始图片外发并记录 `vision_bridge.blocked_privacy` 审计事件；
 * - 按 `(blobSha256, promptDigest, visionModelId)` 做内存 LRU 缓存，避免多轮历史重发同一截图反复计费。
 */
export class VisionBridgeProvider implements ModelProvider {
  readonly name: string;
  readonly binding?: ModelProvider['binding'];
  readonly credentialsReady?: boolean;
  private readonly cache = new Map<string, string>();
  private sightRefused = false;

  constructor(private readonly options: VisionBridgeProviderOptions) {
    this.name = options.inner.name;
    this.binding = options.inner.binding;
    this.credentialsReady = options.inner.credentialsReady;
  }

  assembleToolResults(
    results: Parameters<ModelProvider['assembleToolResults']>[0],
  ): CanonicalMessage[] {
    return this.options.inner.assembleToolResults(results);
  }

  private hasImages(messages: readonly CanonicalMessage[]): boolean {
    for (const msg of messages) {
      for (const block of msg.content) {
        if (block.type === 'image') return true;
        if (block.type === 'tool_result' && block.attachments && block.attachments.length > 0) {
          return true;
        }
      }
    }
    return false;
  }

  private imageKey(image: ImageBlock): string {
    if (image.blobSha256) return image.blobSha256;
    return createHash('sha256')
      .update(`${image.mediaType}:${image.data ?? image.sourcePath ?? image.name ?? ''}`)
      .digest('hex');
  }

  private async describeImage(
    image: ImageBlock,
    req: ModelRequest,
    batchSignal?: AbortSignal,
  ): Promise<{ text: string; cached: boolean }> {
    if (req.signal?.aborted || batchSignal?.aborted) {
      throw new DOMException('视觉转述已取消', 'AbortError');
    }
    const prompt = this.options.config.promptTemplate || DEFAULT_VISION_BRIDGE_PROMPT;
    const promptDigest = createHash('sha256').update(prompt).digest('hex').slice(0, 12);
    const cacheKey = `${this.imageKey(image)}:${promptDigest}:${this.options.config.modelId}`;
    const hit = this.cache.get(cacheKey);
    if (hit !== undefined) {
      // LRU 刷新
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, hit);
      return { text: hit, cached: true };
    }

    const visionProvider = this.options.createVisionProvider();
    const controller = new AbortController();
    const timeoutMs = this.options.config.timeoutMs ?? 120_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    req.signal?.addEventListener('abort', onParentAbort, { once: true });
    batchSignal?.addEventListener('abort', onParentAbort, { once: true });
    if (req.signal?.aborted || batchSignal?.aborted) {
      controller.abort();
    }

    let streamed = '';
    let finalText: string | undefined;
    try {
      for await (const event of visionProvider.create({
        systemPrompt: '你是一个精确的图片转述引擎，只描述图片中的客观事实与文字，不回答其他问题。',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: prompt }, image],
            timestamp: Date.now(),
          },
        ],
        tools: [],
        signal: controller.signal,
        supportsVision: true,
        resolveImageBlob: req.resolveImageBlob,
      })) {
        if (event.type === 'text_delta') streamed += event.text;
        else if (event.type === 'message_stop' && event.finalContent) {
          const flattened = event.finalContent
            .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('');
          if (flattened.trim()) finalText = flattened;
        }
      }
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onParentAbort);
      batchSignal?.removeEventListener('abort', onParentAbort);
    }

    const described = ((finalText ?? streamed).trim() || '（视觉模型未返回有效描述）').slice(
      0,
      8_192,
    );
    if (this.cache.size >= MAX_VISION_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(cacheKey, described);
    return { text: described, cached: false };
  }

  private async rewriteRequestImages(req: ModelRequest): Promise<ModelRequest> {
    // 隐私联动门禁：开启隐私脱敏且未显式允许原图发给外部视觉模型时 Fail-Closed
    if (
      this.options.privacyConfig?.enabled &&
      !this.options.privacyConfig.allowRawImagesToVision &&
      !this.options.visionProviderUnredacted
    ) {
      if (this.options.logger) {
        await this.options.logger.recordAudit({
          level: 'warn',
          event: 'vision_bridge.blocked_privacy',
          domain: 'core.media',
          sessionId: this.options.sessionId ?? 'unknown',
          fields: {
            reason: 'privacy_blocks_raw_image_to_vision',
          },
        });
      }
      throw new ModelError(
        '已开启本地隐私脱敏，默认禁止将原始图片发送给外部视觉桥模型；请在隐私设置中显式开启「允许视觉桥发送原始图片」或将视觉模型加入免脱敏白名单。',
        { code: 'PRIVACY_VISION_BLOCKED', stage: 'request', retryable: false },
      );
    }

    // 收集全部待转述图片去重
    const uniqueImages = new Map<string, ImageBlock>();
    for (const msg of req.messages) {
      for (const block of msg.content) {
        if (block.type === 'image') uniqueImages.set(this.imageKey(block), block);
        else if (block.type === 'tool_result' && block.attachments) {
          for (const att of block.attachments) uniqueImages.set(this.imageKey(att), att);
        }
      }
    }

    const descriptions = new Map<string, string>();
    const queue = [...uniqueImages.values()];
    const concurrency = Math.max(1, Math.min(4, this.options.config.concurrency ?? 2));
    const batchController = new AbortController();
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length > 0) {
        if (batchController.signal.aborted || req.signal?.aborted) {
          throw new DOMException('视觉转述已取消', 'AbortError');
        }
        const img = queue.shift()!;
        const key = this.imageKey(img);
        const startedAt = Date.now();
        try {
          const { text, cached } = await this.describeImage(img, req, batchController.signal);
          descriptions.set(key, text);
          if (this.options.logger) {
            await this.options.logger.recordAudit({
              level: 'info',
              event: 'vision_bridge.described',
              domain: 'core.media',
              sessionId: this.options.sessionId ?? 'unknown',
              fields: {
                durationMs: Date.now() - startedAt,
                status: cached ? 'cache_hit' : 'described',
              },
            });
          }
        } catch (err) {
          batchController.abort();
          throw err;
        }
      }
    });
    await Promise.all(workers);

    const rewrittenMessages: CanonicalMessage[] = req.messages.map((msg) => ({
      ...msg,
      content: msg.content.map((block): ContentBlock => {
        if (block.type === 'image') {
          const key = this.imageKey(block);
          const desc = descriptions.get(key) ?? '（图片转述缺失）';
          return {
            type: 'text',
            text: `<vision-description imageSha256="${key.slice(0, 12)}">\n${desc}\n</vision-description>`,
          };
        }
        if (block.type === 'tool_result' && block.attachments && block.attachments.length > 0) {
          const extra = block.attachments
            .map((att) => {
              const key = this.imageKey(att);
              return `<vision-description imageSha256="${key.slice(0, 12)}">\n${descriptions.get(key) ?? '（图片转述缺失）'}\n</vision-description>`;
            })
            .join('\n');
          return {
            ...block,
            content: `${block.content}\n${extra}`.trim(),
            attachments: undefined,
          };
        }
        return block;
      }),
    }));

    return {
      ...req,
      messages: rewrittenMessages,
      supportsVision: false,
    };
  }

  async *create(req: ModelRequest): AsyncIterable<ModelEvent> {
    const needBridge =
      this.options.config.enabled &&
      Boolean(this.options.config.modelId) &&
      (!this.options.targetSupportsVision || this.sightRefused) &&
      this.hasImages(req.messages);

    if (needBridge) {
      const rewritten = await this.rewriteRequestImages(req);
      yield* this.options.inner.create(rewritten);
      return;
    }

    try {
      yield* this.options.inner.create(req);
    } catch (error) {
      const msg = error instanceof Error ? error.message.toLowerCase() : '';
      const status = (error as { status?: number })?.status;
      if (
        !this.sightRefused &&
        this.options.config.enabled &&
        Boolean(this.options.config.modelId) &&
        this.hasImages(req.messages) &&
        status === 400 &&
        (msg.includes('image') || msg.includes('vision') || msg.includes('multimodal'))
      ) {
        // 运行期检测到目标模型实际拒图，降级记为 sightRefused 并立刻经视觉桥重试一次
        this.sightRefused = true;
        const rewritten = await this.rewriteRequestImages(req);
        yield* this.options.inner.create(rewritten);
        return;
      }
      throw error;
    }
  }
}
