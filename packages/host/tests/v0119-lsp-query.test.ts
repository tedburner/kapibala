import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LspDiagnosticsStore } from '../src/host/lsp/diagnostics-stream.js';
import {
  createLspQueryTool,
  resolveSymbolColumn,
  retryOnContentModified,
} from '../src/host/lsp/query-tool.js';
import type { LspService } from '../src/host/lsp/service.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-lsp-q-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.19 M3: LSP 主动只读查询工具与实时诊断聚合流', () => {
  it('resolveSymbolColumn 准确解析标识符边界与 #N 出现次序', () => {
    const line = '  const fooBar = foo(1) + foo(2);';
    expect(resolveSymbolColumn(line, 'foo')).toBe(18);
    expect(resolveSymbolColumn(line, 'foo#2')).toBe(27);
    expect(resolveSymbolColumn(line)).toBe(3);
  });

  it('retryOnContentModified 在 -32801 瞬态错误后退避重试并成功返回', async () => {
    let calls = 0;
    const result = await retryOnContentModified(async () => {
      calls++;
      if (calls < 3) {
        const err = Object.assign(new Error('ContentModified'), { code: -32801 });
        throw err;
      }
      return 'recovered';
    });
    expect(result).toBe('recovered');
    expect(calls).toBe(3);
  });

  it('lsp_query 诊断结果实时同步进 LspDiagnosticsStore 并生成 Agent 修复提示', async () => {
    const root = makeTempDir();
    const target = path.join(root, 'src.ts');
    fs.writeFileSync(target, 'export const answer: number = "oops";\n', 'utf8');

    const store = new LspDiagnosticsStore(root);
    const updates: number[] = [];
    const unsub = store.subscribe((view) => updates.push(view.errorCount));

    const fakeService = {
      snapshot: () => ({ projectRootDigest: 'abc', enabled: true, servers: [] }),
      diagnose: vi.fn(async () => ({
        diagnostics: [
          {
            line: 1,
            character: 14,
            severity: 'error' as const,
            message: 'Type string is not assignable to type number',
          },
        ],
      })),
      renderForModel: (_rel: string, diags: Array<{ message: string }>) =>
        `<diagnostics>${diags[0]?.message}</diagnostics>`,
      renderIncomplete: () => undefined,
    } as unknown as LspService;

    const tool = createLspQueryTool({
      service: fakeService,
      executionRoot: root,
      diagnosticsStore: store,
      semanticProvider: {
        async query({ action, line, column }) {
          return `${action}@${line}:${column}`;
        },
      },
    });

    const ctx = { signal: new AbortController().signal, rootDir: root };
    const diagRes = (await tool.execute({ action: 'diagnostics', file: 'src.ts' }, ctx)) as {
      text: string;
      diagnosticCount: number;
    };
    expect(diagRes.diagnosticCount).toBe(1);
    expect(diagRes.text).toContain('TS2322'.slice(0, 0) || 'Type string');
    expect(updates).toEqual([1]);

    const prompt = store.formatForAgentPrompt();
    expect(prompt).toContain('src.ts:1:14');
    expect(prompt).toContain('Type string is not assignable to type number');

    const defRes = (await tool.execute(
      { action: 'definition', file: 'src.ts', line: 1, symbol: 'answer' },
      ctx,
    )) as { text: string };
    expect(defRes.text).toBe('definition@1:14');

    // P1 回归：批量诊断中单文件缺失不影响其他文件的诊断输出
    const batchRes = (await tool.execute(
      { action: 'diagnostics', files: ['src.ts', 'nonexistent.ts'] },
      ctx,
    )) as { text: string; diagnosticCount: number };
    expect(batchRes.diagnosticCount).toBe(1);
    expect(batchRes.text).toContain('nonexistent.ts: error');

    unsub();
  });
});
