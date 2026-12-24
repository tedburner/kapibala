import type {
  CanonicalMessage,
  EventLogger,
  ModelProfile,
  ModelProvider,
  Usage,
} from '@kiturone/kapibala';
import { createModelBinding } from '../model-bindings.js';
import { resolveEffectiveApiKey } from '../model-bindings.js';
import { type UserSettings, detectProviderFamily } from '../settings.js';

/** `/advisor` 命令行参数解析结果。 */
export interface ParsedAdvisorInput {
  readonly question: string;
  readonly modelId?: string;
  readonly externalHarnessId?: string;
  readonly keep: boolean;
  readonly flagError?: string;
}

/** `/advisor` 单次只读顾问执行入参。 */
export interface RunAdvisorOptions {
  readonly settings: UserSettings;
  readonly currentProfile: ModelProfile;
  readonly messages: readonly CanonicalMessage[];
  readonly question: string;
  readonly requestedModelId?: string;
  readonly homeDir?: string;
  readonly signal?: AbortSignal;
  readonly logger?: EventLogger;
  readonly sessionId?: string;
  readonly keep?: boolean;
  /** 允许单测注入自定义 Provider 构造器以避开真实网络请求。 */
  readonly createProvider?: (profile: ModelProfile) => ModelProvider;
}

/** `/advisor` 执行结果；包含所选顾问模型、是否为异构厂商及结构化二意见正文。 */
export interface AdvisorResult {
  readonly advice: string;
  readonly modelId: string;
  readonly providerFamily: string;
  readonly crossVendor: boolean;
  readonly usage?: Usage;
  readonly durationMs: number;
}

/** 顾问模式强制只读约束尾注；无论走单次补全还是 `--keep` 委派会话均须附带。 */
export const ADVISOR_NO_EDITS_SUFFIX =
  '仅限分析与评审：严禁编辑、创建或删除任何文件，严禁直接写盘或执行变更性命令。请直接给出结论、权衡与可执行建议。';

/**
 * 解析 `/advisor [--model <id>] [--keep] <question>` 原始参数。
 *
 * 边界：未知标志归入问题正文不静默吞掉；`--model` 缺值时返回结构化 `flagError` 供命令层拦截。
 */
export function parseAdvisorInput(raw: string): ParsedAdvisorInput {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const words: string[] = [];
  let modelId: string | undefined;
  let externalHarnessId: string | undefined;
  let keep = false;
  let flagError: string | undefined;

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '--keep') {
      keep = true;
      continue;
    }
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
      const value = token.slice('--model='.length).trim();
      if (!value) flagError = '选项 --model 需要指定模型 ID';
      else modelId = value;
      continue;
    }
    words.push(token);
  }

  return {
    question: words.join(' ').trim(),
    modelId,
    externalHarnessId,
    keep,
    flagError,
  };
}

/**
 * 为 `/advisor` 选择最合适的顾问模型：
 * 1. 用户显式指定 `requestedModelId` 时严格按 ID 匹配，找不到直接抛错不静默回退；
 * 2. 未指定时优先挑选「已配置可用密钥、未禁用且与当前主模型不同厂商」的 Profile，以提供异构视角的二意见；
 * 3. 若无异构厂商可用，回退到当前主模型。
 */
export function pickAdvisorProfile(
  settings: UserSettings,
  currentProfile: ModelProfile,
  requestedModelId?: string,
  homeDir?: string,
): { profile: ModelProfile; crossVendor: boolean } {
  const currentFamily = detectProviderFamily(currentProfile);
  if (requestedModelId) {
    const exact = settings.profiles.find((profile) => profile.id === requestedModelId);
    if (!exact) {
      throw new Error(`未找到顾问模型 '${requestedModelId}'，请先用 /model 检查已配置模型。`);
    }
    return {
      profile: exact,
      crossVendor: detectProviderFamily(exact) !== currentFamily,
    };
  }

  const candidates = settings.profiles.filter(
    (profile) =>
      profile.disabled !== true &&
      profile.id !== currentProfile.id &&
      Boolean(resolveEffectiveApiKey(profile, settings, homeDir)),
  );
  const crossVendorCandidate = candidates.find(
    (profile) => detectProviderFamily(profile) !== currentFamily,
  );
  if (crossVendorCandidate) {
    return { profile: crossVendorCandidate, crossVendor: true };
  }
  return { profile: currentProfile, crossVendor: false };
}

