import fs from 'node:fs';
import path from 'node:path';
import {
  type AgentSession,
  type EventLogger,
  type ModelPricing,
  type PricingCurrency,
  type SessionManager,
  type SessionRecord,
  UnicodeTokenEstimator,
  type Usage,
  calculateUsageCost,
  createContextBudget,
  estimateImageTokens,
  formatCurrencyLedger,
  formatImageTextPlaceholder,
  isPathInside,
  resolveContextWindow,
} from '@kiturone/kapibala';
import {
  VIEW_CONTEXT_CATEGORY_ORDER,
  type ViewContextBrowserItem,
  type ViewContextCategoryKey,
  type ViewContextCategorySummary,
  type ViewContextInspection,
  type ViewContextTrendPoint,
  type ViewFleetSubagentItem,
  type ViewImageAttachment,
  type ViewMessage,
} from '../../view-model/index.js';
import type { DelegationSessionSummary } from '../delegations.js';
import { redactText, sanitizeDisplayText } from '../redaction.js';
import { BUILTIN_PROFILES, detectProviderFamily } from '../settings.js';
import { sanitizeUntrustedOutput } from '../ui/text-safety.js';

const READ_TOOLS = new Set([
  'read_file',
  'glob',
  'grep',
  'web_fetch',
  'read_skill_resource',
  'list_skills',
]);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch', 'multi_edit']);

/**
 * 传入 `ContextInspector.inspectManagedSession` 的内存子代理任务快照子集。
 */
export interface SubagentUsageSnapshot {
  readonly agentId: string;
  readonly sessionId?: string;
  readonly description: string;
  readonly role: string;
  readonly mode: 'ephemeral' | 'detached';
  readonly status: string;
  readonly usage?: Usage;
  readonly costsByCurrency?: Partial<Record<PricingCurrency, number>>;
  readonly costAvailable?: boolean;
}

/**
 * `ContextInspector` 构造依赖；注入绑定 `core.context` 域的 `EventLogger` 以记录每次上下文探针执行指标。
 */
export interface ContextInspectorOptions {
  readonly eventLogger?: EventLogger;
}

/**
 * 受管本地会话上下文探针入参。
 */
export interface InspectManagedContextInput {
  readonly session: AgentSession;
  readonly projectRoot: string;
  readonly redact?: (text: string) => string;
  readonly subagentTasks?: readonly SubagentUsageSnapshot[];
  readonly delegations?: readonly DelegationSessionSummary[];
  readonly manager?: SessionManager;
  readonly resolvePricing?: (modelId: string) => ModelPricing | undefined;
}

function defaultResolvePricing(modelId: string): ModelPricing | undefined {
  return BUILTIN_PROFILES.find((item) => item.id === modelId)?.pricing;
}

function addCurrencyLedgers(
  target: Partial<Record<PricingCurrency, number>>,
  source: Partial<Record<PricingCurrency, number>> | undefined,
): void {
  if (!source) return;
  if (typeof source.CNY === 'number' && Number.isFinite(source.CNY)) {
    target.CNY = (target.CNY ?? 0) + source.CNY;
  }
  if (typeof source.USD === 'number' && Number.isFinite(source.USD)) {
    target.USD = (target.USD ?? 0) + source.USD;
  }
}

