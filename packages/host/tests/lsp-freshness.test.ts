import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession } from '@kiturone/kapibala';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectDiagnostics } from '../src/host/lsp/client.js';
import type { LspClientResult } from '../src/host/lsp/client.js';
import { attachPostEditDiagnostics } from '../src/host/lsp/hook.js';
import { LspService } from '../src/host/lsp/service.js';

vi.mock('../src/host/lsp/client.js', () => ({ collectDiagnostics: vi.fn() }));

const mockedCollect = vi.mocked(collectDiagnostics);

let root: string;
let project: string;
let previousPath: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-lsp-fresh-'));
  project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'a.ts'), 'const a = 1;');
  // 注册表只做 PATH 查找；客户端已被 mock，脚本内容不会真正执行。
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const fake = path.join(bin, 'typescript-language-server');
  fs.writeFileSync(fake, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(fake, 0o755);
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