/** 从近期会话消息抽取紧凑文本摘要，控制顾问输入预算不爆窗。 */
function summarizeRecentContext(messages: readonly CanonicalMessage[], maxChars = 6_000): string {
  const lines: string[] = [];
  let remaining = maxChars;
  const recent = messages.slice(-12);
  for (const message of recent) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = message.content
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join('\n');
    if (!text) continue;
    const label = message.role === 'user' ? 'User' : 'Assistant';
    const snippet = text.length > 800 ? `${text.slice(0, 800)}…` : text;
    const line = `[${label}] ${snippet}`;
    if (line.length > remaining) break;
    lines.push(line);
    remaining -= line.length + 1;
  }
  return lines.join('\n\n');
}

/**
 * 组装自包含的只读顾问简报；既供单次 `/advisor` 补全使用，也供 `--keep` 委派会话作为首轮任务输入。
 */
export function buildAdvisorBriefing(
  question: string,
  messages: readonly CanonicalMessage[],
): string {
  const contextSnippet = summarizeRecentContext(messages);
  const sections = [
    '## 评审问题',
    question.trim(),
    ...(contextSnippet ? ['## 当前会话近期上下文', contextSnippet] : []),
    '## 输出要求',
    '- 直接给出判断与推荐方向，指出最脆弱假设与关键权衡。',
    `- ${ADVISOR_NO_EDITS_SUFFIX}`,
  ];
  return sections.join('\n\n');
}

/**
 * 执行一次只读 `/advisor` 二意见分析。
 *
 * 失败边界：所选顾问模型无可用密钥时立即抛出明确错误；审计事件只记录模型 ID 与耗时，不落盘提问正文。
 */
export async function runAdvisor(options: RunAdvisorOptions): Promise<AdvisorResult> {
  const question = options.question.trim();
  if (!question) {
    throw new Error('请提供需要顾问评审的问题，用法: /advisor [--model <id>] [--keep] <问题>');
  }
  const { profile, crossVendor } = pickAdvisorProfile(
    options.settings,
    options.currentProfile,
    options.requestedModelId,
    options.homeDir,
  );
  const provider = options.createProvider
    ? options.createProvider(profile)
    : createModelBinding(profile, options.settings, {
        homeDir: options.homeDir,
        sessionId: options.sessionId,
        logger: options.logger,
      }).provider;

  const startedAt = Date.now();
  const briefing = buildAdvisorBriefing(question, options.messages);

  if (options.logger) {
    await options.logger.recordAudit({
      level: 'info',
      event: 'collaboration.advisor_started',
      domain: 'host.collaboration',
      sessionId: options.sessionId ?? 'unknown',
      fields: {
        collabKind: 'advisor',
        modelId: options.currentProfile.id,
        targetModelId: profile.id,
        keepSession: options.keep === true,
      },
    });
  }

  let streamed = '';
  let finalText: string | undefined;
  let usage: Usage | undefined;

  for await (const event of provider.create({
    systemPrompt: `你是一名严格只读的架构与代码评审顾问。${ADVISOR_NO_EDITS_SUFFIX}`,
    messages: [{ role: 'user', content: [{ type: 'text', text: briefing }], timestamp: startedAt }],
    tools: [],
    signal: options.signal,
    supportsVision: profile.supportsVision === true,
  })) {
    if (event.type === 'text_delta') {
      streamed += event.text;
    } else if (event.type === 'message_stop') {
      usage = event.usage;
      if (event.finalContent && event.finalContent.length > 0) {
        const flattened = event.finalContent
          .filter(
            (block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text',
          )
          .map((block) => block.text)
          .join('');
        if (flattened.trim()) finalText = flattened;
      }
    }
  }

  return {
    advice: (finalText ?? streamed).trim() || '（顾问模型未返回文本建议。）',
    modelId: profile.id,
    providerFamily: detectProviderFamily(profile),
    crossVendor,
    usage,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}
