import { describe, expect, it } from 'vitest';
import {
  StreamJsonRenderer,
  assertBudgetPricingReady,
  installStdoutRuntimeGuard,
  parseHeadlessCliOptions,
  sanitizeHeadlessSummary,
} from '../src/ui/stream-json.js';

describe('M2 headless stream-json & stdout runtime guard', () => {
  it('routes non-protocol stdout writes and console.log to stderr while keeping NDJSON lines pure', () => {
    const stdoutCaptured: string[] = [];
    const stderrCaptured: string[] = [];
    const origOut = process.stdout.write;
    const origErr = process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutCaptured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrCaptured.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const guard = installStdoutRuntimeGuard();
    try {
      console.log('startup noise');
      process.stdout.write('stray output');
      guard.writeJsonLine({ type: 'init', schemaVersion: 1 });
    } finally {
      guard.uninstall();
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }

    expect(stdoutCaptured).toEqual(['{"type":"init","schemaVersion":1}\n']);
    expect(stderrCaptured.join('')).toContain('stray output');
  });

  it('omits thinking deltas by default, redacts secrets, and enforces fail-closed USD budget pricing', () => {
    const lines: Record<string, unknown>[] = [];
    const renderer = new StreamJsonRenderer({
      format: 'stream-json',
      guard: {
        writeJsonLine: (p) => lines.push(p),
        uninstall: () => {},
      },
      includeThinking: false,
      budgetUsd: 0.01,
    });
    renderer.render({ type: 'thinking_delta', thinking: 'secret thought' } as never);
    renderer.render({ type: 'text_delta', text: 'hello' } as never);
    renderer.render({
      type: 'turn_finish',
      turn: 1,
      usage: { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000 },
      metrics: {},
    } as never);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ type: 'delta', channel: 'text', content: 'hello' });
    renderer.emitResult('completed', 0, 40_000);
    expect(lines[1]).toMatchObject({ budgetUsd: 0.01, costUsd: 0.04 });

    expect(sanitizeHeadlessSummary('token sk-1234567890abcdef')).toBe('token [REDACTED]');
    expect(() => assertBudgetPricingReady(undefined, 1)).toThrow(/USD-priced/);
    expect(() =>
      assertBudgetPricingReady({ currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2 }, 1),
    ).toThrow(/USD-priced/);
    expect(() => parseHeadlessCliOptions({ outputFormat: 'xml' })).toThrow(
      /Invalid --output-format/,
    );
  });
});
