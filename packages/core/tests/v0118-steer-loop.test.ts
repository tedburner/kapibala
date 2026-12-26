import { describe, expect, it, vi } from 'vitest';
import { HookRegistry } from '../src/extensibility/hooks/registry.js';
import { ToolExecutor } from '../src/runtime/executor/index.js';
import { AgentLoop } from '../src/runtime/loop/index.js';
import type { CanonicalMessage, SessionEvent } from '../src/types/index.js';
import { ScriptedProvider, makeEchoToolRegistry, makeUserMessage } from './helpers/mock.js';

describe('v0.1.18 AgentLoop mid-run Steer injection', () => {
  it('injects queued steer instruction cleanly at tool-result boundary before next model turn', async () => {
    const tools = makeEchoToolRegistry();
    const hooks = new HookRegistry();
    const steerQueue: string[] = ['请改用精简格式回答'];

    const provider = new ScriptedProvider([
      [
        { type: 'tool_call_start', id: 'call-1', name: 'echo' },
        { type: 'tool_call_delta', id: 'call-1', argumentChunk: '{"text":"hello"}' },
        { type: 'tool_call_finish', id: 'call-1', name: 'echo', input: { text: 'hello' } },
        {
          type: 'message_stop',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        },
      ],
      [
        { type: 'text_delta', text: '收到，已按精简格式回复。' },
        {
          type: 'message_stop',
          usage: { promptTokens: 20, completionTokens: 8, totalTokens: 28 },
        },
      ],
    ]);

    const onFeedbackMessage = vi.fn();
    const executor = new ToolExecutor({
      tools,
      hooks,
      rootDir: process.cwd(),
      mode: () => 'Auto',
    });

    const loop = new AgentLoop({
      provider,
      executor,
      tools,
      hooks,
      onFeedbackMessage,
      consumeSteerMessages: () => steerQueue.splice(0),
      getMode: () => 'Auto',
    });

    const history: CanonicalMessage[] = [makeUserMessage('先执行工具')];
    const events: SessionEvent[] = [];
    for await (const evt of loop.run(history)) {
      events.push(evt);
    }

    expect(provider.requests).toHaveLength(2);
    expect(onFeedbackMessage).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'step_log' && e.log.stage === 'steer_injected')).toBe(
      true,
    );
    const turn2Texts = provider.requests[1]!.filter((m) => m.role === 'user')
      .flatMap((m) => m.content)
      .filter((b) => b.type === 'text')
      .map((b) => b.text);
    expect(turn2Texts).toContain('请改用精简格式回答');
  });
});
