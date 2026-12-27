import { buildLoopToolDefinitions } from '../../capabilities/security/plan-mode.js';
import type { ToolRegistry, ToolRegistrySnapshot } from '../../capabilities/tools/registry.js';
import {
  AbortError,
  ContextOverflowError,
  KapibalaError,
  ModelError,
  describeModelError,
} from '../../errors/index.js';
import {
  MAX_STOP_HOOK_CONTINUATIONS,
  clampHookAdditionalContext,
} from '../../extensibility/hooks/index.js';
import type { HookRegistry } from '../../extensibility/hooks/registry.js';
import type { EventLogger } from '../../extensibility/logging/index.js';
import type { ModelProfile, ModelProvider } from '../../models/index.js';
import { validateProtocolContent } from '../../models/protocol-state.js';
import {
  type ModelPricing,
  type PrimaryModelRole,
  calculateUsageCost,
} from '../../models/router.js';
import { createMessageId } from '../../types/identity.js';
import type {
  CanonicalMessage,
  ContentBlock,
  ImageBlobResolver,
  ModelRequest,
  ModelRetryOptions,
  RequestPreparation,
  SessionEvent,
  ToolDefinition,
  ToolResultBlock,
  ToolUseBlock,
  TurnMetrics,
  Usage,
} from '../../types/index.js';
import { stableSerialize } from '../../types/serialization.js';
import type { ToolExecutor } from '../executor/index.js';
import {
  assertAssistantMessageUntampered,
  assertHookToolDefinitionsIntact,
  restrictPlanRequest,
  snapshotAssistantIntegrity,
} from './hook-integrity.js';
import { buildSteerCanonicalMessage, sleepWithAbort } from './steer-helper.js';
import { assertToolCallsExecutable } from './tool-call-validation.js';
import type { AgentLoopOptions } from './types.js';

// 循环宿主配置在 ./types.js 定义；此处在包根保持原导出面不变。
export type { AgentLoopOptions, ModelRetryOptions } from './types.js';

/**
 * 主执行循环：按 turn 推进「模型请求 → 整批校验 → 工具调度 → 历史闭合」。
 * run 会就地追加传入的 history，assistant 与全部 tool_result 在同一同步临界段落入，
 * 消费方在任何对外事件后停止迭代都不会看到半闭合历史（设计文档 §4.3 / §4.4）。
 */
export class AgentLoop {
  private readonly interactionId?: string;
  private readonly modelId?: string;
  private readonly modelRole?: PrimaryModelRole;
  private readonly modelProfile?: Pick<ModelProfile, 'provider' | 'modelName' | 'supportsVision'>;
  private readonly resolveImageBlob?: ImageBlobResolver;
  private readonly pricing?: ModelPricing;
  private readonly projectHistory?: AgentLoopOptions['projectHistory'];
  private readonly prepareRequest?: RequestPreparation;
  private readonly estimateRequest?: AgentLoopOptions['estimateRequest'];
  private readonly projectionGeneration?: AgentLoopOptions['projectionGeneration'];
  /** 跨请求累计的溢出压缩失败次数；连续 3 次证明失败后停止自动重试。 */
  private overflowRecoveryFailures = 0;
  private readonly onUsage?: AgentLoopOptions['onUsage'];
  private readonly onToolBatchUpdate?: AgentLoopOptions['onToolBatchUpdate'];
  private readonly onFeedbackMessage?: AgentLoopOptions['onFeedbackMessage'];
  private readonly consumeSteerMessages?: AgentLoopOptions['consumeSteerMessages'];
  private readonly provider: ModelProvider;
  private readonly executor: ToolExecutor;
  private readonly tools: ToolRegistry | ToolRegistrySnapshot;
  private readonly hooks: HookRegistry;
  private readonly systemPrompt?: string;
  private readonly toolDefinitions?: readonly ToolDefinition[];
  private readonly maxSteps: number;
  private readonly maxConsecutiveErrors: number;
  private readonly signal?: AbortSignal;
  private readonly eventLogger?: EventLogger;
  private readonly sessionId?: string;
  private readonly runId?: string;
  private readonly planning: () => boolean;
  private readonly resolveRequestTools: (
    tools: readonly import('../../capabilities/tools/index.js').Tool[],
  ) => ToolDefinition[];
  private readonly retry?: ModelRetryOptions;

