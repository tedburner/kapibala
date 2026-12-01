import { AbortError, ToolError } from '../../../errors/index.js';
import { createLogId } from '../../../extensibility/logging/index.js';
import type {
  QuestionAnswer,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  QuestionResolution,
} from '../../../types/index.js';
import { type ToolInputValidation, defineTool } from '../index.js';

/** 单次 `ask_question` 允许包含的最少与最多题目数，防止一次刷屏过多问题打断用户流。 */
export const MIN_QUESTION_COUNT = 1;
/** 单次 `ask_question` 题目数硬上限。 */
export const MAX_QUESTION_COUNT = 4;
/** 单道澄清题预设候选项最少数量（仅 1 个选项无选择意义）。 */
export const MIN_QUESTION_OPTIONS = 2;
/** 单道澄清题预设候选项上限（客户端另行固定追加「其他（自由输入）」入口）。 */
export const MAX_QUESTION_OPTIONS = 5;

const MAX_QUESTION_ID_LENGTH = 80;
const MAX_QUESTION_HEADER_LENGTH = 60;
const MAX_QUESTION_TEXT_LENGTH = 500;
const MAX_OPTION_LABEL_LENGTH = 120;
const MAX_OPTION_DESCRIPTION_LENGTH = 300;

/** 非交互环境（无 TTY、`-p` 单次调用、后台子代理或旧客户端）固定返回的结构化回退提示。 */
export const NON_INTERACTIVE_QUESTION_FALLBACK_MESSAGE =
  'Interactive user input is unavailable in this environment; state your reasonable default assumptions briefly and proceed.';

/** `ask_question` 工具的入参契约。 */
export type AskQuestionInput = {
  readonly questions: readonly QuestionItem[];
};

/** `ask_question` 工具返回给模型的结构化澄清结果。 */
export interface AskQuestionOutput {
  readonly status: 'answered' | 'skipped' | 'unavailable';
  readonly answers: Record<string, QuestionAnswer>;
  readonly message?: string;
  readonly summary?: string;
}

/**
 * 校验并规范化模型提交的提问数组；保证题目数量、唯一 ID 与每题选项数均落在受控边界内。
 *
 * 失败边界：结构缺失、ID 重复、选项越界或空白标签一律返回 `{ error }`，在进入挂起通道前拦截。
 */
