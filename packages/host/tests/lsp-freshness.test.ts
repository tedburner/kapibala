import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession } from '@kiturone/kapibala';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyPatchTool } from '../../core/src/capabilities/tools/builtin/patch.js';
import { ToolRegistry } from '../../core/src/capabilities/tools/registry.js';
import { HookRegistry } from '../../core/src/extensibility/hooks/registry.js';
import { ToolExecutor } from '../../core/src/runtime/executor/index.js';
import { collectDiagnostics } from '../src/host/lsp/client.js';
import type { LspClientResult } from '../src/host/lsp/client.js';
import { attachPostEditDiagnostics } from '../src/host/lsp/hook.js';
import { LspService } from '../src/host/lsp/service.js';

vi.mock('../src/host/lsp/client.js', () => ({ collectDiagnostics: vi.fn() }));

const mockedCollect = vi.mocked(collectDiagnostics);

let root: string;
let project: string;
let previousPath: string | undefined;

/** 客户端已被替换，夹具只需满足各平台的文件名、权限和启动目标预检。 */
function writeLauncher(directory: string): void {
  const windows = process.platform === 'win32';
  const launcher = windows ? 'typescript-language-server.exe' : 'typescript-language-server';
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, launcher), windows ? 'MZ' : '#!/bin/sh\nexit 1\n', {
    mode: 0o755,
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-lsp-fresh-'));
  project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'a.ts'), 'const a = 1;');
  // 注册表只做 PATH 查找；客户端已被 mock，脚本内容不会真正执行。
  const bin = path.join(root, 'bin');
  writeLauncher(bin);
  previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`;
  mockedCollect.mockReset();
});

afterEach(() => {
  process.env.PATH = previousPath;
  fs.rmSync(root, { recursive: true, force: true });
});

function service(): LspService {
  const instance = new LspService({
    homeDirectory: root,
    projectRoot: project,
    diagnoseTimeoutMs: 500,
  });
  instance.approve('typescript');
  return instance;
}

/** 通过真实工具执行与结果闭合路径触发挂载的 LSP 钩子。 */
function executePatch(patchLines: string[]) {
  const tools = new ToolRegistry();
  tools.register(applyPatchTool);
  const hooks = new HookRegistry();
  attachPostEditDiagnostics({ hooks } as unknown as AgentSession, service(), project);
  const executor = new ToolExecutor({ tools, hooks, rootDir: project, mode: 'FullAccess' });
  return executor.executeOne({
    type: 'tool_use',
    id: 'multi-file-patch',
    name: 'apply_patch',
    input: { patch: ['*** Begin Patch', ...patchLines, '*** End Patch'].join('\n') },
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('lsp freshness and incomplete semantics', () => {
  it('diagnoses files created or moved by apply_patch and skips deleted files', async () => {
    mockedCollect.mockResolvedValue({
      diagnostics: [{ severity: 'error', line: 1, character: 1, message: 'Check this file' }],
    });
    fs.writeFileSync(path.join(project, 'old.ts'), 'const old = 1;\n');
    fs.writeFileSync(path.join(project, 'obsolete.ts'), 'const obsolete = 1;\n');
    const result = await executePatch([
      '*** Add File: fresh.ts',
      '+const fresh = 1;',
      '*** Update File: old.ts',
      '*** Move to: moved.ts',
      '@@',
      '-const old = 1;',
      '+const moved = 2;',
      '*** Delete File: obsolete.ts',
    ]);

    expect(result.isError).toBe(false);
    expect(
      mockedCollect.mock.calls.map(([input]) => [path.basename(input.filePath), input.content]),
    ).toEqual([
      ['fresh.ts', 'const fresh = 1;\n'],
      ['moved.ts', 'const moved = 2;\n'],
    ]);
    expect(result.content).toContain('<diagnostics file="fresh.ts"');
    expect(result.content).toContain('<diagnostics file="moved.ts"');
  });

  it('keeps unsupported files out of the patch diagnostic budget and reports remaining files', async () => {
    mockedCollect.mockResolvedValue({ diagnostics: [] });
    const result = await executePatch([
      '*** Add File: notes.md',
      '+Example notes',
      ...['b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'].flatMap((file) => [
        `*** Add File: ${file}`,
        '+const value = 1;',
      ]),
    ]);

    expect(result.isError).toBe(false);
    expect(mockedCollect.mock.calls.map(([input]) => path.basename(input.filePath))).toEqual([
      'b.ts',
      'c.ts',
      'd.ts',
      'e.ts',
    ]);
    expect(result.content).toContain('本次最多检查 4 个改动文件');
  });

  it('keeps failure counts scoped to the resolved launcher for a language', async () => {
    const instance = service();
    const file = path.join(project, 'a.ts');
    mockedCollect.mockRejectedValue(new Error('LSP diagnostics timed out'));
    for (let i = 0; i < 3; i++) await instance.diagnose(file, 'const a = 1;');
    const old = instance.snapshot().servers.find((server) => server.languageId === 'typescript');
    expect(old).toMatchObject({ disabled: true, approved: true });

    const originalPath = process.env.PATH;
    const newBin = path.join(root, 'new-bin');
    writeLauncher(newBin);
    process.env.PATH = `${newBin}${path.delimiter}${originalPath}`;
    const replacement = instance
      .snapshot()
      .servers.find((server) => server.languageId === 'typescript');
    expect(replacement?.digest).not.toBe(old?.digest);
    expect(replacement).toMatchObject({ disabled: false, approved: false });
    await expect(instance.diagnose(file, 'const a = 1;')).resolves.toMatchObject({
      skipped: 'not-approved',
    });
    instance.approve('typescript');
    mockedCollect.mockResolvedValue({ diagnostics: [] });
    await expect(instance.diagnose(file, 'const a = 1;')).resolves.toEqual({
      languageId: 'typescript',
      diagnostics: [],
    });

    process.env.PATH = originalPath;
    await expect(instance.diagnose(file, 'const a = 1;')).resolves.toMatchObject({
      skipped: 'circuit-open',
    });
    expect(mockedCollect).toHaveBeenCalledTimes(4);
  });

  it('lets the user retry the same launcher by explicitly approving it again', async () => {
    const instance = service();
    const file = path.join(project, 'a.ts');
    mockedCollect.mockRejectedValue(new Error('LSP diagnostics timed out'));
    for (let i = 0; i < 3; i++) await instance.diagnose(file, 'const a = 1;');
    await expect(instance.diagnose(file, 'const a = 1;')).resolves.toMatchObject({
      skipped: 'circuit-open',
    });

    instance.approve('typescript');
    mockedCollect.mockResolvedValue({ diagnostics: [] });
    await expect(instance.diagnose(file, 'const a = 1;')).resolves.toEqual({
      languageId: 'typescript',
      diagnostics: [],
    });
    expect(mockedCollect).toHaveBeenCalledTimes(4);
  });

  it('drops diagnostics produced for an older edit when a newer edit already arrived', async () => {
    const first = deferred<LspClientResult>();
    const second = deferred<LspClientResult>();
    mockedCollect.mockImplementationOnce(() => first.promise);
    mockedCollect.mockImplementationOnce(() => second.promise);
    const instance = service();
    const file = path.join(project, 'a.ts');

    const older = instance.diagnose(file, 'const a = 1;');
    await vi.waitFor(() => expect(mockedCollect).toHaveBeenCalledTimes(1));
    const newer = instance.diagnose(file, 'const a = 2;');

    first.resolve({
      diagnostics: [{ severity: 'error', line: 1, character: 1, message: 'stale error' }],
    });
    expect((await older).diagnostics).toEqual([]);

    await vi.waitFor(() => expect(mockedCollect).toHaveBeenCalledTimes(2));
    second.resolve({
      diagnostics: [{ severity: 'error', line: 2, character: 1, message: 'fresh error' }],
    });
    const outcome = await newer;
    expect(outcome.skipped).toBeUndefined();
    expect(outcome.diagnostics).toEqual([
      { severity: 'error', line: 2, character: 1, message: 'fresh error' },
    ]);
  });

  it('marks timeouts as incomplete instead of silently reporting zero diagnostics', async () => {
    mockedCollect.mockRejectedValue(new Error('LSP diagnostics timed out'));
    const instance = service();
    const file = path.join(project, 'a.ts');

    const outcome = await instance.diagnose(file, 'const a = 1;');
    expect(outcome.skipped).toBe('timeout');
    expect(outcome.diagnostics).toEqual([]);

    const handlers: Array<
      (ctx: unknown, call: unknown, result: unknown) => Promise<{ additionalContext?: string }>
    > = [];
    const session = {
      hooks: {
        on: (_event: string, handler: (typeof handlers)[number]) => {
          handlers.push(handler);
        },
      },
    } as unknown as AgentSession;
    attachPostEditDiagnostics(session, instance, project);
    const block = await handlers[0]!({}, { name: 'write_file', input: { path: 'a.ts' } }, {});
    expect(block.additionalContext).toBeDefined();
    expect(block.additionalContext).toContain('reason="timeout"');
    expect(block.additionalContext).toContain('[LSP 诊断未完成: timeout，不代表检查通过]');
  });

  it('rechecks a queued diagnostic after the server approval is revoked', async () => {
    const first = deferred<LspClientResult>();
    mockedCollect.mockImplementationOnce(() => first.promise);
    const instance = service();
    const anotherFile = path.join(project, 'b.ts');
    fs.writeFileSync(anotherFile, 'const b = 1;');

    const running = instance.diagnose(path.join(project, 'a.ts'), 'const a = 1;');
    await vi.waitFor(() => expect(mockedCollect).toHaveBeenCalledTimes(1));
    const pending = instance.diagnose(anotherFile, 'const b = 1;');
    instance.revoke('typescript');
    first.resolve({ diagnostics: [] });

    await running;
    await expect(pending).resolves.toMatchObject({ skipped: 'not-approved' });
    expect(mockedCollect).toHaveBeenCalledTimes(1);
  });

  it('renders unversioned diagnostics and only marks failure reasons as incomplete', () => {
    const instance = service();
    const rendered = instance.renderForModel('a.ts', [
      { severity: 'error', line: 3, character: 7, message: 'boom' },
    ]);
    expect(rendered).toContain('<diagnostics file="a.ts" unversioned="true">');
    expect(rendered).toContain('3:7 error: boom');
    expect(instance.renderIncomplete('a.ts', 'disabled')).toBeUndefined();
    expect(instance.renderIncomplete('a.ts', 'not-approved')).toBeUndefined();
    expect(instance.renderIncomplete('a.ts', 'server-exited')).toContain(
      'status="incomplete" reason="server-exited"',
    );
  });
});