  constructor(options: AgentLoopOptions) {
    this.interactionId = options.interactionId;
    this.modelId = options.modelId;
    this.modelRole = options.modelRole;
    this.modelProfile = options.modelProfile;
    this.resolveImageBlob = options.resolveImageBlob;
    this.pricing = options.pricing;
    this.projectHistory = options.projectHistory;
    this.prepareRequest = options.prepareRequest;
    this.estimateRequest = options.estimateRequest;
    this.projectionGeneration = options.projectionGeneration;
    this.onUsage = options.onUsage;
    this.onToolBatchUpdate = options.onToolBatchUpdate;
    this.onFeedbackMessage = options.onFeedbackMessage;
    this.consumeSteerMessages = options.consumeSteerMessages;
    this.provider = options.provider;
    this.executor = options.executor;
    this.tools = options.tools;
    this.hooks = options.hooks;
    this.systemPrompt = options.systemPrompt;
    this.toolDefinitions = options.toolDefinitions;
    this.maxSteps = options.maxSteps ?? 60;
    this.maxConsecutiveErrors = options.maxConsecutiveErrors ?? 3;
    this.signal = options.signal;
    this.eventLogger = options.eventLogger;
    this.sessionId = options.sessionId;
    this.runId = options.runId;
    const getMode = options.getMode ?? (() => 'Approval');
    this.planning = () => getMode() === 'Plan' || options.getPermissionMode?.() === 'plan';
    this.resolveRequestTools = (tools) =>
      buildLoopToolDefinitions(tools, {
        ...options,
        getMode,
        permissionRules: options.permissionRules ?? [],
      });
    this.retry = options.retry;
  }

