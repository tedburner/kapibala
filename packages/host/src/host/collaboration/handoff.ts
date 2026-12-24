import type {
  CanonicalMessage,
  EventLogger,
  ModelProfile,
  ModelProvider,
} from '@kiturone/kapibala';

/** `/handoff` 命令行参数解析结果。 */
export interface ParsedHandoffInput {
  readonly note: string;
  readonly modelId?: string;
  readonly externalHarnessId?: string;
  readonly worktree: boolean;
  readonly branch?: string;
  readonly flagError?: string;
}

/** 8 段标准交接简报章节名；供模型生成提示词与确定性回退模板共用唯一真源。 */
export const HANDOFF_SECTION_TITLES = [
  'Task',
  'Context',
  'Relevant files',
  'Current state',
  'What was tried',
  'Decisions',
  'Acceptance criteria',
  'Constraints',
] as const;

/** 交接简报生成入参。 */
export interface GenerateHandoffOptions {
  readonly provider?: ModelProvider;
  readonly profile?: ModelProfile;
  readonly messages: readonly CanonicalMessage[];
  readonly note?: string;
  readonly sourceSessionId?: string;
  readonly worktree?: boolean;
  readonly signal?: AbortSignal;
  readonly logger?: EventLogger;
}

/** 交接简报生成结果；`usedFallback` 标记是否因无可用模型而采用确定性本地模板。 */
export interface HandoffBriefingResult {
  readonly briefing: string;
  readonly usedFallback: boolean;
  readonly durationMs: number;
}

/**
 * 解析 `/handoff [--model <id>] [--worktree[=<branch>]] [--branch <branch>] [补充说明]`。
 *
 * 边界：标志可出现在任意位置；缺值标志写入 `flagError` 由命令层拒绝执行。
 */
export function parseHandoffInput(raw: string): ParsedHandoffInput {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const words: string[] = [];
  let modelId: string | undefined;
  let externalHarnessId: string | undefined;
  let worktree = false;
  let branch: string | undefined;
  let flagError: string | undefined;

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '--external') {
      const next = tokens[index + 1];
      if (!next || next.startsWith('--')) {
        flagError = '选项 --external 需要指定外部代理 ID';
      } else {
        externalHarnessId = next;
        index++;
      }
      continue;
    }
    if (token.startsWith('--external=')) {
      const value = token.slice('--external='.length).trim();
      if (!value) flagError = '选项 --external 需要指定外部代理 ID';
      else externalHarnessId = value;
      continue;
    }
    if (token === '--worktree') {
      worktree = true;
      continue;
    }
    if (token.startsWith('--worktree=')) {
      worktree = true;
      const val = token.slice('--worktree='.length).trim();
      if (val) branch = val;
      continue;
    }
    if (token === '--branch') {
      const next = tokens[index + 1];
      if (!next || next.startsWith('--')) {
        flagError = '选项 --branch 需要提供分支名';
      } else {
        worktree = true;
        branch = next;
        index++;
      }
      continue;
    }
    if (token.startsWith('--branch=')) {
      const val = token.slice('--branch='.length).trim();
      if (!val) flagError = '选项 --branch 需要提供分支名';
      else {
        worktree = true;
        branch = val;
      }
      continue;
    }
    if (token === '--model') {
      const next = tokens[index + 1];
      if (!next || next.startsWith('--')) {
        flagError = '选项 --model 需要指定模型 ID';
      } else {
        modelId = next;
        index++;
      }
      continue;
    }
    if (token.startsWith('--model=')) {
      const val = token.slice('--model='.length).trim();
      if (!val) flagError = '选项 --model 需要指定模型 ID';
      else modelId = val;
      continue;
    }
    words.push(token);
  }

  return {
    note: words.join(' ').trim(),
    modelId,
    externalHarnessId,
    worktree,
    branch,
    flagError,
  };
}

