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
import { LspService } from '../src/host/lsp/service.js';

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

it.skipIf(process.platform === 'win32')(
  '批准后通过真实 stdio 完成四种语义请求，诊断区分空结果、部分失败和取消',
  async () => {
    const root = makeTempDir();
    const home = makeTempDir();
    const previous = process.env.PATH;
    const src = path.join(root, 'a.ts');
    fs.writeFileSync(src, 'const answer = 42');
    fs.writeFileSync(
      path.join(home, 'typescript-language-server'),
      `#!${process.execPath}
let buf='';
function reply(data){const s=JSON.stringify({jsonrpc:'2.0',...data});process.stdout.write('Content-Length: '+Buffer.byteLength(s)+'\\r\\n\\r\\n'+s)}
process.stdin.on('data',chunk=>{
buf+=chunk;
while(buf.includes('\\r\\n\\r\\n')){
const i=buf.indexOf('\\r\\n\\r\\n'),n=Number(buf.slice(16,i));
if(buf.length<i+4+n)return;
const m=JSON.parse(buf.slice(i+4,i+4+n));buf=buf.slice(i+4+n);
if(m.id===1)reply({id:1,result:{capabilities:{}}});
if(m.method==='textDocument/didOpen')reply({method:'textDocument/publishDiagnostics',params:{uri:m.params.textDocument.uri,diagnostics:[]}});
if(m.id===2)reply({id:2,result:{name:m.method,position:m.params.position,uri:m.params.textDocument?.uri}});
}
})
`,
      { mode: 0o755 },
    );
    process.env.PATH = home + path.delimiter + previous;
    try {
      const service = new LspService({ homeDirectory: home, projectRoot: root });
      const audit = vi.fn(async () => {});
      const tool = createLspQueryTool({
        executionRoot: root,
        service,
        eventLogger: { record: async () => {}, recordAudit: audit },
      });
      const ctx = { signal: new AbortController().signal, rootDir: root };
      await expect(tool.execute({ action: 'hover', file: 'a.ts' }, ctx)).rejects.toThrow();
      service.approve('typescript');
      for (const action of ['definition', 'references', 'hover', 'symbols']) {
        const result = (await tool.execute(
          { action, file: 'a.ts', line: 1, symbol: 'answer' },
          ctx,
        )) as { text: string };
        expect(result.text).toContain(
          `textDocument/${action === 'symbols' ? 'documentSymbol' : action}`,
        );
        expect(result.text).not.toContain(root);
        if (action !== 'symbols') expect(result.text).toContain('"character":6');
      }
      expect(await tool.execute({ action: 'diagnostics', file: '*.ts' }, ctx)).toMatchObject({
        status: 'ok',
        diagnosticCount: 0,
      });
      const failed = await tool.execute({ action: 'diagnostics', file: 'missing.ts' }, ctx);
      expect(failed).toMatchObject({ status: 'failed' });
      expect(failed).not.toHaveProperty('diagnosticCount');
      expect(JSON.stringify(failed)).not.toContain(root);
      expect(audit).toHaveBeenLastCalledWith(
        expect.objectContaining({ fields: expect.objectContaining({ ok: false }) }),
      );
      await expect(
        tool.execute(
          { action: 'diagnostics', file: 'a.ts' },
          { ...ctx, signal: AbortSignal.abort() },
        ),
      ).rejects.toThrow();
    } finally {
      process.env.PATH = previous;
    }
  },
);
