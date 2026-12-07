import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InsightsService } from '../src/host/insights/index.js';

const NOW = new Date('2026-12-04T10:00:00+08:00').getTime();
let root: string;
let sessions: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-insights-'));
  sessions = path.join(root, '.kapibala', 'sessions', 'proj-1');
  fs.mkdirSync(sessions, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function writeSession(name: string, extra = ''): string {
  const file = path.join(sessions, name);
  const content =
    line({ type: 'header', timestamp: NOW - 60_000, payload: { conversationId: 's1' } }) +
    line({
      type: 'message',
      timestamp: NOW - 50_000,
      payload: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.ts' } },
          { type: 'tool_use', id: 'c2', name: 'run_command', input: { command: 'false' } },
        ],
      },
    }) +
    line({
      type: 'message',
      timestamp: NOW - 40_000,
      payload: { role: 'tool', content: [{ type: 'tool_result', toolUseId: 'c1', content: 'ok' }] },
    }) +
    line({
      type: 'message',
      timestamp: NOW - 30_000,
      payload: {
        role: 'tool',
        content: [{ type: 'tool_result', toolUseId: 'c2', content: 'boom', isError: true }],
      },
    }) +
    line({
      type: 'usage',
      timestamp: NOW - 20_000,
      payload: {
        attemptId: 'a1',
        modelId: 'deepseek-flash',
        usage: { promptTokens: 1000, completionTokens: 100, cachedPromptTokens: 500 },
      },
    }) +
    // 同一 attempt 重复写入绝不翻倍。
    line({
      type: 'usage',
      timestamp: NOW - 20_000,
      payload: {
        attemptId: 'a1',
        modelId: 'deepseek-flash',
        usage: { promptTokens: 1000, completionTokens: 100, cachedPromptTokens: 500 },
      },
    }) +
    extra;
  fs.writeFileSync(file, content);
  return file;
}

function createService(): InsightsService {
  return new InsightsService({
    homeDirectory: root,
    sessionsDirectory: path.join(root, '.kapibala', 'sessions'),
    resolvePricing: (modelId) =>
      modelId === 'deepseek-flash'
        ? { currency: 'CNY', inputPerMillion: 1, cacheReadPerMillion: 0.1, outputPerMillion: 2 }
        : undefined,
    now: () => NOW,
  });
}