function safePreview(text: string, redact: (v: string) => string, maxChars = 480): string {
  const cleaned = redact(sanitizeUntrustedOutput(text)).trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

function safeInstructionLabel(sourcePath: string, projectRoot: string): string {
  try {
    if (isPathInside(projectRoot, sourcePath)) {
      const rel = path.relative(projectRoot, sourcePath).replaceAll('\\', '/');
      return rel || 'AGENTS.md';
    }
  } catch {
    /* 跨根或异常路径统一退回脱敏标签，严禁暴露宿主机绝对路径 */
  }
  return '全局 AGENTS.md';
}

/**
 * 无锁只读解析保留型委派子会话 JSONL 文件中的累计主任务 Token 与成本（用于进程重开后还原离线子会话账本）。
 */
function readDetachedSessionUsageFromDisk(
  sessionDir: string,
  sessionId: string,
  resolvePricing: (modelId: string) => ModelPricing | undefined,
): {
  tokens: number;
  costsByCurrency: Partial<Record<PricingCurrency, number>>;
  costAvailable: boolean;
} {
  const costsByCurrency: Partial<Record<PricingCurrency, number>> = {};
  let tokens = 0;
  let costAvailable = false;
  let unpricedSeen = false;
  try {
    const files = fs
      .readdirSync(sessionDir)
      .filter((name) => name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`);
    const targetFile = files[0];
    if (!targetFile) return { tokens: 0, costsByCurrency, costAvailable: false };
    const raw = fs.readFileSync(path.join(sessionDir, targetFile), 'utf-8');
    const seenAttempts = new Set<string>();
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const rec = JSON.parse(trimmed) as SessionRecord;
      if (rec.type !== 'usage' || rec.payload.role !== 'primary' || rec.payload.importedFromFork) {
        continue;
      }
      const attemptId = String(rec.payload.attemptId ?? '');
      if (!attemptId || seenAttempts.has(attemptId)) continue;
      seenAttempts.add(attemptId);
      const usage = rec.payload.usage as unknown as Usage | undefined;
      if (!usage || typeof usage.totalTokens !== 'number') continue;
      tokens += usage.totalTokens;
      const persistedMicros = rec.payload.costMicros;
      const persistedCurrency = rec.payload.currency;
      if (
        typeof persistedMicros === 'number' &&
        Number.isFinite(persistedMicros) &&
        (persistedCurrency === 'CNY' || persistedCurrency === 'USD')
      ) {
        costsByCurrency[persistedCurrency] =
          (costsByCurrency[persistedCurrency] ?? 0) + persistedMicros / 1_000_000;
        costAvailable = true;
      } else {
        const modelId = typeof rec.payload.modelId === 'string' ? rec.payload.modelId : '';
        const calc = calculateUsageCost(usage, modelId ? resolvePricing(modelId) : undefined);
        if (calc.available) {
          costsByCurrency[calc.currency] = (costsByCurrency[calc.currency] ?? 0) + calc.cost;
          costAvailable = true;
        } else if (usage.totalTokens > 0 || usage.promptTokens > 0 || usage.completionTokens > 0) {
          unpricedSeen = true;
        }
      }
    }
  } catch {
    /* 损坏或并发移动文件静默回退 0，不阻断父会话上下文检视 */
  }
  return { tokens, costsByCurrency, costAvailable: !unpricedSeen && costAvailable };
}

/**
 * 宿主按需上下文探针服务：生成 8 维 Token 构成、工具定义 Schema 排序表、趋势时间线、构成浏览器与父子编队账本。
 *
 * 前置约束与设计取舍：
 * - 仅在用户执行 `/context` 或切换到工作台「上下文」Tab 时按需运行，日常流式输出热路径零额外开销；
 * - 所有指令文件路径均相对 `projectRoot` 脱敏，所有预览文本均经 `redact` + `sanitizeUntrustedOutput` 过滤并截断；
 * - 每次完成探针采样均向 `core.context` 域写入 `context.inspected` 结构化事件以满足全栈可观测性门禁。
 */
export class ContextInspector {
  private readonly estimator = new UnicodeTokenEstimator();
  private readonly eventLogger?: EventLogger;

  constructor(options: ContextInspectorOptions = {}) {
    this.eventLogger = options.eventLogger;
  }

  private estimateTextTokens(text: string, modelHint?: string): number {
    if (!text) return 0;
    return this.estimator.estimate(
      { messages: [{ role: 'user', content: [{ type: 'text', text }] }] },
      modelHint,
    ).history;
  }

  /**
   * 采样受管本地 `AgentSession` 的完整上下文构成与父子编队账本。
   */
  async inspectManagedSession(input: InspectManagedContextInput): Promise<ViewContextInspection> {
    const redact = input.redact ?? ((text: string) => redactText(text, []));
    const resolvePricing = input.resolvePricing ?? defaultResolvePricing;
    const anatomy = await input.session.inspectContextAnatomy();
    const stats = input.session.getStats();
    const modelHint = `${anatomy.profile.id}:${anatomy.profile.modelName}`;
    const windowInfo = resolveContextWindow(anatomy.profile.contextWindow);
    const budget =
      anatomy.contextSnapshot?.budget ??
      createContextBudget(anatomy.profile.contextWindow, anatomy.profile.maxOutputTokens);

    const categoryTokens: Record<ViewContextCategoryKey, number> = {
      system: 0,
      tools: 0,
      injections: 0,
      skills: 0,
      user: 0,
      thinking: 0,
      assistant: 0,
      toolResults: 0,
    };
    const categoryCounts: Record<ViewContextCategoryKey, number> = {
      system: 0,
      tools: 0,
      injections: 0,
      skills: 0,
      user: 0,
      thinking: 0,
      assistant: 0,
      toolResults: 0,
    };

    const rawItems: Array<Omit<ViewContextBrowserItem, 'shareRatio'>> = [];
    let sequence = 0;
    const pushItem = (
      category: ViewContextCategoryKey,
      title: string,
      tokens: number,
      preview: string,
      extra?: {
        subtitle?: string;
        sourceTag?: string;
        pruned?: boolean;
        isNewInLatestTurn?: boolean;
        attachment?: ViewImageAttachment;
      },
    ) => {
      sequence += 1;
      categoryTokens[category] += tokens;
      categoryCounts[category] += 1;
      rawItems.push({
        id: `ctx-item-${sequence}`,
        sequence,
        category,
        title: sanitizeDisplayText(redact(title), 160) ?? title,
        ...(extra?.subtitle ? { subtitle: sanitizeDisplayText(redact(extra.subtitle), 160) } : {}),
        ...(extra?.sourceTag ? { sourceTag: redact(extra.sourceTag) } : {}),
        tokens,
        ...(extra?.pruned ? { pruned: true } : {}),
        ...(extra?.isNewInLatestTurn ? { isNewInLatestTurn: true } : {}),
        ...(extra?.attachment ? { attachment: extra.attachment } : {}),
        preview: safePreview(preview, redact),
      });
    };

    // 1. system: 基础系统提示词（L1 + L2 + L3 + 自定义指令）
    if (anatomy.baseSystemPrompt.trim()) {
      const sysTokens = this.estimator.estimate(
        { systemPrompt: anatomy.baseSystemPrompt, messages: [] },
        modelHint,
      ).system;
      pushItem('system', '基础系统提示词 (L1–L3)', sysTokens, anatomy.baseSystemPrompt, {
        sourceTag: 'system',
      });
    }

    // 2. tools: 逐个可见工具定义 Schema
    const toolSchemas = anatomy.visibleTools
      .map((tool) => {
        const tokens = this.estimator.estimate(
          {
            messages: [],
            tools: [
              {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            ],
          },
          modelHint,
        ).tools;
        const previewText = `${tool.description}\n${JSON.stringify(tool.parameters)}`;
        pushItem('tools', tool.name, tokens, previewText, {
          subtitle: tool.source,
          sourceTag: tool.source,
        });
        return {
          name: tool.name,
          source: tool.source,
          tokens,
          descriptionPreview: safePreview(tool.description, redact, 200),
        };
      })
      .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));

    // 3. skills (L2.5 目录段)
    if (anatomy.skillCatalogText.trim()) {
      const catalogTokens = this.estimateTextTokens(anatomy.skillCatalogText, modelHint);
      pushItem('skills', '可用技能摘要目录 (L2.5)', catalogTokens, anatomy.skillCatalogText, {
        sourceTag: 'catalog',
      });
    }

    // 4. injections (L4 AGENTS.md 指令文件)
    for (const src of anatomy.instructionSources) {
      const label = safeInstructionLabel(src.path, input.projectRoot);
      const tok = this.estimateTextTokens(src.content, modelHint);
      pushItem('injections', `指令文件 · ${label}`, tok, src.content, {
        sourceTag: 'AGENTS.md',
      });
    }

    // Determine latest interactionId to tag `isNewInLatestTurn`
    const latestRunId = [...anatomy.rawHistory]
      .reverse()
      .find((m) => Boolean(m.interactionId))?.interactionId;

    // 5–8. Projected conversation messages
    for (const msg of anatomy.projectedHistory) {
      const isNew = Boolean(latestRunId && msg.interactionId === latestRunId);
      if (msg.contextSummary) {
        const text = msg.content
          .map((b) => (b.type === 'text' ? b.text : ''))
          .filter(Boolean)
          .join('\n');
        const tok = this.estimateTextTokens(text, modelHint);
        pushItem('injections', '上下文压缩检查点摘要', tok, text, {
          subtitle: msg.contextSummary.checkpointId,
          sourceTag: 'checkpoint',
          isNewInLatestTurn: isNew,
        });
        continue;
      }

      if (msg.subagentSource || msg.watchSource) {
        const text = msg.content
          .map((b) => (b.type === 'text' ? b.text : ''))
          .filter(Boolean)
          .join('\n');
        const tok = this.estimateTextTokens(text, modelHint);
        const label = msg.subagentSource
          ? `子代理通知 · ${msg.subagentSource.role}`
          : `监视触发 · ${msg.watchSource?.kind ?? 'watch'}`;
        pushItem('injections', label, tok, text, {
          sourceTag: msg.subagentSource ? 'subagent' : 'watch',
          isNewInLatestTurn: isNew,
        });
        continue;
      }

      for (const block of msg.content) {
        if (block.type === 'text') {
          const tok = this.estimateTextTokens(block.text, modelHint);
          if (block.skillSource) {
            pushItem('skills', `技能正文 · ${block.skillSource.name}`, tok, block.text, {
              subtitle: block.skillSource.scope,
              sourceTag: `skill:${block.skillSource.name}`,
              isNewInLatestTurn: isNew,
            });
          } else if (block.referenceSource) {
            pushItem(
              'injections',
              `跨会话引用 · ${block.referenceSource.title ?? block.referenceSource.sessionId.slice(0, 8)}`,
              tok,
              block.text,
              {
                sourceTag: 'reference',
                isNewInLatestTurn: isNew,
              },
            );
          } else if (block.promptSource) {
            pushItem(
              'injections',
              `MCP Prompt · ${block.promptSource.server}/${block.promptSource.name}`,
              tok,
              block.text,
              {
                sourceTag: `mcp:${block.promptSource.server}`,
                isNewInLatestTurn: isNew,
              },
            );
          } else if (msg.role === 'user') {
            pushItem('user', '用户消息', tok, block.text, {
              isNewInLatestTurn: isNew,
            });
          } else if (msg.role === 'system') {
            pushItem('injections', '动态系统注入', tok, block.text, {
              sourceTag: 'hook',
              isNewInLatestTurn: isNew,
            });
          } else {
            pushItem('assistant', '模型回复', tok, block.text, {
              isNewInLatestTurn: isNew,
            });
          }
        } else if (block.type === 'thinking') {
          const tok = this.estimateTextTokens(block.thinking, modelHint);
          pushItem('thinking', '模型推理思考', tok, block.thinking || '[已签名推理块]', {
            isNewInLatestTurn: isNew,
          });
        } else if (block.type === 'redacted_thinking') {
          const tok = Math.max(4, Math.ceil(block.data.length / 8));
          pushItem('thinking', '加密推理块', tok, '[redacted_thinking]', {
            isNewInLatestTurn: isNew,
          });
        } else if (block.type === 'provider_state') {
          const summaryText = block.item.summary.map((s) => s.text).join('\n');
          const tok = Math.max(4, this.estimateTextTokens(summaryText, modelHint));
          pushItem('thinking', '推理摘要状态', tok, summaryText || '[reasoning_state]', {
            isNewInLatestTurn: isNew,
          });
        } else if (block.type === 'tool_use') {
          const serialized = `${block.name}(${JSON.stringify(block.input)})`;
          const tok = this.estimateTextTokens(serialized, modelHint);
          pushItem('assistant', `工具调用 · ${block.name}`, tok, serialized, {
            subtitle: block.source ?? 'builtin',
            sourceTag: block.source ?? 'builtin',
            isNewInLatestTurn: isNew,
          });
        } else if (block.type === 'image') {
          const tok = estimateImageTokens(block);
          const dims =
            block.width !== undefined && block.height !== undefined
              ? `${block.width}×${block.height}`
              : block.mediaType;
          const attachment: ViewImageAttachment | undefined = block.blobSha256
            ? {
                blobSha256: block.blobSha256,
                mediaType: block.mediaType,
                byteLength: block.byteLength,
                ...(block.width !== undefined ? { width: block.width } : {}),
                ...(block.height !== undefined ? { height: block.height } : {}),
                ...(block.name ? { name: safePreview(block.name, redact, 120) } : {}),
                ...(block.sourcePath
                  ? { sourcePath: safePreview(block.sourcePath, redact, 240) }
                  : {}),
              }
            : undefined;
          pushItem(
            'user',
            `图片附件 · ${block.name ?? 'image'}`,
            tok,
            formatImageTextPlaceholder(block),
            {
              subtitle: `${block.mediaType} · ${dims}`,
              sourceTag: 'image',
              isNewInLatestTurn: isNew,
              ...(attachment ? { attachment } : {}),
            },
          );
        } else if (block.type === 'tool_result') {
          const tok = this.estimateTextTokens(block.content, modelHint);
          if (block.skillSource) {
            pushItem('skills', `技能加载结果 · ${block.skillSource.name}`, tok, block.content, {
              sourceTag: `skill:${block.skillSource.name}`,
              isNewInLatestTurn: isNew,
            });
          } else {
            const isPruned = anatomy.prunedToolCalls.has(block.toolUseId);
            pushItem(
              'toolResults',
              isPruned ? '工具结果 [pruned]' : '工具结果',
              tok,
              block.content,
              {
                subtitle: block.toolUseId,
                sourceTag: isPruned ? 'pruned' : block.isError ? 'error' : 'result',
                pruned: isPruned,
                isNewInLatestTurn: isNew,
              },
            );
            if (block.attachments?.length) {
              for (const att of block.attachments) {
                const attTok = estimateImageTokens(att);
                const dims =
                  att.width !== undefined && att.height !== undefined
                    ? `${att.width}×${att.height}`
                    : att.mediaType;
                const attachment: ViewImageAttachment | undefined = att.blobSha256
                  ? {
                      blobSha256: att.blobSha256,
                      mediaType: att.mediaType,
                      byteLength: att.byteLength,
                      ...(att.width !== undefined ? { width: att.width } : {}),
                      ...(att.height !== undefined ? { height: att.height } : {}),
                      ...(att.name ? { name: safePreview(att.name, redact, 120) } : {}),
                      ...(att.sourcePath
                        ? { sourcePath: safePreview(att.sourcePath, redact, 240) }
                        : {}),
                    }
                  : undefined;
                pushItem(
                  'toolResults',
                  `工具图片 · ${att.name ?? 'image'}`,
                  attTok,
                  formatImageTextPlaceholder(att),
                  {
                    subtitle: `${att.mediaType} · ${dims}`,
                    sourceTag: 'image',
                    isNewInLatestTurn: isNew,
                    ...(attachment ? { attachment } : {}),
                  },
                );
              }
            }
          }
        }
      }
    }

    const estimatedTotal = VIEW_CONTEXT_CATEGORY_ORDER.reduce(
      (sum, key) => sum + categoryTokens[key],
      0,
    );
    const usedTokens =
      anatomy.contextSnapshot?.actualPromptTokens ??
      anatomy.contextSnapshot?.estimate.total ??
      estimatedTotal;
    const denominator = Math.max(1, estimatedTotal);
    const categories: ViewContextCategorySummary[] = VIEW_CONTEXT_CATEGORY_ORDER.map((key) => ({
      key,
      tokens: categoryTokens[key],
      ratio: estimatedTotal > 0 ? categoryTokens[key] / denominator : 0,
      itemCount: categoryCounts[key],
    }));

    const allBrowserItems: ViewContextBrowserItem[] = rawItems.map((item) => ({
      ...item,
      shareRatio: estimatedTotal > 0 ? item.tokens / denominator : 0,
    }));
    const browserItems = capBrowserItemsForWire(allBrowserItems);

    // IO & Event counters from rawHistory + records
    let fileReads = 0;
    let fileWrites = 0;
    let shellCommands = 0;
    let toolCallsCount = 0;
    let skillLoadCount = 0;
    let messageInjections = anatomy.instructionSources.length;

    for (const msg of anatomy.rawHistory) {
      if (msg.subagentSource || msg.watchSource) messageInjections += 1;
      for (const block of msg.content) {
        if (block.type === 'text') {
          if (block.skillSource) skillLoadCount += 1;
          if (block.referenceSource || block.promptSource) messageInjections += 1;
        } else if (block.type === 'tool_result' && block.skillSource) {
          skillLoadCount += 1;
        } else if (block.type === 'tool_use') {
          toolCallsCount += 1;
          if (READ_TOOLS.has(block.name)) fileReads += 1;
          else if (WRITE_TOOLS.has(block.name)) fileWrites += 1;
          else if (block.name === 'run_command') shellCommands += 1;
        }
      }
    }

    const userPrompts = anatomy.rawHistory.filter(
      (m) => m.role === 'user' && !m.contextSummary && !m.subagentSource && !m.watchSource,
    ).length;
    const modelReplyCount = anatomy.rawHistory.filter((m) => m.role === 'assistant').length;

    let compactions = 0;
    let prunes = 0;
    let modelSwitches = 0;
    let lastModelId: string | undefined;

    // Build stepTrends & turnTrends from persisted session records
    const stepTrends: ViewContextTrendPoint[] = [];
    const turnMap = new Map<
      string,
      {
        promptTokens: number;
        completionTokens: number;
        cachedTokens: number;
        flags: Set<'injection' | 'compaction' | 'prune' | 'modelSwitch'>;
      }
    >();
    let pendingFlags = new Set<'injection' | 'compaction' | 'prune' | 'modelSwitch'>();
    if (anatomy.instructionSources.length > 0) pendingFlags.add('injection');

    const seenRecordIds = new Set<string>();
    const seenUsageAttempts = new Set<string>();

    for (const rec of anatomy.records) {
      if (typeof rec.recordId === 'string' && rec.recordId) {
        if (seenRecordIds.has(rec.recordId)) continue;
        seenRecordIds.add(rec.recordId);
      }
      if (rec.type === 'checkpoint') {
        compactions += 1;
        pendingFlags.add('compaction');
      } else if (rec.type === 'context_pruned') {
        prunes += 1;
        pendingFlags.add('prune');
      } else if (rec.type === 'run_started') {
        const mId = typeof rec.payload.modelId === 'string' ? rec.payload.modelId : undefined;
        if (mId && lastModelId && mId !== lastModelId) {
          modelSwitches += 1;
          pendingFlags.add('modelSwitch');
        }
        if (mId) lastModelId = mId;
      } else if (
        rec.type === 'usage' &&
        rec.payload.role === 'primary' &&
        !rec.payload.importedFromFork
      ) {
        const rawAttemptId =
          typeof rec.payload.attemptId === 'string' ? rec.payload.attemptId.trim() : '';
        if (rawAttemptId) {
          if (seenUsageAttempts.has(rawAttemptId)) continue;
          seenUsageAttempts.add(rawAttemptId);
        }
        const u = rec.payload.usage as unknown as Usage | undefined;
        if (!u || typeof u.promptTokens !== 'number') continue;
        const mId = typeof rec.payload.modelId === 'string' ? rec.payload.modelId : undefined;
        if (mId && lastModelId && mId !== lastModelId) {
          modelSwitches += 1;
          pendingFlags.add('modelSwitch');
        }
        if (mId) lastModelId = mId;

        const prevPrompt = stepTrends.at(-1)?.promptTokens ?? 0;
        const stepIdx = stepTrends.length + 1;
        const flags = [...pendingFlags];
        pendingFlags = new Set();
        stepTrends.push({
          index: stepIdx,
          kind: 'step',
          label: `S${stepIdx}`,
          totalTokens: u.promptTokens,
          deltaTokens: u.promptTokens - prevPrompt,
          promptTokens: u.promptTokens,
          completionTokens: u.completionTokens ?? 0,
          cachedTokens: u.cachedPromptTokens ?? 0,
          flags,
        });

        const attemptId = rawAttemptId || `turn-${stepIdx}`;
        const runPrefix = attemptId.includes(':') ? attemptId.split(':')[0]! : attemptId;
        const existingTurn = turnMap.get(runPrefix);
        if (existingTurn) {
          existingTurn.promptTokens = u.promptTokens;
          existingTurn.completionTokens += u.completionTokens ?? 0;
          existingTurn.cachedTokens = u.cachedPromptTokens ?? existingTurn.cachedTokens;
          for (const f of flags) existingTurn.flags.add(f);
        } else {
          turnMap.set(runPrefix, {
            promptTokens: u.promptTokens,
            completionTokens: u.completionTokens ?? 0,
            cachedTokens: u.cachedPromptTokens ?? 0,
            flags: new Set(flags),
          });
        }
      }
    }

    const turnTrends: ViewContextTrendPoint[] = [];
    for (const [, entry] of turnMap) {
      const prevPrompt = turnTrends.at(-1)?.promptTokens ?? 0;
      const turnIdx = turnTrends.length + 1;
      turnTrends.push({
        index: turnIdx,
        kind: 'turn',
        label: `T${turnIdx}`,
        totalTokens: entry.promptTokens,
        deltaTokens: entry.promptTokens - prevPrompt,
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        cachedTokens: entry.cachedTokens,
        flags: [...entry.flags],
      });
    }

    // Fleet aggregation (currentAgent + live subagentTasks + retained detached delegations on disk)
    const parentPrompt = stats.totalTokens.promptTokens;
    const parentCached = stats.totalTokens.cachedPromptTokens ?? 0;
    const parentCacheCreate = stats.totalTokens.cacheCreationTokens ?? 0;
    const parentCachedRatio = parentPrompt > 0 ? Math.min(1, parentCached / parentPrompt) : 0;
    const parentCostAvailable = Boolean(stats.costAvailable);
    const parentCostFormatted = formatCurrencyLedger(stats.costsByCurrency, parentCostAvailable);

    const totalCostsByCurrency: Partial<Record<PricingCurrency, number>> = {};
    addCurrencyLedgers(totalCostsByCurrency, stats.costsByCurrency);
    let anyPricedMember = parentCostAvailable;
    let anyUnpricedMember = stats.totalTokens.totalTokens > 0 && !parentCostAvailable;

    const subagents: ViewFleetSubagentItem[] = [];
    const seenDetachedSessionIds = new Set<string>();

    for (const task of input.subagentTasks ?? []) {
      if (task.sessionId) seenDetachedSessionIds.add(task.sessionId);
      let tokens = task.usage?.totalTokens ?? 0;
      let taskCosts = task.costsByCurrency;
      let taskCostAvailable = Boolean(task.costAvailable);

      if (tokens === 0 && task.sessionId && input.manager) {
        const disk = readDetachedSessionUsageFromDisk(
          input.manager.directory,
          task.sessionId,
          resolvePricing,
        );
        tokens = disk.tokens;
        taskCosts = disk.costsByCurrency;
        taskCostAvailable = disk.costAvailable;
      }

      addCurrencyLedgers(totalCostsByCurrency, taskCosts);
      if (taskCostAvailable) anyPricedMember = true;
      if (tokens > 0 && !taskCostAvailable) anyUnpricedMember = true;

      subagents.push({
        agentId: task.agentId,
        ...(task.sessionId ? { sessionId: task.sessionId } : {}),
        label: sanitizeDisplayText(redact(task.description), 120) ?? task.agentId,
        role: task.role,
        kind: task.mode,
        status: task.status,
        tokens,
        costFormatted: formatCurrencyLedger(taskCosts, taskCostAvailable),
        ...(taskCosts && Object.keys(taskCosts).length > 0 ? { costsByCurrency: taskCosts } : {}),
      });
    }

    if (input.delegations && input.manager) {
      for (const del of input.delegations) {
        if (del.parentSessionId !== anatomy.conversationId) continue;
        if (seenDetachedSessionIds.has(del.sessionId)) continue;
        seenDetachedSessionIds.add(del.sessionId);
        const disk = readDetachedSessionUsageFromDisk(
          input.manager.directory,
          del.sessionId,
          resolvePricing,
        );
        addCurrencyLedgers(totalCostsByCurrency, disk.costsByCurrency);
        if (disk.costAvailable) anyPricedMember = true;
        if (disk.tokens > 0 && !disk.costAvailable) anyUnpricedMember = true;
        subagents.push({
          agentId: `detached:${del.sessionId}`,
          sessionId: del.sessionId,
          label: sanitizeDisplayText(redact(del.taskName || del.title), 120) ?? del.sessionId,
          role: 'delegate',
          kind: 'detached',
          status: del.archived ? 'archived' : 'completed',
          tokens: disk.tokens,
          costFormatted: formatCurrencyLedger(disk.costsByCurrency, disk.costAvailable),
          ...(Object.keys(disk.costsByCurrency).length > 0
            ? { costsByCurrency: disk.costsByCurrency }
            : {}),
        });
      }
    }

    const fleetCostAvailable = !anyUnpricedMember && anyPricedMember;

    const totalFleetTokens =
      stats.totalTokens.totalTokens + subagents.reduce((sum, s) => sum + s.tokens, 0);
    const hasTotalCosts = Object.keys(totalCostsByCurrency).length > 0;

    // Timing stats
    const waitDurationMs = stats.lastRunMetrics?.ttftMs ?? stats.lastMetrics?.ttftMs ?? 0;
    const thinkingDurationMs =
      stats.lastRunMetrics?.thinkingDurationMs ?? stats.lastMetrics?.thinkingDurationMs ?? 0;
    const rawModelDuration =
      stats.lastRunMetrics?.modelDurationMs ?? stats.lastMetrics?.modelDurationMs ?? 0;
    const generationDurationMs =
      stats.lastRunMetrics?.generationDurationMs ??
      stats.lastMetrics?.generationDurationMs ??
      Math.max(0, rawModelDuration - waitDurationMs - thinkingDurationMs);
    const toolDurationMs =
      stats.lastRunMetrics?.toolDurationMs ?? stats.lastMetrics?.toolDurationMs ?? 0;
    const totalDurationMs =
      waitDurationMs + thinkingDurationMs + generationDurationMs + toolDurationMs;
    const throughputTokPerSec =
      stats.lastRunMetrics?.outputTokensPerSecond ??
      stats.lastMetrics?.outputTokensPerSecond ??
      null;

    const stepCount =
      stepTrends.length > 0 ? stepTrends.length : Math.max(modelReplyCount, stats.totalTurns);

    if (this.eventLogger) {
      try {
        await this.eventLogger.record({
          level: 'info',
          domain: 'core.context',
          event: 'context.inspected',
          sessionId: anatomy.conversationId,
          fields: {
            count: browserItems.length,
            status: 'ok',
          },
        });
      } catch {
        /* 诊断日志写入异常不中断上下文探针返回 */
      }
    }

    return {
      sessionId: anatomy.conversationId,
      isExternal: false,
      modelId: anatomy.profile.id,
      modelLabel: anatomy.profile.name,
      providerFamily: detectProviderFamily(anatomy.profile),
      supportsVision: Boolean(anatomy.profile.supportsVision),
      contextWindowTokens: windowInfo.tokens,
      compactionThresholdTokens: budget.trigger,
      usedTokens,
      usageRatio: windowInfo.tokens > 0 ? Math.min(1, usedTokens / windowInfo.tokens) : 0,
      turnCount: Math.max(stats.totalTurns, userPrompts),
      stepCount,
      skillLoadCount,
      modelReplyCount,
      eventsSummary: {
        injections: messageInjections,
        compactions,
        prunes,
        modelSwitches,
      },
      ioSummary: {
        userPrompts,
        fileReads,
        fileWrites,
        shellCommands,
        toolCalls: toolCallsCount,
      },
      fleet: {
        currentAgent: {
          tokens: stats.totalTokens.totalTokens,
          promptTokens: parentPrompt,
          completionTokens: stats.totalTokens.completionTokens,
          cachedTokens: parentCached,
          cacheCreationTokens: parentCacheCreate,
          cachedRatio: parentCachedRatio,
          costFormatted: parentCostFormatted,
          ...(stats.costsByCurrency ? { costsByCurrency: stats.costsByCurrency } : {}),
          costAvailable: parentCostAvailable,
        },
        subagents,
        totalTokens: totalFleetTokens,
        totalCostFormatted: formatCurrencyLedger(
          hasTotalCosts ? totalCostsByCurrency : undefined,
          fleetCostAvailable,
        ),
        ...(hasTotalCosts ? { totalCostsByCurrency } : {}),
        costAvailable: fleetCostAvailable,
      },
      categories,
      toolSchemas,
      timing: {
        waitDurationMs,
        thinkingDurationMs,
        generationDurationMs,
        toolDurationMs,
        totalDurationMs,
        throughputTokPerSec,
      },
      stepTrends:
        stepTrends.length > MAX_WIRE_TREND_POINTS
          ? stepTrends.slice(-MAX_WIRE_TREND_POINTS)
          : stepTrends,
      turnTrends:
        turnTrends.length > MAX_WIRE_TREND_POINTS
          ? turnTrends.slice(-MAX_WIRE_TREND_POINTS)
          : turnTrends,
      browserItems,
    };
  }
}

const MAX_WIRE_BROWSER_ITEMS = 400;
const MAX_WIRE_BROWSER_BYTES = 480_000;
const MAX_WIRE_TREND_POINTS = 200;

/**
 * 约束 `context/inspect` 返回的 `browserItems` 序列化体积，确保整个响应帧安全低于 1 MiB Wire 上限。
 * 保留全部固定头部项（系统提示词、工具定义、动态注入、技能），剩余预算优先保留最新消息块；
 * 聚合统计（`categories`、`fleet`、`eventsSummary`、`ioSummary`）始终基于完整上下文计算不受截断影响。
 */
function capBrowserItemsForWire(
  items: readonly ViewContextBrowserItem[],
): ViewContextBrowserItem[] {
  if (items.length === 0) return [];
  const headerItems: ViewContextBrowserItem[] = [];
  const tailItems: ViewContextBrowserItem[] = [];
  for (const item of items) {
    if (
      item.category === 'system' ||
      item.category === 'tools' ||
      item.category === 'injections' ||
      item.category === 'skills'
    ) {
      headerItems.push(item);
    } else {
      tailItems.push(item);
    }
  }
  const keptHeaders: ViewContextBrowserItem[] = [];
  let bytes = 0;
  for (const item of headerItems) {
    if (keptHeaders.length >= MAX_WIRE_BROWSER_ITEMS) break;
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
    if (bytes + itemBytes > MAX_WIRE_BROWSER_BYTES && keptHeaders.length > 0) break;
    keptHeaders.push(item);
    bytes += itemBytes;
  }
  const keptTailReversed: ViewContextBrowserItem[] = [];
  const remainingSlots = MAX_WIRE_BROWSER_ITEMS - keptHeaders.length;
  for (let i = tailItems.length - 1; i >= 0 && keptTailReversed.length < remainingSlots; i--) {
    const item = tailItems[i]!;
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
    if (bytes + itemBytes > MAX_WIRE_BROWSER_BYTES && keptTailReversed.length > 0) break;
    keptTailReversed.push(item);
    bytes += itemBytes;
  }
  keptTailReversed.reverse();
  return [...keptHeaders, ...keptTailReversed];
}

/**
 * 为外部代理（ACP / 原生 CLI）会话构造优雅降级的 `ViewContextInspection` 视图。
 *
 * 约束：只聚合外部快照中已公开的消息、工具调用计数与轮次 `usage`，绝不伪造外部进程未公开的系统提示词或工具 Schema。
 */
export function inspectExternalSessionContext(input: {
  readonly sessionId: string;
  readonly harnessName: string;
  readonly modelLabel?: string | null;
  readonly messages: readonly ViewMessage[];
  readonly redact?: (text: string) => string;
}): ViewContextInspection {
  const redact = input.redact ?? ((text: string) => redactText(text, []));
  const estimator = new UnicodeTokenEstimator();
  const categoryTokens: Record<ViewContextCategoryKey, number> = {
    system: 0,
    tools: 0,
    injections: 0,
    skills: 0,
    user: 0,
    thinking: 0,
    assistant: 0,
    toolResults: 0,
  };
  const categoryCounts: Record<ViewContextCategoryKey, number> = {
    system: 0,
    tools: 0,
    injections: 0,
    skills: 0,
    user: 0,
    thinking: 0,
    assistant: 0,
    toolResults: 0,
  };

  let sequence = 0;
  const rawItems: Array<Omit<ViewContextBrowserItem, 'shareRatio'>> = [];
  let userPrompts = 0;
  let modelReplyCount = 0;
  let toolCalls = 0;
  let toolDurationMs = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let lastPromptTokens = 0;
  const turnTrends: ViewContextTrendPoint[] = [];

  for (const msg of input.messages) {
    if (msg.role === 'user') userPrompts += 1;
    if (msg.role === 'assistant') modelReplyCount += 1;
    if (msg.usage) {
      totalPromptTokens += msg.usage.promptTokens;
      totalCompletionTokens += msg.usage.completionTokens;
      totalTokens += msg.usage.totalTokens;
      const prev = lastPromptTokens;
      lastPromptTokens = msg.usage.promptTokens;
      const idx = turnTrends.length + 1;
      turnTrends.push({
        index: idx,
        kind: 'turn',
        label: `T${idx}`,
        totalTokens: msg.usage.promptTokens,
        deltaTokens: msg.usage.promptTokens - prev,
        promptTokens: msg.usage.promptTokens,
        completionTokens: msg.usage.completionTokens,
        cachedTokens: 0,
        flags: [],
      });
    }
    for (const block of msg.blocks) {
      const contentText = block.kind === 'tool' ? (block.tool?.result ?? block.text) : block.text;
      const tok = contentText
        ? estimator.estimate({
            messages: [{ role: 'user', content: [{ type: 'text', text: contentText }] }],
          }).history
        : 0;
      let cat: ViewContextCategoryKey = 'assistant';
      let title = '消息块';
      if (msg.role === 'user') {
        cat = 'user';
        title = '用户消息';
      } else if (block.kind === 'thinking') {
        cat = 'thinking';
        title = '外部代理想法';
      } else if (block.kind === 'tool') {
        toolCalls += 1;
        toolDurationMs += block.tool?.durationMs ?? 0;
        cat = 'toolResults';
        title = `外部工具 · ${block.tool?.displayName ?? block.tool?.name ?? 'tool'}`;
      } else {
        cat = 'assistant';
        title = '外部代理回复';
      }
      sequence += 1;
      categoryTokens[cat] += tok;
      categoryCounts[cat] += 1;
      rawItems.push({
        id: `ext-ctx-${sequence}`,
        sequence,
        category: cat,
        title: sanitizeDisplayText(redact(title), 160) ?? title,
        tokens: tok,
        preview: safePreview(block.tool?.result ?? block.text, redact),
      });
    }
  }

  const estimatedTotal = VIEW_CONTEXT_CATEGORY_ORDER.reduce((sum, k) => sum + categoryTokens[k], 0);
  const usedTokens = lastPromptTokens > 0 ? lastPromptTokens : estimatedTotal;
  const contextWindowTokens = 200_000;
  const denom = Math.max(1, estimatedTotal);

  return {
    sessionId: input.sessionId,
    isExternal: true,
    externalNote: `外部代理进程（${input.harnessName}）不公开内部系统提示词与工具 Schema 明细；此处仅展示已采集的对话块与轮次用量。`,
    modelId: input.modelLabel ?? input.harnessName,
    modelLabel: input.modelLabel ?? input.harnessName,
    providerFamily: 'external',
    supportsVision: false,
    contextWindowTokens,
    compactionThresholdTokens: Math.round(contextWindowTokens * 0.85),
    usedTokens,
    usageRatio: Math.min(1, usedTokens / contextWindowTokens),
    turnCount: userPrompts,
    stepCount: Math.max(modelReplyCount, turnTrends.length),
    skillLoadCount: 0,
    modelReplyCount,
    eventsSummary: {
      injections: 0,
      compactions: 0,
      prunes: 0,
      modelSwitches: 0,
    },
    ioSummary: {
      userPrompts,
      fileReads: 0,
      fileWrites: 0,
      shellCommands: 0,
      toolCalls,
    },
    fleet: {
      currentAgent: {
        tokens: totalTokens || estimatedTotal,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        cachedRatio: 0,
        costFormatted: '未配置单价',
        costAvailable: false,
      },
      subagents: [],
      totalTokens: totalTokens || estimatedTotal,
      totalCostFormatted: '未配置单价',
      costAvailable: false,
    },
    categories: VIEW_CONTEXT_CATEGORY_ORDER.map((key) => ({
      key,
      tokens: categoryTokens[key],
      ratio: estimatedTotal > 0 ? categoryTokens[key] / denom : 0,
      itemCount: categoryCounts[key],
    })),
    toolSchemas: [],
    timing: {
      waitDurationMs: 0,
      thinkingDurationMs: 0,
      generationDurationMs: 0,
      toolDurationMs,
      totalDurationMs: toolDurationMs,
      throughputTokPerSec: null,
    },
    stepTrends: (turnTrends.length > MAX_WIRE_TREND_POINTS
      ? turnTrends.slice(-MAX_WIRE_TREND_POINTS)
      : turnTrends
    ).map((pt) => ({ ...pt, kind: 'step' as const, label: `S${pt.index}` })),
    turnTrends:
      turnTrends.length > MAX_WIRE_TREND_POINTS
        ? turnTrends.slice(-MAX_WIRE_TREND_POINTS)
        : turnTrends,
    browserItems: capBrowserItemsForWire(
      rawItems.map((item) => ({
        ...item,
        shareRatio: estimatedTotal > 0 ? item.tokens / denom : 0,
      })),
    ),
  };
}