export function normalizeAskQuestionInput(
  input: unknown,
): { questions: QuestionItem[] } | { error: string } {
  if (!input || typeof input !== 'object') {
    return { error: 'ask_question input must be an object' };
  }
  const rawQuestions = (input as { questions?: unknown }).questions;
  if (!Array.isArray(rawQuestions)) {
    return { error: 'questions must be an array' };
  }
  if (rawQuestions.length < MIN_QUESTION_COUNT || rawQuestions.length > MAX_QUESTION_COUNT) {
    return {
      error: `questions must contain between ${MIN_QUESTION_COUNT} and ${MAX_QUESTION_COUNT} items`,
    };
  }

  const seenIds = new Set<string>();
  const normalizedQuestions: QuestionItem[] = [];

  for (let qIndex = 0; qIndex < rawQuestions.length; qIndex++) {
    const rawQ = rawQuestions[qIndex];
    if (!rawQ || typeof rawQ !== 'object') {
      return { error: `question[${qIndex}] must be an object` };
    }
    const qRecord = rawQ as Record<string, unknown>;
    const id = typeof qRecord.id === 'string' ? qRecord.id.trim() : '';
    if (!id) {
      return { error: `question[${qIndex}].id must be a non-empty string` };
    }
    if (id.length > MAX_QUESTION_ID_LENGTH) {
      return {
        error: `question[${qIndex}].id exceeds maximum length of ${MAX_QUESTION_ID_LENGTH}`,
      };
    }
    if (seenIds.has(id)) {
      return { error: `Duplicate question id "${id}"` };
    }
    seenIds.add(id);

    const question = typeof qRecord.question === 'string' ? qRecord.question.trim() : '';
    if (!question) {
      return { error: `question "${id}" text must be a non-empty string` };
    }
    if (question.length > MAX_QUESTION_TEXT_LENGTH) {
      return {
        error: `question "${id}" text exceeds maximum length of ${MAX_QUESTION_TEXT_LENGTH}`,
      };
    }

    let header: string | undefined;
    if (qRecord.header !== undefined) {
      if (typeof qRecord.header !== 'string') {
        return { error: `question "${id}".header must be a string when provided` };
      }
      const trimmedHeader = qRecord.header.trim();
      if (trimmedHeader.length > MAX_QUESTION_HEADER_LENGTH) {
        return {
          error: `question "${id}".header exceeds maximum length of ${MAX_QUESTION_HEADER_LENGTH}`,
        };
      }
      if (trimmedHeader) {
        header = trimmedHeader;
      }
    }

    if (qRecord.multiSelect !== undefined && typeof qRecord.multiSelect !== 'boolean') {
      return { error: `question "${id}".multiSelect must be a boolean when provided` };
    }
    const multiSelect = qRecord.multiSelect === true;

    const rawOptions = qRecord.options;
    if (!Array.isArray(rawOptions)) {
      return { error: `question "${id}".options must be an array` };
    }
    if (rawOptions.length < MIN_QUESTION_OPTIONS || rawOptions.length > MAX_QUESTION_OPTIONS) {
      return {
        error: `question "${id}".options must contain between ${MIN_QUESTION_OPTIONS} and ${MAX_QUESTION_OPTIONS} items`,
      };
    }

    const seenLabels = new Set<string>();
    const normalizedOptions: QuestionOption[] = [];
    for (let oIndex = 0; oIndex < rawOptions.length; oIndex++) {
      const rawOpt = rawOptions[oIndex];
      if (!rawOpt || typeof rawOpt !== 'object') {
        return { error: `question "${id}".options[${oIndex}] must be an object` };
      }
      const optRecord = rawOpt as Record<string, unknown>;
      const label = typeof optRecord.label === 'string' ? optRecord.label.trim() : '';
      if (!label) {
        return { error: `question "${id}".options[${oIndex}].label must be a non-empty string` };
      }
      if (label.length > MAX_OPTION_LABEL_LENGTH) {
        return {
          error: `question "${id}".options[${oIndex}].label exceeds maximum length of ${MAX_OPTION_LABEL_LENGTH}`,
        };
      }
      if (seenLabels.has(label)) {
        return { error: `question "${id}" has duplicate option label "${label}"` };
      }
      seenLabels.add(label);

      let description: string | undefined;
      if (optRecord.description !== undefined) {
        if (typeof optRecord.description !== 'string') {
          return {
            error: `question "${id}".options[${oIndex}].description must be a string when provided`,
          };
        }
        const trimmedDesc = optRecord.description.trim();
        if (trimmedDesc.length > MAX_OPTION_DESCRIPTION_LENGTH) {
          return {
            error: `question "${id}".options[${oIndex}].description exceeds maximum length of ${MAX_OPTION_DESCRIPTION_LENGTH}`,
          };
        }
        if (trimmedDesc) {
          description = trimmedDesc;
        }
      }

      normalizedOptions.push({
        label,
        ...(description ? { description } : {}),
      });
    }

    normalizedQuestions.push({
      id,
      ...(header ? { header } : {}),
      question,
      ...(multiSelect ? { multiSelect: true } : {}),
      options: normalizedOptions,
    });
  }

  return { questions: normalizedQuestions };
}

