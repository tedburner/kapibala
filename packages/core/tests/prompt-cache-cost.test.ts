import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSession } from '../src/context/session/index.js';
import { calculateUsageCost, formatCurrencyLedger } from '../src/context/session/usage.js';
import {
  type LogEvent,
  type LogSink,
  StructuredLogger,
} from '../src/extensibility/logging/index.js';
import { AnthropicProvider } from '../src/models/anthropic/index.js';
import type { ModelProfile, ModelProvider } from '../src/models/index.js';
import { OpenAICompatibleProvider } from '../src/models/openai-compatible/index.js';
import { OpenAIResponsesProvider } from '../src/models/openai-responses/index.js';
import { createProtocolOrigin } from '../src/models/protocol-state.js';
import type { CanonicalMessage, ModelEvent, ModelRequest } from '../src/types/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function countCacheBreakpoints(payload: Record<string, unknown>): number {
  let count = 0;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec.cache_control) count += 1;
    for (const [key, val] of Object.entries(rec)) {
      if (key !== 'cache_control') walk(val);
    }
  };
  walk(payload);
  return count;
}

describe('M2.1 Anthropic automatic cache_control breakpoints & cacheCreationTokens', () => {
  const anthropicOptions = {
    baseURL: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-fixture',
    modelName: 'claude-sonnet-5',
  };

  function mockAnthropicStream(usage?: Record<string, number>) {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'msg_cache_1',
          type: 'message',
          role: 'assistant',
          content: [],
          usage: usage ?? {
            input_tokens: 120,
            cache_read_input_tokens: 800,
            cache_creation_input_tokens: 200,
            output_tokens: 1,
          },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 25 },
      },
      { type: 'message_stop' },
    ];
    const wire = events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join('');
    const fetchMock = vi.fn(
      async (_url?: string | URL | Request, _init?: RequestInit) =>
        new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('injects ephemeral cache_control on last tool, last system block, and penultimate turn without exceeding 4 breakpoints', async () => {
    const fetchMock = mockAnthropicStream();
    const provider = new AnthropicProvider(anthropicOptions);
    const messages: CanonicalMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'turn 1 user' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } }],
      },
      {
        role: 'tool',
        content: [{ type: 'tool_result', toolUseId: 'call_1', content: 'const a = 1;' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_2', name: 'read_file', input: { path: 'b.ts' } }],
      },
      {
        role: 'tool',
        content: [{ type: 'tool_result', toolUseId: 'call_2', content: 'const b = 2;' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_3', name: 'read_file', input: { path: 'c.ts' } }],
      },
      {
        role: 'tool',
        content: [{ type: 'tool_result', toolUseId: 'call_3', content: 'const c = 3;' }],
      },
    ];

    const emitted: ModelEvent[] = [];
    for await (const ev of provider.create({
      systemPrompt: 'Base system instructions',
      messages,
      tools: [
        { name: 'read_file', description: 'Read file', parameters: { type: 'object' } },
        { name: 'grep', description: 'Search text', parameters: { type: 'object' } },
      ],
      context: { runId: 'run-cache', modelId: 'claude-sonnet-5' },
    })) {
      emitted.push(ev);
    }

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, any>;
    expect(body.tools[0]).not.toHaveProperty('cache_control');
    expect(body.tools[1].cache_control).toEqual({ type: 'ephemeral' });

    expect(body.system).toEqual([
      {
        type: 'text',
        text: 'Base system instructions',
        cache_control: { type: 'ephemeral' },
      },
    ]);

    // Penultimate message (indexlength - 2) has cache_control on its last cacheable block
    const penultimate = body.messages[body.messages.length - 2];
    expect(penultimate.content.at(-1).cache_control).toEqual({ type: 'ephemeral' });
    // Final message remains untouched
    expect(body.messages.at(-1).content.at(-1)).not.toHaveProperty('cache_control');

    // Total breakpoints across tools + system + messages strictly <= 4
    expect(countCacheBreakpoints(body)).toBeLessThanOrEqual(4);
    expect(countCacheBreakpoints(body)).toBeGreaterThanOrEqual(3);

    const stop = emitted.at(-1);
    expect(stop).toMatchObject({
      type: 'message_stop',
      usage: {
        promptTokens: 1120,
        completionTokens: 25,
        totalTokens: 1145,
        cachedPromptTokens: 800,
        cacheCreationTokens: 200,
      },
    });
  });

  it('never places cache_control on thinking or redacted_thinking blocks', async () => {
    const fetchMock = mockAnthropicStream();
    const provider = new AnthropicProvider(anthropicOptions);
    const runCtx = { runId: 'run-think', modelId: 'claude-sonnet-5' };
    const origin = createProtocolOrigin(provider.binding, runCtx);

    const messages: CanonicalMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'analyze' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check' },
          { type: 'thinking', thinking: 'secret step', signature: 'sig-1', origin },
          { type: 'redacted_thinking', data: 'enc-1', origin },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ];

    for await (const _ of provider.create({
      messages,
      context: runCtx,
    })) {
      /* consume */
    }

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, any>;
    const assistantBlocks = body.messages[1].content as Array<Record<string, unknown>>;
    expect(assistantBlocks[0]).toMatchObject({
      type: 'text',
      text: 'Let me check',
      cache_control: { type: 'ephemeral' },
    });
    expect(assistantBlocks[1]).not.toHaveProperty('cache_control');
    expect(assistantBlocks[2]).not.toHaveProperty('cache_control');
  });
});

