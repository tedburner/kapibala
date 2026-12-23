import type {
  CanonicalMessage,
  EventLogger,
  ModelProfile,
  ModelProvider,
  ModelRequest,
  Usage,
} from '@kiturone/kapibala';

/** 旁路 Ask 注入的单轮无工具约束提示；避免模型承诺调用工具或误以为打断了主线程。 */
const SIDE_ASK_SYSTEM_REMINDER = `<side-question-reminder>
这是一次旁路单轮快速提问（/btw）。请严格遵守以下约束：
1. 你是独立的旁路只读实例，主会话不会被中断；不要提及“被打断”或“继续之前的工作”。
2. 本次没有任何可用工具，不能读文件、改文件或执行命令；只能基于当前对话上下文直接回答。
3. 严禁回复“让我检查一下/我来查一下”等承诺性语句；上下文中缺失的信息请直接说明。
4. 仅用简洁、直接的中文或与提问一致的语言作答。
</side-question-reminder>`;

/** 旁路 Ask 请求参数；严格沿用当前模型绑定与历史快照以最大化 Prompt Cache 命中。 */
export interface SideAskOptions {
  readonly provider: ModelProvider;
  readonly profile: ModelProfile;
  readonly messages: readonly CanonicalMessage[];
  readonly question: string;
  readonly systemPrompt?: string;
  readonly resolveImageBlob?: ModelRequest['resolveImageBlob'];
  readonly signal?: AbortSignal;
  readonly logger?: EventLogger;
  readonly sessionId?: string;
}

/** 旁路 Ask 响应结果；不写入主会话历史，仅用于临时浮层或命令输出展示。 */
export interface SideAskResult {
  readonly answer: string;
  readonly modelId: string;
  readonly usage?: Usage;
  readonly durationMs: number;
}

/**
 * 在不中断主会话、不污染主历史 JSONL 的前提下执行单轮无工具旁路问询（`/btw`）。
 *
 * 前置约束与设计取舍：
 * - 不覆写模型或思考配置，完整复用父会话历史前缀以命中服务端 Prompt Cache；
 * - 显式传入空工具表（`tools: []`），防止模型发出 tool_use；
 * - 响应抽取同时兼容流式 `text_delta` 与终态 `finalContent`，拍平全部 `text` 块，避免开启思考模式时仅拿到 `thinking` 块误判空回复。
 */
export async function runSideAsk(options: SideAskOptions): Promise<SideAskResult> {
  const question = options.question.trim();
  if (!question) {
    throw new Error('旁路提问内容不能为空，请使用 /btw <问题>。');
  }
  const startedAt = Date.now();
  const clonedHistory = options.messages.map((message) => structuredClone(message));
  // 若主会话正处于工具调用中途（尾部 assistant 含未配对的 tool_use），剥离悬空 tool_use 块以免上游模型接口报 HTTP 400
  const lastMsg = clonedHistory[clonedHistory.length - 1];
  if (lastMsg?.role === 'assistant' && lastMsg.content.some((block) => block.type === 'tool_use')) {
    const kept = lastMsg.content.filter((block) => block.type !== 'tool_use');
    if (kept.length > 0) {
      clonedHistory[clonedHistory.length - 1] = { ...lastMsg, content: kept };
    } else {
      clonedHistory.pop();
    }
  }
  const promptMessages: CanonicalMessage[] = [
    ...clonedHistory,
    {
      role: 'user',
      content: [{ type: 'text', text: `${SIDE_ASK_SYSTEM_REMINDER}\n\n${question}` }],
      timestamp: startedAt,
    },
  ];

  let streamedText = '';
  let finalText: string | undefined;
  let usage: Usage | undefined;

  for await (const event of options.provider.create({
    systemPrompt: options.systemPrompt,
    messages: promptMessages,
    tools: [],
    signal: options.signal,
    supportsVision: options.profile.supportsVision === true,
    ...(options.resolveImageBlob ? { resolveImageBlob: options.resolveImageBlob } : {}),
  })) {
    if (event.type === 'text_delta') {
      streamedText += event.text;
    } else if (event.type === 'message_stop') {
      usage = event.usage;
      if (event.finalContent && event.finalContent.length > 0) {
        const flattened = event.finalContent
          .filter(
            (block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text',
          )
          .map((block) => block.text)
          .join('');
        if (flattened.trim().length > 0) {
          finalText = flattened;
        }
      }
    }
  }

  const answer = (finalText ?? streamedText).trim();
  const durationMs = Math.max(0, Date.now() - startedAt);

  if (options.logger) {
    await options.logger.recordAudit({
      level: 'info',
      event: 'collaboration.side_ask',
      domain: 'host.collaboration',
      sessionId: options.sessionId ?? 'unknown',
      fields: {
        collabKind: 'side_ask',
        modelId: options.profile.id,
        durationMs,
        status: answer ? 'completed' : 'empty',
      },
    });
  }

  return {
    answer: answer || '（模型未返回可见文本回复，可能仅输出了思考过程或触发了空响应。）',
    modelId: options.profile.id,
    usage,
    durationMs,
  };
}