describe('insights derived cache', () => {
  it('aggregates tokens, cache rate, cost, tools and idempotent attempt accounting', () => {
    writeSession('s1.jsonl');
    const service = createService();
    const first = service.snapshot(7);
    expect(first.totals.promptTokens).toBe(1000);
    expect(first.totals.completionTokens).toBe(100);
    expect(first.totals.tokens).toBe(1100);
    expect(first.totals.sessions).toBe(1);
    expect(first.totals.subagents).toBe(0);
    expect(first.cacheHitRate).toBeCloseTo(0.5);
    // (1000-500)*1 + 500*0.1 + 100*2 = 750 微元。
    expect(first.costMicrosByCurrency.CNY).toBe(750);
    expect(first.tools).toEqual([
      { name: 'read_file', calls: 1, successes: 1, successRate: 1 },
      { name: 'run_command', calls: 1, successes: 0, successRate: 0 },
    ]);
    expect(first.heatmap).toHaveLength(7);
    const second = service.snapshot(7);
    expect(second.totals.tokens).toBe(1100);
  });

  it('incrementally consumes appended complete lines and skips a partial tail', () => {
    const file = writeSession('s1.jsonl');
    const service = createService();
    expect(service.snapshot(1).totals.tokens).toBe(1100);
    fs.appendFileSync(
      file,
      JSON.stringify({
        type: 'usage',
        timestamp: NOW - 10_000,
        payload: {
          attemptId: 'a2',
          modelId: 'deepseek-flash',
          usage: { promptTokens: 200, completionTokens: 20 },
        },
      }),
    );
    // 半行不计数。
    expect(service.snapshot(1).totals.tokens).toBe(1100);
    fs.appendFileSync(file, '\n');
    expect(service.snapshot(1).totals.tokens).toBe(1320);
  });

  it('preserves the pending tool transaction across incremental scans', () => {
    const file = path.join(sessions, `${NOW}_tool-session.jsonl`);
    fs.writeFileSync(
      file,
      line({ type: 'header', timestamp: NOW, payload: { conversationId: 'tool-session' } }) +
        line({
          type: 'message',
          timestamp: NOW,
          payload: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call-1', name: 'read_file' }],
          },
        }),
    );
    expect(createService().snapshot(1).tools).toEqual([]);

    fs.appendFileSync(
      file,
      line({
        type: 'message',
        timestamp: NOW,
        payload: {
          role: 'tool',
          content: [{ type: 'tool_result', toolUseId: 'call-1', isError: true }],
        },
      }),
    );
    const service = createService();
    const incremental = service.snapshot(1);
    expect(incremental.tools).toEqual([
      { name: 'read_file', calls: 1, successes: 0, successRate: 0 },
    ]);
    expect(incremental.tools).toEqual(service.rebuild(1).tools);
  });

  it('preserves a recorded historical charge when rebuilding with current prices', () => {
    writeSession(
      's1.jsonl',
      line({
        type: 'usage',
        timestamp: NOW,
        payload: {
          attemptId: 'historic-charge',
          modelId: 'deepseek-flash',
          usage: { promptTokens: 500, completionTokens: 100 },
          costMicros: 16,
          currency: 'USD',
        },
      }),
    );

    expect(createService().rebuild(1).costMicrosByCurrency).toEqual({ CNY: 750, USD: 16 });
  });

  it('keeps the header identity when a session with a timestamped filename grows', () => {
    const file = writeSession(`${NOW}_s1.jsonl`);
    expect(createService().snapshot(1).totals.sessions).toBe(1);
    fs.appendFileSync(
      file,
      line({ type: 'message', timestamp: NOW, payload: { role: 'user', content: [] } }),
    );
    expect(createService().snapshot(1).totals.sessions).toBe(1);
  });

  it('counts subagent sessions and rebuilds a corrupted cache from JSONL', () => {
    writeSession('s1.jsonl');
    const subagent = path.join(sessions, 's2.jsonl');
    fs.writeFileSync(
      subagent,
      line({
        type: 'header',
        timestamp: NOW - 60_000,
        payload: { conversationId: 's2', delegation: { parent: 's1' } },
      }),
    );
    const service = createService();
    expect(service.snapshot(7).totals.subagents).toBe(1);
    const indexFile = path.join(root, '.kapibala', 'insights', 'daily-index.json');
    fs.writeFileSync(indexFile, '{broken');
    // 损坏索引先隔离再重建，结算仍成功。
    const settled = service.snapshot(7);
    expect(settled.totals.tokens).toBe(1100);
    expect(fs.readdirSync(path.dirname(indexFile)).some((name) => name.includes('.corrupt-'))).toBe(
      true,
    );
    const rebuilt = service.rebuild(7);
    expect(rebuilt.totals.tokens).toBe(1100);
    expect(`${rebuilt.totals.sessions}`).toBe('2');
  });

  it('keeps two process instances serialized through the shared index without double counting', () => {
    const file = writeSession('s1.jsonl');
    // CLI 与桌面各自持有服务实例（等价于两个进程），共享同一 daily-index 文件。
    const cli = createService();
    const desktop = createService();

    expect(cli.snapshot(7).totals.tokens).toBe(1100);
    // 第二个实例必须复用磁盘水位，而不是从头重扫导致翻倍。
    expect(desktop.snapshot(7).totals.tokens).toBe(1100);
    expect(desktop.snapshot(7).totals.sessions).toBe(1);

    fs.appendFileSync(
      file,
      line({
        type: 'usage',
        timestamp: NOW - 10_000,
        payload: {
          attemptId: 'a2',
          modelId: 'deepseek-flash',
          usage: { promptTokens: 200, completionTokens: 20 },
        },
      }),
    );
    // 任一实例结算后，另一实例立即看到新增用量且不重复入账。
    cli.settle();
    expect(desktop.snapshot(7).totals.tokens).toBe(1320);
    desktop.settle();
    expect(cli.snapshot(7).totals.tokens).toBe(1320);

    const indexFile = path.join(root, '.kapibala', 'insights', 'daily-index.json');
    expect(fs.existsSync(`${indexFile}.lock`)).toBe(false);
  });
});