/** 在绑定了 `AbortSignal` 的前提下等待挂起回调；即使回调内部遗漏监听也能在信号取消瞬间立即脱困。 */
async function awaitQuestionWithAbort(
  invoke: (request: QuestionRequest, signal?: AbortSignal) => Promise<QuestionResolution>,
  request: QuestionRequest,
  signal?: AbortSignal,
): Promise<QuestionResolution> {
  if (signal?.aborted) {
    throw new AbortError();
  }
  if (!signal) {
    return invoke(request, undefined);
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new AbortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });

  const pending = invoke(request, signal);
  pending.catch(() => {});
  try {
    return await Promise.race([pending, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/** 清洗并归一化客户端返回的答案表，丢弃未知题目键并整理可读摘要。 */
function formatAnsweredResolution(
  questions: readonly QuestionItem[],
  rawAnswers: Record<string, QuestionAnswer> | undefined,
): AskQuestionOutput {
  const answers: Record<string, QuestionAnswer> = {};
  const lines: string[] = [];

  for (const question of questions) {
    const raw = rawAnswers?.[question.id];
    const selectedLabels = Array.isArray(raw?.selectedLabels)
      ? raw.selectedLabels
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
    const customText =
      typeof raw?.customText === 'string' && raw.customText.trim()
        ? raw.customText.trim()
        : undefined;

    answers[question.id] = {
      selectedLabels: question.multiSelect ? selectedLabels : selectedLabels.slice(0, 1),
      ...(customText ? { customText } : {}),
    };

    const parts: string[] = [];
    if (answers[question.id]!.selectedLabels.length > 0) {
      parts.push(answers[question.id]!.selectedLabels.join(', '));
    }
    if (customText) {
      parts.push(`补充说明: ${customText}`);
    }
    lines.push(
      `[${question.header ?? question.id}] ${question.question} -> ${parts.length > 0 ? parts.join(' | ') : '(未选择)'}`,
    );
  }

  return {
    status: 'answered',
    answers,
    summary: lines.join('\n'),
  };
}

/**
 * 结构化交互澄清工具 `ask_question`。
 *
 * 约束与设计取舍：
 * - 零文件、零进程、零网络副作用，不占用工作区写租约；
 * - 在 `Plan` / `Approval` / `Auto` / `FullAccess` 四种模式下均允许直接调用（除非显式 `deny` 规则禁用），
 *   使 `Plan` 模式澄清架构与需求分歧时无需刷屏开放式提问；
 * - `managesTimeout: true` 豁免通用 120s 工具超时，防止用户阅读选项时被误判卡死，取消信号仍即时中止；
 * - 无交互通道（如 CLI `-p`、SDK 无头调用、后台子代理或旧客户端未声明 `'question'` 能力）时绝不阻塞挂死，
 *   立即返回 `status: 'unavailable'` 结构化提示引导模型简要声明合理默认假设并继续推进。
 */
export const askQuestionTool = defineTool<AskQuestionInput, AskQuestionOutput>({
  name: 'ask_question',
  description:
    'Ask the user 1 to 4 concise multiple-choice clarification questions before making ambiguous architectural or implementation decisions. Each question provides 2 to 5 clear preset options (clients automatically add a free-text "Other" input and a "Skip" action). Safe and encouraged in Plan mode.',
  metadata: {
    source: 'builtin',
    permissions: [],
    readOnlyHint: true,
    managesTimeout: true,
  },
  parameters: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: MIN_QUESTION_COUNT,
        maxItems: MAX_QUESTION_COUNT,
        description: '1 to 4 structured clarification questions.',
        items: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              description: 'Unique identifier for this question within the request.',
            },
            header: {
              type: 'string',
              description: 'Optional short badge/header label (e.g. "鉴权方案", "Auth").',
            },
            question: {
              type: 'string',
              description: 'The clarification question text shown to the user.',
            },
            multiSelect: {
              type: 'boolean',
              description: 'Whether the user can select multiple preset options (default false).',
            },
            options: {
              type: 'array',
              minItems: MIN_QUESTION_OPTIONS,
              maxItems: MAX_QUESTION_OPTIONS,
              description:
                '2 to 5 concise preset choices. Do NOT add an "Other" option yourself; the UI provides free-text input automatically.',
              items: {
                type: 'object',
                properties: {
                  label: {
                    type: 'string',
                    description: 'Short option label.',
                  },
                  description: {
                    type: 'string',
                    description: 'Optional one-line explanation of tradeoffs or behavior.',
                  },
                },
                required: ['label'],
              },
            },
          },
          required: ['id', 'question', 'options'],
        },
      },
    },
    required: ['questions'],
  },
  validateInput(input): ToolInputValidation {
    const parsed = normalizeAskQuestionInput(input);
    if ('error' in parsed) {
      return { valid: false, message: parsed.error };
    }
    return { valid: true };
  },
  async execute(input, ctx): Promise<AskQuestionOutput> {
    if (ctx.signal?.aborted) {
      throw new AbortError();
    }
    const parsed = normalizeAskQuestionInput(input);
    if ('error' in parsed) {
      throw new ToolError(parsed.error);
    }
    if (!ctx.askQuestion) {
      return {
        status: 'unavailable',
        answers: {},
        message: NON_INTERACTIVE_QUESTION_FALLBACK_MESSAGE,
      };
    }

    const request: QuestionRequest = {
      requestId: createLogId(),
      questions: parsed.questions,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      ...(ctx.runId ? { runId: ctx.runId } : {}),
      ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
    };

    const resolution = await awaitQuestionWithAbort(ctx.askQuestion, request, ctx.signal);
    if (!resolution || resolution.status === 'unavailable') {
      return {
        status: 'unavailable',
        answers: {},
        message: NON_INTERACTIVE_QUESTION_FALLBACK_MESSAGE,
      };
    }
    if (resolution.status === 'skipped') {
      return {
        status: 'skipped',
        answers: {},
        message:
          'User skipped the questions and asked you to proceed using your own best judgment.',
      };
    }
    return formatAnsweredResolution(parsed.questions, resolution.answers);
  },
});