/** 构造确定性本地交接简报（无模型可用或模型调用失败时的可靠降级）。 */
export function buildFallbackHandoffBriefing(
  messages: readonly CanonicalMessage[],
  note?: string,
): string {
  const userTexts = messages
    .filter((message) => message.role === 'user')
    .flatMap((message) =>
      message.content
        .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text.trim()),
    )
    .filter(Boolean);
  const assistantTexts = messages
    .filter((message) => message.role === 'assistant')
    .flatMap((message) =>
      message.content
        .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text.trim()),
    )
    .filter(Boolean);

  const primaryTask =
    note?.trim() || userTexts[userTexts.length - 1] || '继续当前会话中的未完成任务';
  const latestProgress = assistantTexts[assistantTexts.length - 1] || '暂无上一轮模型总结。';

  return [
    `## Task\n${primaryTask.slice(0, 800)}`,
    `## Context\n交接自既有会话（共 ${messages.length} 条历史消息）。`,
    '## Relevant files\n- 请在工作区内核对最近修改的文件与 Git 状态。',
    `## Current state\n${latestProgress.slice(0, 1200)}`,
    '## What was tried\n- 请结合上述当前状态确认已完成项，避免重复尝试。',
    '## Decisions\n- 沿用原会话已确认的设计边界与仓库规范。',
    '## Acceptance criteria\n- [ ] 完成上述目标并通过仓库验证门禁。',
    '## Constraints\n- 严禁擅自提交 Git 或破坏已有公共契约。',
  ].join('\n\n');
}

/**
 * 将当前会话提炼为 8 段自包含结构化交接简报（`/handoff`）。
 *
 * 设计取舍：
 * - 接收新会话的 Agent 零上下文启动，因此强制产出 8 段固定结构；
 * - 若未传入可用 Provider 或模型补全异常，自动降级为确定性本地模板，确保交接流永不卡死。
 */
export async function generateHandoffBriefing(
  options: GenerateHandoffOptions,
): Promise<HandoffBriefingResult> {
  const startedAt = Date.now();
  let briefing = '';
  let usedFallback = false;

  if (
    options.provider &&
    options.provider.credentialsReady !== false &&
    options.messages.length > 0
  ) {
    try {
      const digest = options.messages
        .slice(-16)
        .filter((message) => message.role === 'user' || message.role === 'assistant')
        .map((message) => {
          const text = message.content
            .filter(
              (block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text',
            )
            .map((block) => block.text.trim())
            .filter(Boolean)
            .join('\n');
          return text ? `[${message.role}] ${text.slice(0, 1000)}` : '';
        })
        .filter(Boolean)
        .join('\n\n');

      const prompt = [
        '请将以下对话压缩为一份自包含的任务交接简报，供全新零上下文的 Agent 接力执行。',
        `必须严格包含以下 8 个二级标题：${HANDOFF_SECTION_TITLES.map((title) => `## ${title}`).join(' / ')}。`,
        options.note?.trim() ? `用户补充交接指示：${options.note.trim()}` : '',
        '对话记录：',
        digest.slice(0, 12_000),
      ]
        .filter(Boolean)
        .join('\n\n');

      let streamed = '';
      let finalText: string | undefined;
      for await (const event of options.provider.create({
        systemPrompt: '你是精确的工程交接文档生成器，只输出 8 段 Markdown 简报，不附加寒暄。',
        messages: [
          { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: startedAt },
        ],
        tools: [],
        signal: options.signal,
      })) {
        if (event.type === 'text_delta') streamed += event.text;
        else if (event.type === 'message_stop' && event.finalContent) {
          const flattened = event.finalContent
            .filter(
              (block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text',
            )
            .map((block) => block.text)
            .join('');
          if (flattened.trim()) finalText = flattened;
        }
      }
      briefing = (finalText ?? streamed).trim();
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
      usedFallback = true;
    }
  }

  if (!briefing) {
    usedFallback = true;
    briefing = buildFallbackHandoffBriefing(options.messages, options.note);
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  if (options.logger) {
    await options.logger.recordAudit({
      level: 'info',
      event: 'collaboration.handoff_created',
      domain: 'host.collaboration',
      sessionId: options.sourceSessionId ?? 'unknown',
      fields: {
        collabKind: 'handoff',
        modelId: options.profile?.id ?? 'fallback',
        worktree: options.worktree === true,
        durationMs,
      },
    });
  }

  return { briefing, usedFallback, durationMs };
}
