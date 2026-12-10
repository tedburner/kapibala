import { PassThrough, Writable } from 'node:stream';
import type { AgentSession, SessionEvent } from '@kiturone/kapibala';
import { describe, expect, it, vi } from 'vitest';
import { CliInputCoordinator } from '../src/input-coordinator.js';
import { runOneShot } from '../src/oneshot.js';

function makeSession(events: SessionEvent[]): AgentSession {
  return {
    async *run() {
      for (const event of events) yield event;
    },
    destroy: vi.fn(async () => undefined),
  } as unknown as AgentSession;
}

describe('runOneShot', () => {
  it.each(['text', 'json', 'stream-json'] as const)(
    '%s applies the same budget before the next model request',
    async (outputFormat) => {
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const lines: Record<string, unknown>[] = [];
      try {
        for (const needsAnotherTurn of [false, true]) {
          let requests = 0;
          const session = {
            getActiveProfile: () => ({
              pricing: { currency: 'USD', inputPerMillion: 2, outputPerMillion: 4 },
            }),
            async *run() {
              yield { type: 'turn_start', turn: 1 };
              requests++;
              yield {
                type: 'turn_finish',
                turn: 1,
                usage: { promptTokens: 1, completionTokens: 1 },
                metrics: { costMicros: 20_000, currency: 'USD' },
              };
              if (needsAnotherTurn) {
                yield { type: 'turn_start', turn: 2 };
                requests++;
              }
            },
            destroy: vi.fn(async () => undefined),
          } as unknown as AgentSession;

          expect(
            await runOneShot({
              session,
              prompt: 'test',
              outputFormat,
              sandboxKind: 'none',
              maxBudgetUsd: 0.01,
              stdoutGuard: { writeJsonLine: (event) => lines.push(event), uninstall: () => {} },
            }),
          ).toBe(needsAnotherTurn ? 3 : 0);
          expect(requests).toBe(1);
          if (outputFormat !== 'text') {
            expect(lines.at(-1)).toMatchObject({
              type: 'result',
              budgetUsd: 0.01,
              costUsd: 0.02,
              outcome: needsAnotherTurn ? 'budget_exceeded' : 'completed',
            });
          }
        }
      } finally {
        write.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'aborts on terminal Ctrl+C and waits for cleanup (prior question: %s)',
    async (priorQuestion) => {
      const input = new PassThrough();
      const output = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      const coordinator = new CliInputCoordinator({
        input,
        output,
        interactive: true,
        terminal: true,
      });
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const cleanup = new Promise<void>((resolve) => {
        release = resolve;
      });
      let signal: AbortSignal | undefined;
      const session = {
        async *run(_prompt: string, options: { signal: AbortSignal }) {
          signal = options.signal;
          started();
          await cleanup;
          yield { type: 'text_delta' as const, text: '' };
        },
        destroy: vi.fn(async () => undefined),
      } as unknown as AgentSession;
      let running: Promise<number> | undefined;
      try {
        if (priorQuestion) {
          const answer = coordinator.question('approval: ');
          input.write('1\n');
          await answer;
        }
        running = runOneShot({ session, prompt: 'test', inputCoordinator: coordinator });
        await ready;
        input.write('\x03');
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(signal?.aborted).toBe(true);
        expect(session.destroy).not.toHaveBeenCalled();
        release();
        expect(await running).toBe(130);
        expect(session.destroy).toHaveBeenCalledOnce();
      } finally {
        release();
        await running;
        coordinator.close();
        write.mockRestore();
      }
    },
  );

  it('returns a non-zero status when the session emits an error event', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const status = await runOneShot({
        session: makeSession([{ type: 'error', error: new Error('failed') }]),
        prompt: 'test',
      });
      expect(status).toBe(1);
    } finally {
      write.mockRestore();
    }
  });

  it('returns zero for a successful event stream', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const status = await runOneShot({ session: makeSession([]), prompt: 'test' });
      expect(status).toBe(0);
    } finally {
      write.mockRestore();
    }
  });
});