describe('M2.1 OpenAI Responses & Compatible usage parity', () => {
  it('parses cachedPromptTokens, reasoningTokens, and reportedCostUsd in OpenAIResponsesProvider', async () => {
    const sse = [
      {
        type: 'response.completed',
        response: {
          id: 'resp-u1',
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'msg-u1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'done', annotations: [] }],
            },
          ],
          usage: {
            input_tokens: 2000,
            output_tokens: 500,
            total_tokens: 2500,
            input_tokens_details: { cached_tokens: 1500 },
            output_tokens_details: { reasoning_tokens: 320 },
            cost: 0.0125,
          },
        },
      },
    ]
      .map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join('');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })),
    );

    const provider = new OpenAIResponsesProvider({
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      modelName: 'gpt-5.6-sol',
    });
    const events: ModelEvent[] = [];
    for await (const ev of provider.create({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      events.push(ev);
    }
    expect(events.at(-1)).toMatchObject({
      type: 'message_stop',
      usage: {
        promptTokens: 2000,
        completionTokens: 500,
        totalTokens: 2500,
        cachedPromptTokens: 1500,
        reasoningTokens: 320,
        reportedCostUsd: 0.0125,
      },
    });
  });

  it('parses cachedPromptTokens, reasoningTokens, and reportedCostUsd in OpenAICompatibleProvider', async () => {
    const frames = [
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 4000,
          completion_tokens: 600,
          total_tokens: 4600,
          prompt_cache_hit_tokens: 3200,
          completion_tokens_details: { reasoning_tokens: 400 },
          cost: 0.0048,
        },
      })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(frames, { headers: { 'Content-Type': 'text/event-stream' } })),
    );

    const provider = new OpenAICompatibleProvider({
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds',
      modelName: 'deepseek-flash',
    });
    const events: ModelEvent[] = [];
    for await (const ev of provider.create({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      events.push(ev);
    }
    expect(events.at(-1)).toMatchObject({
      type: 'message_stop',
      usage: {
        promptTokens: 4000,
        completionTokens: 600,
        totalTokens: 4600,
        cachedPromptTokens: 3200,
        reasoningTokens: 400,
        reportedCostUsd: 0.0048,
      },
    });
  });
});