  /**
   * 执行一次交互并流式产出事件。
   *
   * 语义要点：
   * - message_stop 携带完整 canonical 消息，是唯一落盘来源；text / thinking 增量仅供展示。
   * - 模型失败以 error + turn_finish 事件收尾并结束 run（不抛出）；用户中止抛 AbortError。
   * - turn_start / turn_finish 严格配对，错误、熔断与步数耗尽路径均保证收口。
   */
  async *run(history: CanonicalMessage[]): AsyncIterable<SessionEvent> {
    let step = 0;
    let consecutiveErrors = 0;
    let stopHookContinuations = 0;
    // 标记循环是否已"有结论"地结束(正常回答/熔断/模型错误)。
    // while 条件自然退出 = 每一轮都以工具调用收尾直到步数耗尽，需要显式告知消费方。
    let completed = false;
    const toolSnapshot: ToolRegistrySnapshot =
      'snapshot' in this.tools ? this.tools.snapshot() : this.tools;

    while (step < this.maxSteps) {
      step++;
      let overflowRetried = false;
      const turnStartTime = Date.now();
      yield { type: 'turn_start', turn: step };

      if (this.signal?.aborted) {
        throw new AbortError();
      }

      // 1. 构建请求（projectHistory 已返回独立副本，避免重复 structuredClone）
      let request: ModelRequest = {
        systemPrompt: this.systemPrompt,
        messages: this.projectHistory ? this.projectHistory(history) : structuredClone(history),
        tools: this.toolDefinitions
          ? structuredClone([...this.toolDefinitions])
          : this.resolveRequestTools(toolSnapshot.list()),
        signal: this.signal,
        context: this.runId ? { runId: this.runId, modelId: this.modelId } : undefined,
        ...(this.modelProfile ? { supportsVision: this.modelProfile.supportsVision === true } : {}),
        ...(this.resolveImageBlob ? { resolveImageBlob: this.resolveImageBlob } : {}),
      };

      // 触发 model:before hooks
      const beforeModelHooks = this.hooks.get('model:before');
      const hookCtx = { signal: this.signal };
      for (const hook of beforeModelHooks) {
        const modified = await hook(hookCtx, request);
        if (modified) {
          request = modified;
        }
      }
      if (this.toolDefinitions) {
        if (stableSerialize(request.tools ?? []) !== stableSerialize(this.toolDefinitions)) {
          throw new ModelError('Hook mutated fixed fork tool definitions', {
            stage: 'request',
            retryable: false,
          });
        }
      } else {
        assertHookToolDefinitionsIntact(request, toolSnapshot);
      }
      if (this.prepareRequest) request = yield* this.prepareRequest(request, history);
      if (this.planning())
        request = restrictPlanRequest(request, toolSnapshot, this.resolveRequestTools);
      yield {
        type: 'step_log',
        log: {
          timestamp: Date.now(),
          turn: step,
          stage: 'model_request_start',
          message: `Sending request to model with ${request.messages.length} messages and ${request.tools?.length ?? 0} tools`,
        },
      };

      // 2. 请求模型并流式组装 Assistant 消息
      let accumulatedText = '';
      let accumulatedThinking = '';
      const toolCalls: ToolUseBlock[] = [];
      let finalContent: ContentBlock[] | undefined;
      let responseStopped = false;
      let invalidToolArguments = false;
      let refused = false;
      let turnUsage: Usage | undefined;
      let finishReason: string | undefined;
      let turnTtftMs: number | undefined;
      let thinkingStartAt: number | undefined;
      let thinkingEndAt: number | undefined;
      let generationStartAt: number | undefined;
      let streamFinishedAt: number | undefined;
      const modelStartTime = Date.now();
      if (this.eventLogger && this.sessionId) {
        await this.eventLogger.record({
          level: 'info',
          domain: 'core.model',
          event: 'model.requested',
          sessionId: this.sessionId,
          runId: this.runId,
          fields: { attempt: step, count: request.messages.length },
        });
      }
      let firstTokenReceived = false;
      let providerOutputSeen = false;
      let visibleOutputEmitted = false;

      const computePhaseTiming = (modelDurationMs: number) => {
        const endRef = streamFinishedAt ?? Date.now();
        const thinkingDurationMs =
          thinkingStartAt !== undefined
            ? Math.max(0, (thinkingEndAt ?? generationStartAt ?? endRef) - thinkingStartAt)
            : 0;
        const rawGen =
          generationStartAt !== undefined
            ? Math.max(0, endRef - generationStartAt)
            : Math.max(0, modelDurationMs - (turnTtftMs ?? 0) - thinkingDurationMs);
        const generationDurationMs = rawGen;
        const completion = turnUsage?.completionTokens ?? 0;
        const activeOutputMs = thinkingDurationMs + generationDurationMs;
        const fallbackOutputMs = Math.max(0, modelDurationMs - (turnTtftMs ?? 0));
        const effectiveOutputMs =
          activeOutputMs > 0
            ? activeOutputMs
            : fallbackOutputMs > 0
              ? fallbackOutputMs
              : completion > 0 && modelDurationMs > 0
                ? modelDurationMs
                : 0;
        const outputTokensPerSecond =
          completion > 0 && effectiveOutputMs > 0
            ? Number(((completion / effectiveOutputMs) * 1000).toFixed(2))
            : undefined;
        const stepCost = turnUsage
          ? calculateUsageCost(turnUsage, this.pricing)
          : ({ available: false } as const);
        return { thinkingDurationMs, generationDurationMs, outputTokensPerSecond, stepCost };
      };

      // 统一的 TurnMetrics 构造：保证错误/熔断/正常三条路径的指标结构一致
      const buildMetrics = (
        modelDurationMs: number,
        toolDurationMs: number,
        toolCallsCount: number,
      ): TurnMetrics => {
        const endTime = Date.now();
        const phase = computePhaseTiming(modelDurationMs);
        return {
          turn: step,
          startTime: turnStartTime,
          endTime,
          totalDurationMs: endTime - turnStartTime,
          ttftMs: turnTtftMs,
          modelDurationMs,
          thinkingDurationMs: phase.thinkingDurationMs,
          generationDurationMs: phase.generationDurationMs,
          toolDurationMs,
          promptTokens: turnUsage?.promptTokens ?? 0,
          completionTokens: turnUsage?.completionTokens ?? 0,
          totalTokens: turnUsage?.totalTokens ?? 0,
          ...(turnUsage?.cachedPromptTokens !== undefined
            ? { cachedPromptTokens: turnUsage.cachedPromptTokens }
            : {}),
          ...(turnUsage?.cacheCreationTokens !== undefined
            ? { cacheCreationTokens: turnUsage.cacheCreationTokens }
            : {}),
          ...(turnUsage?.reasoningTokens !== undefined
            ? { reasoningTokens: turnUsage.reasoningTokens }
            : {}),
          ...(phase.outputTokensPerSecond !== undefined
            ? { outputTokensPerSecond: phase.outputTokensPerSecond }
            : {}),
          ...(phase.stepCost.available
            ? { costMicros: phase.stepCost.costMicros, currency: phase.stepCost.currency }
            : {}),
          toolCallsCount,
        };
      };

      try {
        const maxRetries = Math.max(0, this.retry?.maxRetries ?? 2);
        const baseDelayMs = Math.max(0, this.retry?.baseDelayMs ?? 1_000);
        const maxDelayMs = Math.max(baseDelayMs, this.retry?.maxDelayMs ?? 30_000);
        const maxRetryAfterMs = Math.max(0, this.retry?.maxRetryAfterMs ?? 60_000);
        const allowMidStreamRetry = this.retry?.allowMidStreamRetry ?? false;
        const rand = this.retry?.random ?? Math.random;
        const sleepFn = this.retry?.sleep ?? sleepWithAbort;

        let attempt = 0;
        let backoffAttempt = 0;
        while (true) {
          attempt++;
          const attemptStartTime = Date.now();
          try {
            for await (const event of this.provider.create(request)) {
              if (this.signal?.aborted) throw new AbortError();
              if (responseStopped)
                throw new ModelError('Model emitted output after its stop event', {
                  stage: 'stream',
                  retryable: false,
                });
              if (
                event.type === 'text_delta' ||
                event.type === 'thinking_delta' ||
                event.type === 'thinking_block_start' ||
                event.type === 'thinking_block_stop' ||
                event.type === 'message_stop' ||
                event.type === 'tool_call_start' ||
                event.type === 'tool_call_delta' ||
                event.type === 'tool_call_finish'
              )
                providerOutputSeen = true;
              if (
                event.type === 'text_delta' ||
                event.type === 'thinking_delta' ||
                event.type === 'thinking_block_start' ||
                event.type === 'thinking_block_stop'
              )
                visibleOutputEmitted = true;

              if (
                !firstTokenReceived &&
                (event.type === 'text_delta' ||
                  event.type === 'thinking_delta' ||
                  event.type === 'tool_call_start')
              ) {
                firstTokenReceived = true;
                turnTtftMs = Date.now() - attemptStartTime;
                yield {
                  type: 'step_log',
                  log: {
                    timestamp: Date.now(),
                    turn: step,
                    stage: 'first_token',
                    message: `First token received (TTFT: ${turnTtftMs}ms)`,
                    durationMs: turnTtftMs,
                  },
                };
              }

              if (event.type === 'text_delta') {
                const now = Date.now();
                if (thinkingStartAt !== undefined && thinkingEndAt === undefined) {
                  thinkingEndAt = now;
                }
                generationStartAt ??= now;
                accumulatedText += event.text;
                yield { type: 'text_delta', text: event.text };
              } else if (event.type === 'thinking_delta') {
                thinkingStartAt ??= Date.now();
                accumulatedThinking += event.thinking;
                yield event;
              } else if (
                event.type === 'thinking_block_start' ||
                event.type === 'thinking_block_stop'
              ) {
                const now = Date.now();
                if (event.type === 'thinking_block_start') {
                  thinkingStartAt ??= now;
                } else {
                  thinkingEndAt = now;
                }
                yield event;
              } else if (event.type === 'tool_call_start' || event.type === 'tool_call_delta') {
                const now = Date.now();
                if (thinkingStartAt !== undefined && thinkingEndAt === undefined) {
                  thinkingEndAt = now;
                }
                generationStartAt ??= now;
              } else if (event.type === 'tool_call_finish') {
                const now = Date.now();
                if (thinkingStartAt !== undefined && thinkingEndAt === undefined) {
                  thinkingEndAt = now;
                }
                generationStartAt ??= now;
                invalidToolArguments ||= event.parseError === true;
                const toolUse: ToolUseBlock = {
                  type: 'tool_use',
                  id: event.id,
                  name: event.name,
                  source: this.tools.get(event.name)?.metadata?.source,
                  input: event.input,
                };
                toolCalls.push(toolUse);
              } else if (event.type === 'message_stop') {
                if (responseStopped) throw new ModelError('Duplicate response stop event');
                responseStopped = true;
                streamFinishedAt = Date.now();
                finalContent = event.finalContent ? structuredClone(event.finalContent) : undefined;
                refused = event.refusal === true;
                finishReason = event.finishReason;
                turnUsage = event.usage;
                if (event.usage)
                  await this.onUsage?.(
                    request,
                    event.usage,
                    `${this.runId ?? this.interactionId ?? 'loop'}:${step}:${attempt}`,
                  );
                if (event.ttftMs && turnTtftMs === undefined) {
                  turnTtftMs = event.ttftMs;
                }
              }
            }
            if (this.signal?.aborted) throw new AbortError();
            if (!responseStopped)
              throw new ModelError('Model response ended without a stop event', {
                code: 'MODEL_STREAM_INCOMPLETE',
                stage: 'stream',
                retryable: false,
              });
            if (
              finishReason !== undefined &&
              !['stop', 'tool_calls', 'length', 'end_turn', 'tool_use'].includes(finishReason)
            )
              throw new ModelError('Model response has an invalid stop reason', {
                stage: 'stream',
                retryable: false,
              });
            if (finalContent) {
              // 终态 finalContent 优先：丢弃增量装配结果，改为对完整内容做整批校验。
              validateProtocolContent(finalContent);
              if (finalContent.some((block) => block.type === 'tool_result'))
                throw new ModelError('Assistant response cannot supply tool results', {
                  stage: 'stream',
                  retryable: false,
                });
              toolCalls.length = 0;
              for (const block of finalContent)
                if (block.type === 'tool_use') {
                  block.source = this.tools.get(block.name)?.metadata?.source;
                  toolCalls.push(block);
                }
              accumulatedText = finalContent
                .filter((block) => block.type === 'text')
                .map((block) => block.text)
                .join('');
            }
            if (
              finishReason !== undefined &&
              ((['tool_calls', 'tool_use'].includes(finishReason) && !toolCalls.length) ||
                (['stop', 'end_turn'].includes(finishReason) && toolCalls.length))
            )
              throw new ModelError('Model stop reason does not match its tool content', {
                stage: 'stream',
                retryable: false,
              });
            if (
              invalidToolArguments ||
              finishReason === 'content_filter' ||
              (toolCalls.length && (finishReason === 'length' || refused))
            )
              throw new ModelError('Model tool call was truncated; no tools executed', {
                code: 'MODEL_INVALID_RESPONSE',
                stage: 'stream',
                retryable: false,
              });
            // 工具调用整批校验：名称、参数、ID 合法且不与历史重复；任一失败则整批不执行。
            assertToolCallsExecutable(history, toolCalls);
            break;
          } catch (error) {
            // 溢出重试优先且只允许一次，要求模型尚未产出任何输出、准备器可用且未被取消，不占退避次数。
            if (
              error instanceof ContextOverflowError &&
              !providerOutputSeen &&
              !accumulatedText &&
              !accumulatedThinking &&
              !toolCalls.length &&
              !overflowRetried &&
              this.overflowRecoveryFailures < 3 &&
              this.prepareRequest &&
              !this.signal?.aborted
            ) {
              overflowRetried = true;
              const before = JSON.stringify({
                systemPrompt: request.systemPrompt,
                messages: request.messages,
                tools: request.tools,
                maxTokens: request.maxTokens,
              });
              const beforeTokens = this.estimateRequest?.(request);
              const beforeGeneration = this.projectionGeneration?.();
              const candidate = yield* this.prepareRequest(request, history, 'overflow');
              const after = JSON.stringify({
                systemPrompt: candidate.systemPrompt,
                messages: candidate.messages,
                tools: candidate.tools,
                maxTokens: candidate.maxTokens,
              });
              const afterTokens = this.estimateRequest?.(candidate);
              const afterGeneration = this.projectionGeneration?.();
              // 双重证明：序列化载荷必须变化，且估算 Token 严格缩小、投影代数递增（提供时）。
              const changed = before !== after;
              const shrunk =
                beforeTokens === undefined ||
                (afterTokens !== undefined && afterTokens < beforeTokens);
              const advanced =
                beforeGeneration === undefined ||
                (afterGeneration !== undefined && afterGeneration > beforeGeneration);
              if (!changed || !shrunk || !advanced) {
                this.overflowRecoveryFailures++;
                throw error;
              }
              this.overflowRecoveryFailures = 0;
              request = candidate;
              continue;
            }

            if (
              error instanceof ModelError &&
              error.retryable &&
              !this.signal?.aborted &&
              backoffAttempt < maxRetries &&
              (!visibleOutputEmitted || allowMidStreamRetry)
            ) {
              if (error.retryAfterMs !== undefined && error.retryAfterMs > maxRetryAfterMs) {
                throw error;
              }
              backoffAttempt++;
              const hadVisibleOutput = visibleOutputEmitted;
              accumulatedText = '';
              accumulatedThinking = '';
              toolCalls.length = 0;
              finalContent = undefined;
              responseStopped = false;
              invalidToolArguments = false;
              refused = false;
              turnUsage = undefined;
              finishReason = undefined;
              turnTtftMs = undefined;
              thinkingStartAt = undefined;
              thinkingEndAt = undefined;
              generationStartAt = undefined;
              streamFinishedAt = undefined;
              firstTokenReceived = false;
              providerOutputSeen = false;
              visibleOutputEmitted = false;

              if (hadVisibleOutput) {
                yield { type: 'stream_reset', step, attempt: backoffAttempt };
              }

              const jitterSample = Math.min(1 - Number.EPSILON, Math.max(0, rand()));
              const delayMs =
                error.retryAfterMs !== undefined
                  ? Math.round(
                      error.retryAfterMs + jitterSample * Math.min(error.retryAfterMs * 0.2, 2_000),
                    )
                  : Math.round(
                      Math.min(baseDelayMs * 2 ** (backoffAttempt - 1), maxDelayMs) *
                        (1 + 0.25 * jitterSample),
                    );
              const nextRetryAt = Date.now() + delayMs;
              if (this.eventLogger && this.sessionId) {
                await this.eventLogger.record({
                  level: 'warn',
                  domain: 'core.model',
                  event: 'model.retry_scheduled',
                  sessionId: this.sessionId,
                  runId: this.runId,
                  fields: {
                    step,
                    attempt: backoffAttempt,
                    maxRetries,
                    delayMs,
                    category: error.category,
                    errorCode: error.code,
                  },
                });
              }
              yield {
                type: 'retry_scheduled',
                step,
                attempt: backoffAttempt,
                maxRetries,
                delayMs,
                nextRetryAt,
                category: error.category,
                message: error.safeMessage,
              };
              if (this.signal?.aborted) throw new AbortError();
              await sleepFn(delayMs, this.signal);
              if (this.signal?.aborted) throw new AbortError();
              continue;
            }

            throw error;
          }
        }
      } catch (err: unknown) {
        if (err instanceof AbortError || this.signal?.aborted) {
          throw new AbortError();
        }
        const modelError = err instanceof Error ? err : new Error(String(err));
        if (this.eventLogger && this.sessionId) {
          await this.eventLogger.record({
            level: 'error',
            domain: 'core.model',
            event: 'model.failed',
            sessionId: this.sessionId,
            runId: this.runId,
            fields: {
              attempt: step,
              durationMs: Date.now() - modelStartTime,
              errorCode: modelError instanceof KapibalaError ? modelError.code : 'MODEL_ERROR',
              transportCode:
                modelError instanceof ModelError ? modelError.transportCode : undefined,
              status: modelError instanceof ModelError ? modelError.status : undefined,
              retryPolicy: modelError instanceof KapibalaError ? modelError.retryPolicy : 'never',
              providerCode: modelError instanceof ModelError ? modelError.providerCode : undefined,
              providerType: modelError instanceof ModelError ? modelError.providerType : undefined,
              phase: modelError instanceof ModelError ? modelError.stage : 'request',
              category: modelError instanceof ModelError ? modelError.category : 'unknown',
            },
          });
        }
        await this.hooks.emit('error', hookCtx, modelError);
        yield {
          type: 'error',
          error: modelError,
          modelError: describeModelError(
            modelError instanceof ModelError
              ? modelError
              : new ModelError(modelError.message, { stage: 'request' }),
            {
              modelId: this.modelId,
              modelRole: this.modelRole,
              provider: this.provider.name,
              operation: 'primary',
            },
          ),
        };
        // 与熔断路径保持一致：turn_start 必须有配对的 turn_finish，消费方(如指标统计)才能正确收口
        yield {
          type: 'turn_finish',
          turn: step,
          metrics: buildMetrics(Date.now() - modelStartTime, 0, 0),
        };
        completed = true;
        break;
      }

      const modelDurationMs = Date.now() - modelStartTime;
      const finishedPhase = computePhaseTiming(modelDurationMs);
      if (this.eventLogger && this.sessionId) {
        await this.eventLogger.record({
          level: 'info',
          domain: 'core.model',
          event: 'model.finished',
          sessionId: this.sessionId,
          runId: this.runId,
          fields: {
            attempt: step,
            durationMs: modelDurationMs,
            promptTokens: turnUsage?.promptTokens ?? 0,
            completionTokens: turnUsage?.completionTokens ?? 0,
            ...(turnUsage?.cachedPromptTokens !== undefined
              ? { cachedPromptTokens: turnUsage.cachedPromptTokens }
              : {}),
            ...(turnUsage?.cacheCreationTokens !== undefined
              ? { cacheCreationTokens: turnUsage.cacheCreationTokens }
              : {}),
            ...(finishedPhase.stepCost.available
              ? {
                  costMicros: finishedPhase.stepCost.costMicros,
                  currency: finishedPhase.stepCost.currency,
                }
              : {}),
            ...(finishedPhase.outputTokensPerSecond !== undefined
              ? { throughputTokPerSec: finishedPhase.outputTokensPerSecond }
              : {}),
          },
        });
      }

      yield {
        type: 'step_log',
        log: {
          timestamp: Date.now(),
          turn: step,
          stage: 'model_stream_finish',
          message: `Model streaming completed in ${modelDurationMs}ms (prompt: ${turnUsage?.promptTokens ?? 0}, completion: ${turnUsage?.completionTokens ?? 0})`,
          durationMs: modelDurationMs,
          metadata: { usage: turnUsage, ttftMs: turnTtftMs },
        },
      };

      // 构建完整的 Canonical Assistant Message
      const contentBlocks: ContentBlock[] = finalContent ?? [];
      if (!finalContent && accumulatedThinking) {
        contentBlocks.push({ type: 'thinking', thinking: accumulatedThinking });
      }
      if (!finalContent && accumulatedText) {
        contentBlocks.push({ type: 'text', text: accumulatedText });
      }
      if (!finalContent) contentBlocks.push(...toolCalls);

      // 截断或既无正文又无工具调用的回合标记为 failed，由消费方按失败轮次收口。
      const assistantMessage: CanonicalMessage = {
        id: createMessageId(),
        interactionId: this.interactionId,
        state:
          finishReason === 'length' || (!accumulatedText.trim() && !toolCalls.length)
            ? 'failed'
            : 'completed',
        role: 'assistant',
        content: contentBlocks,
        timestamp: Date.now(),
      };

      // 触发 model:after hooks
      validateProtocolContent(assistantMessage.content);
      // 钩子不得改动消息身份、已校验的工具输出与私有状态（签名/密文）；违规即拒绝本轮结果。
      const integrity = snapshotAssistantIntegrity(assistantMessage);
      await this.hooks.emit('model:after', hookCtx, { message: assistantMessage });
      assertAssistantMessageUntampered(assistantMessage, integrity);
      validateProtocolContent(assistantMessage.content);

      // 判断是否需要调用工具
      if (toolCalls.length === 0) {
        let stopBlockReason: string | undefined;
        if (
          assistantMessage.state === 'completed' &&
          stopHookContinuations < MAX_STOP_HOOK_CONTINUATIONS
        ) {
          for (const stopHook of this.hooks.get('turn:stop')) {
            if (this.signal?.aborted) throw new AbortError();
            const decision = await stopHook(hookCtx, {
              message: assistantMessage,
              step,
              continuationCount: stopHookContinuations,
            });
            if (decision && decision.action === 'block') {
              stopBlockReason = decision.reason.trim() || 'Blocked by Stop hook';
              break;
            }
          }
        }

        history.push(assistantMessage);
        yield {
          type: 'message_stop',
          message: assistantMessage,
          usage: turnUsage,
          ttftMs: turnTtftMs,
          durationMs: modelDurationMs,
        };

        const metrics = buildMetrics(modelDurationMs, 0, 0);
        if (assistantMessage.state === 'failed')
          yield {
            type: 'error',
            error: new ModelError('Model did not produce a complete final answer', {
              code: 'MODEL_INVALID_RESPONSE',
              stage: 'stream',
              retryable: false,
            }),
          };

        if (this.signal?.aborted) throw new AbortError();

        if (stopBlockReason) {
          stopHookContinuations++;
          const feedbackMessage: CanonicalMessage = {
            id: createMessageId(),
            interactionId: this.interactionId,
            state: 'completed',
            role: 'user',
            content: [
              {
                type: 'text',
                text: clampHookAdditionalContext(
                  `[Stop hook blocked completion (${stopHookContinuations}/${MAX_STOP_HOOK_CONTINUATIONS})]: ${stopBlockReason}\nPlease address this issue before finishing.`,
                ),
              },
            ],
            timestamp: Date.now(),
          };
          history.push(feedbackMessage);
          await this.onFeedbackMessage?.(feedbackMessage);
          yield {
            type: 'step_log',
            log: {
              timestamp: metrics.endTime,
              turn: step,
              stage: 'turn_finish',
              message: `Turn ${step} continuation requested by Stop hook (${stopHookContinuations}/${MAX_STOP_HOOK_CONTINUATIONS})`,
              durationMs: metrics.totalDurationMs,
              metadata: { metrics },
            },
          };
          yield { type: 'turn_finish', turn: step, usage: turnUsage, metrics };
          continue;
        }

        yield {
          type: 'step_log',
          log: {
            timestamp: metrics.endTime,
            turn: step,
            stage: 'turn_finish',
            message: `Turn ${step} finished in ${metrics.totalDurationMs}ms (TTFT: ${metrics.ttftMs ?? 0}ms, Tokens: ${metrics.totalTokens})`,
            durationMs: metrics.totalDurationMs,
            metadata: { metrics },
          },
        };

        yield { type: 'turn_finish', turn: step, usage: turnUsage, metrics };
        completed = true;
        break; // 没有工具调用，正常回答完毕，结束本轮交互
      }

      // 5. 调度工具执行
      yield {
        type: 'step_log',
        log: {
          timestamp: Date.now(),
          turn: step,
          stage: 'tool_execution_start',
          message: `Executing ${toolCalls.length} tool(s): ${toolCalls.map((c) => c.name).join(', ')}`,
        },
      };

      for (const call of toolCalls) {
        yield { type: 'tool_start', id: call.id, name: call.name, input: call.input };
      }

      const toolStartTime = Date.now();
      const progressQueue: SessionEvent[] = [];
      let progressHead = 0;
      let progressWake: (() => void) | undefined;
      let toolsFinished = false;
      const budgetMessages = this.onToolBatchUpdate ? [structuredClone(assistantMessage)] : [];
      this.onToolBatchUpdate?.(budgetMessages);
      const toolRun = this.executor.runAll(
        toolCalls,
        (progress) => {
          progressQueue.push({ type: 'tool_progress', ...progress });
          progressWake?.();
        },
        this.onToolBatchUpdate
          ? (result) => {
              // 预算按 canonical 消息计数，不提前调用 Provider 装配或把半闭合事务写进正式历史。
              budgetMessages.push({ role: 'tool', content: [result] });
              this.onToolBatchUpdate!([...budgetMessages]);
            }
          : undefined,
        (questionEvent) => {
          progressQueue.push(questionEvent);
          progressWake?.();
        },
      );
      const markToolsFinished = () => {
        toolsFinished = true;
        progressWake?.();
      };
      void toolRun.then(markToolsFinished, markToolsFinished);
      let toolResults: ToolResultBlock[];
      let toolMessages: CanonicalMessage[];
      try {
        while (!toolsFinished || progressHead < progressQueue.length) {
          if (progressHead < progressQueue.length) {
            const next = progressQueue[progressHead++]!;
            yield next;
            if (progressHead > 64 && progressHead * 2 >= progressQueue.length) {
              progressQueue.splice(0, progressHead);
              progressHead = 0;
            }
          } else {
            await new Promise<void>((resolve) => {
              progressWake = resolve;
            });
          }
          progressWake = undefined;
        }
      } finally {
        // 消费方 return/throw 时也必须先回收工具并闭合事务；已完成的真实结果原样保留。
        if (!toolsFinished) this.executor.cancel();
        toolResults = await toolRun;
        toolMessages = this.provider.assembleToolResults(toolResults);
        for (const message of toolMessages) {
          message.id ??= createMessageId();
          message.interactionId = this.interactionId;
          message.state = 'completed';
        }
        history.push(assistantMessage, ...toolMessages);
        this.onToolBatchUpdate?.([]);
      }
      const toolDurationMs = Date.now() - toolStartTime;

      const hasError = toolResults.some((result) => result.isError);
      const metrics = buildMetrics(modelDurationMs, toolDurationMs, toolCalls.length);

      // 6. 工具结果回填历史 + 派发落盘事件
      //    assistant 与所有 tool_result 在同一个同步临界段进入历史，并且发生在下一次 yield 前。
      //    因此直接消费 AgentLoop 的调用方即使在任意对外事件后停止，也看不到半闭合历史。
      //    熔断只决定「是否继续循环」，不改变历史的合法性(设计文档 §4.3 / §4.4)。
      yield {
        type: 'message_stop',
        message: assistantMessage,
        usage: turnUsage,
        ttftMs: turnTtftMs,
        durationMs: modelDurationMs,
      };

      for (const res of toolResults) {
        const matchingCall = toolCalls.find((c) => c.id === res.toolUseId);
        yield {
          type: 'tool_finish',
          id: res.toolUseId,
          name: matchingCall?.name ?? 'unknown',
          result: res.content,
          isError: res.isError ?? false,
          durationMs: res.durationMs,
        };
      }

      yield {
        type: 'step_log',
        log: {
          timestamp: Date.now(),
          turn: step,
          stage: 'tool_execution_finish',
          message: `Tools execution finished in ${toolDurationMs}ms (${hasError ? 'with errors' : 'success'})`,
          durationMs: toolDurationMs,
        },
      };

      yield { type: 'tool_messages', messages: toolMessages };

      const steerTexts =
        step >= this.maxSteps ||
        (hasError && consecutiveErrors + 1 >= this.maxConsecutiveErrors) ||
        this.signal?.aborted ||
        toolResults.some((result) => result.retryPolicy === 'after_user_action')
          ? []
          : (this.consumeSteerMessages?.() ?? []);
      const steerMessage =
        steerTexts.length > 0 ? buildSteerCanonicalMessage(steerTexts, this.interactionId) : null;
      if (steerMessage) {
        history.push(steerMessage);
        await this.onFeedbackMessage?.(steerMessage);
        yield {
          type: 'step_log',
          log: {
            timestamp: Date.now(),
            turn: step,
            stage: 'steer_injected',
            message: `Injected ${steerTexts.length} mid-run steer instruction(s) at tool boundary`,
          },
        };
      }

      if (toolResults.some((result) => result.retryPolicy === 'after_user_action')) {
        if (this.signal?.aborted) {
          yield { type: 'turn_finish', turn: step, usage: turnUsage, metrics };
          throw new AbortError();
        }
        yield {
          type: 'error',
          error: new Error('Tool execution requires user action before continuing'),
        };
        yield { type: 'turn_finish', turn: step, usage: turnUsage, metrics };
        completed = true;
        break;
      }

      if (hasError) {
        consecutiveErrors++;
        if (consecutiveErrors >= this.maxConsecutiveErrors) {
          const breakerError = new Error(
            `Circuit breaker triggered: ${consecutiveErrors} consecutive tool failures`,
          );
          await this.hooks.emit('error', hookCtx, breakerError);
          yield { type: 'error', error: breakerError };
          yield { type: 'turn_finish', turn: step, usage: turnUsage, metrics };
          completed = true;
          break;
        }
      } else {
        consecutiveErrors = 0;
      }

      yield {
        type: 'step_log',
        log: {
          timestamp: metrics.endTime,
          turn: step,
          stage: 'turn_finish',
          message: `Turn ${step} completed in ${metrics.totalDurationMs}ms (tool duration: ${toolDurationMs}ms). Continuing loop.`,
          durationMs: metrics.totalDurationMs,
          metadata: { metrics },
        },
      };

      yield { type: 'turn_finish', turn: step, usage: turnUsage, metrics };
    }

    // 步数耗尽：显式告知消费方"未产出最终回答"，否则用户只会看到 tool_finish 就回到提示符。
    if (!completed) {
      yield {
        type: 'error',
        error: new Error(
          `Reached max steps limit (${this.maxSteps}); loop terminated before a final answer was produced`,
        ),
      };
    }
  }
}