describe('M2.1 Zero-double-count cost calculation & multi-currency session ledger', () => {
  it('subtracts cached read & creation tokens from promptTokens before applying uncached rate', () => {
    // DeepSeek CNY: 100k total prompt, 80k cached hit -> 20k uncached
    const dsCost = calculateUsageCost(
      {
        promptTokens: 100_000,
        completionTokens: 10_000,
        totalTokens: 110_000,
        cachedPromptTokens: 80_000,
      },
      {
        currency: 'CNY',
        inputPerMillion: 2,
        cacheReadPerMillion: 0.2,
        outputPerMillion: 8,
      },
    );
    // 0.02M * 2 + 0.08M * 0.2 + 0.01M * 8 = 0.04 + 0.016 + 0.08 = 0.136 CNY
    expect(dsCost).toEqual({
      available: true,
      currency: 'CNY',
      cost: expect.closeTo(0.136, 8),
      costMicros: 136_000,
    });

    // Anthropic USD: 100k total prompt, 60k cache read (0.3/M), 30k cache write (3.75/M), 10k uncached (3/M)
    const claudeCost = calculateUsageCost(
      {
        promptTokens: 100_000,
        completionTokens: 5_000,
        totalTokens: 105_000,
        cachedPromptTokens: 60_000,
        cacheCreationTokens: 30_000,
      },
      {
        currency: 'USD',
        inputPerMillion: 3,
        cacheReadPerMillion: 0.3,
        cacheWritePerMillion: 3.75,
        outputPerMillion: 15,
      },
    );
    // 0.01M * 3 (0.03) + 0.06M * 0.3 (0.018) + 0.03M * 3.75 (0.1125) + 0.005M * 15 (0.075) = 0.2355 USD
    expect(claudeCost).toEqual({
      available: true,
      currency: 'USD',
      cost: expect.closeTo(0.2355, 8),
      costMicros: 235_500,
    });
  });

  it('prefers reportedCostUsd, handles $0 local Ollama, and marks unconfigured models unavailable', () => {
    expect(
      calculateUsageCost(
        { promptTokens: 5000, completionTokens: 1000, totalTokens: 6000, reportedCostUsd: 0.045 },
        { currency: 'CNY', inputPerMillion: 99, outputPerMillion: 99 },
      ),
    ).toEqual({
      available: true,
      currency: 'USD',
      cost: 0.045,
      costMicros: 45_000,
    });

    expect(
      calculateUsageCost(
        { promptTokens: 5000, completionTokens: 1000, totalTokens: 6000 },
        { currency: 'USD', inputPerMillion: 0, outputPerMillion: 0 },
      ),
    ).toEqual({
      available: true,
      currency: 'USD',
      cost: 0,
      costMicros: 0,
    });

    expect(
      calculateUsageCost({ promptTokens: 5000, completionTokens: 1000, totalTokens: 6000 }),
    ).toEqual({
      available: false,
    });

    expect(formatCurrencyLedger({ CNY: 0.042, USD: 0.08 }, true)).toBe('¥0.042 + $0.08');
    expect(formatCurrencyLedger({}, false)).toBe('未配置单价');
  });

  it('accumulates cached tokens, multi-currency CNY+USD ledger, timing metrics, and logs core.model metrics', async () => {
    const opEvents: LogEvent[] = [];
    const sink: LogSink = {
      async write(ev) {
        opEvents.push(ev);
      },
    };
    const noopSink: LogSink = { async write() {} };

    const deepseekProfile: ModelProfile = {
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      provider: 'openai-compatible',
      baseURL: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'NONE',
      modelName: 'deepseek-flash',
      pricing: {
        currency: 'CNY',
        inputPerMillion: 1,
        cacheReadPerMillion: 0.1,
        outputPerMillion: 2,
      },
    };

    const claudeProfile: ModelProfile = {
      id: 'claude-sonnet-5',
      name: 'Claude Sonnet 5',
      provider: 'anthropic',
      baseURL: 'https://api.anthropic.com/v1',
      apiKeyEnv: 'NONE',
      modelName: 'claude-sonnet-5',
      pricing: {
        currency: 'USD',
        inputPerMillion: 3,
        cacheReadPerMillion: 0.3,
        cacheWritePerMillion: 3.75,
        outputPerMillion: 15,
      },
    };

    const makeMockProvider = (
      protocol: 'openai-compatible' | 'anthropic',
      baseURL: string,
      modelName: string,
      usage: ModelEvent & { type: 'message_stop' },
    ): ModelProvider => ({
      name: protocol,
      binding: { protocol, baseURL, modelName },
      credentialsReady: true,
      async *create(_req: ModelRequest) {
        yield { type: 'thinking_delta', thinking: 'step 1' };
        await new Promise((r) => setTimeout(r, 12));
        yield { type: 'text_delta', text: 'done' };
        await new Promise((r) => setTimeout(r, 12));
        yield usage;
      },
      assembleToolResults: () => [],
    });

    const session = new AgentSession({
      workspaceRoot: process.cwd(),
      defaultProfile: deepseekProfile,
      defaultProvider: makeMockProvider(
        'openai-compatible',
        deepseekProfile.baseURL,
        deepseekProfile.modelName,
        {
          type: 'message_stop',
          usage: {
            promptTokens: 100_000,
            completionTokens: 1_000,
            totalTokens: 101_000,
            cachedPromptTokens: 80_000,
          },
        },
      ),
      eventLogger: new StructuredLogger({ operationSink: sink, auditSink: noopSink }),
    });

    for await (const _ of session.run('turn 1 in CNY')) {
      /* consume */
    }

    session.switchModel(
      claudeProfile,
      'default',
      makeMockProvider('anthropic', claudeProfile.baseURL, claudeProfile.modelName, {
        type: 'message_stop',
        usage: {
          promptTokens: 50_000,
          completionTokens: 2_000,
          totalTokens: 52_000,
          cachedPromptTokens: 40_000,
          cacheCreationTokens: 5_000,
        },
      }),
    );

    for await (const _ of session.run('turn 2 in USD')) {
      /* consume */
    }

    const stats = session.getStats();
    expect(stats.totalTokens.cachedPromptTokens).toBe(120_000);
    expect(stats.totalTokens.cacheCreationTokens).toBe(5_000);
    expect(stats.costsByCurrency?.CNY).toBeCloseTo(0.03, 6);
    expect(stats.costsByCurrency?.USD).toBeCloseTo(0.07575, 6);
    expect(stats.lastRunMetrics?.generationDurationMs).toBeGreaterThan(0);
    expect(stats.lastRunMetrics?.outputTokensPerSecond).toBeGreaterThan(0);

    const modelFinished = opEvents.filter((e) => e.event === 'model.finished');
    expect(modelFinished).toHaveLength(2);
    expect(modelFinished[0]?.fields).toMatchObject({
      cachedPromptTokens: 80_000,
      currency: 'CNY',
      costMicros: 30_000,
    });
    expect(modelFinished[1]?.fields).toMatchObject({
      cachedPromptTokens: 40_000,
      cacheCreationTokens: 5_000,
      currency: 'USD',
      costMicros: 75_750,
    });
    expect(typeof modelFinished[1]?.fields.throughputTokPerSec).toBe('number');

    await session.destroy();
  });

  it('M4: computes outputTokensPerSecond over thinkingDurationMs + generationDurationMs so reasoning time is not omitted', async () => {
    const thinkingProfile: ModelProfile = {
      id: 'mock-thinker',
      name: 'Mock Thinker',
      provider: 'anthropic',
      baseURL: 'https://api.anthropic.com/v1',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      modelName: 'claude-thinker',
      contextWindow: 128_000,
    };

    const provider: ModelProvider = {
      name: 'anthropic',
      assembleToolResults(results) {
        return [{ role: 'tool', content: results }];
      },
      async *create() {
        yield { type: 'thinking_delta', thinking: 'step 1' };
        await new Promise((r) => setTimeout(r, 120));
        yield { type: 'thinking_delta', thinking: ' step 2' };
        yield { type: 'text_delta', text: 'final' };
        await new Promise((r) => setTimeout(r, 5));
        yield {
          type: 'message_stop',
          usage: {
            promptTokens: 100,
            completionTokens: 120,
            reasoningTokens: 110,
            totalTokens: 220,
          },
        };
      },
    };

    const session = new AgentSession({
      workspaceRoot: process.cwd(),
      defaultProfile: thinkingProfile,
      defaultProvider: provider,
    });
    for await (const _ of session.run('think deeply')) {
      /* consume */
    }
    const runMetrics = session.getLastRunMetrics();
    const turnMetrics = session.getLastMetrics();
    expect(turnMetrics?.thinkingDurationMs).toBeGreaterThanOrEqual(80);
    // 120 completion tokens over >= 120ms active output -> <= 1500 tok/s (not inflated to 24,000 tok/s!)
    expect(turnMetrics?.outputTokensPerSecond).toBeGreaterThan(0);
    expect(turnMetrics?.outputTokensPerSecond).toBeLessThan(2000);
    expect(runMetrics?.outputTokensPerSecond).toBeGreaterThan(0);
    expect(runMetrics?.outputTokensPerSecond).toBeLessThan(2000);

    await session.destroy();
  });
});
