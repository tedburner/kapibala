import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApprovalChannel, ApprovalRequest } from '../src/capabilities/security/approval.js';
import { inspectFileWriteTargets } from '../src/capabilities/security/escape-paths.js';
import { PathSandbox } from '../src/capabilities/security/sandbox.js';
import { builtinTools } from '../src/capabilities/tools/builtin/fs.js';
import { multiEditTool } from '../src/capabilities/tools/builtin/multi-edit.js';
import {
  applyPatchTool,
  extractPatchTargetPaths,
  parseV4APatch,
  seekSequence,
} from '../src/capabilities/tools/builtin/patch.js';
import { filterToolsForModel } from '../src/capabilities/tools/model-visibility.js';
import { ToolRegistry } from '../src/capabilities/tools/registry.js';
import { AgentSession } from '../src/context/session/index.js';
import { extractFileDetails } from '../src/context/summary.js';
import { HookRegistry } from '../src/extensibility/hooks/registry.js';
import type { ModelProfile, ModelProvider } from '../src/models/index.js';
import { ToolExecutor } from '../src/runtime/executor/index.js';
import type { CanonicalMessage, ModelEvent, ModelRequest } from '../src/types/index.js';

describe('M3.1 seekSequence 4-pass fuzzy matcher', () => {
  it('matches exact sequence on pass 1', () => {
    const lines = ['const a = 1;', 'const b = 2;', 'const c = 3;'];
    expect(seekSequence(lines, ['const b = 2;'], 0, false)).toBe(1);
  });

  it('matches ignoring trailing whitespace on pass 2', () => {
    const lines = ['function greet() {   ', '  return "hi";\t\t', '}'];
    expect(seekSequence(lines, ['function greet() {', '  return "hi";'], 0, false)).toBe(0);
  });

  it('matches ignoring leading and trailing whitespace on pass 3', () => {
    const lines = ['    if (ready) {', '        runTask();', '    }'];
    expect(seekSequence(lines, ['if (ready) {', '  runTask();', '}'], 0, false)).toBe(0);
  });

  it('matches normalizing Unicode smart quotes, dashes, and spaces on pass 4', () => {
    const lines = ['const title = “Kapibala\u00A0—\u3000Agent”;', 'const sub = ‘v0.1.7–M3’;'];
    expect(
      seekSequence(
        lines,
        ['const title = "Kapibala - Agent";', "const sub = 'v0.1.7-M3';"],
        0,
        false,
      ),
    ).toBe(0);
  });

  it('prioritizes end-of-file position when eof is true', () => {
    const lines = ['return 0;', '// middle', 'return 0;'];
    expect(seekSequence(lines, ['return 0;'], 0, true)).toBe(2);
  });

  it('M6: enforces clampedStart <= maxStart even when eof is true so End of File cannot overwrite earlier hunks', () => {
    const lines = ['line 1', 'line 2', 'line 3'];
    expect(seekSequence(lines, ['line 2', 'line 3'], 2, true)).toBe(-1);
    expect(seekSequence(lines, ['line 3'], 3, true)).toBe(-1);
    expect(seekSequence(lines, ['line 2', 'line 3'], 1, true)).toBe(1);
  });

  it('M6: skips bare blank separator lines before @@ / action headers / End Patch while keeping space-prefixed empty context lines', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '@@',
      ' line1',
      ' ',
      '-old1',
      '+new1',
      '',
      '@@',
      '-old2',
      '+new2',
      '',
      '*** Update File: b.ts',
      '@@',
      '-x',
      '+y',
      '',
      '*** End Patch',
    ].join('\n');

    const actions = parseV4APatch(patch);
    expect(actions).toHaveLength(2);
    const updateA = actions[0]!;
    expect(updateA.kind).toBe('update');
    if (updateA.kind === 'update') {
      expect(updateA.hunks).toHaveLength(2);
      // Hunk 1 keeps the space-prefixed `' '` empty context line, and strips the trailing separator `''` before `@@`
      expect(updateA.hunks[0]?.lines).toEqual([
        { kind: 'context', text: 'line1' },
        { kind: 'context', text: '' },
        { kind: 'remove', text: 'old1' },
        { kind: 'add', text: 'new1' },
      ]);
      // Hunk 2 strips the trailing separator `''` before `*** Update File: b.ts`
      expect(updateA.hunks[1]?.lines).toEqual([
        { kind: 'remove', text: 'old2' },
        { kind: 'add', text: 'new2' },
      ]);
    }
    const updateB = actions[1]!;
    if (updateB.kind === 'update') {
      // Strips trailing separator `''` before `*** End Patch`
      expect(updateB.hunks[0]?.lines).toEqual([
        { kind: 'remove', text: 'x' },
        { kind: 'add', text: 'y' },
      ]);
    }
  });
});

describe('M3.1 apply_patch V4A atomic engine', () => {
  let tempDir: string;
  let sandbox: PathSandbox;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m3-patch-'));
    sandbox = new PathSandbox({ workspaceRoot: tempDir });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('applies Add, Update (multi-hunk), Delete, and Move in a single patch and produces diff facts', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'update.ts'),
      'export const a = 1;\nexport const mid = true;\nexport const b = 2;\n',
      'utf-8',
    );
    fs.writeFileSync(path.join(tempDir, 'obsolete.ts'), 'export const old = true;\n', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'old-name.ts'), 'export const name = "old";\n', 'utf-8');

    const patch = [
      '*** Begin Patch',
      '*** Add File: src/added.ts',
      '+export const created = 42;',
      '+export const ready = true;',
      '*** Update File: update.ts',
      '@@',
      '-export const a = 1;',
      '+export const a = 10;',
      '@@',
      '-export const b = 2;',
      '+export const b = 20;',
      '*** Delete File: obsolete.ts',
      '*** Update File: old-name.ts',
      '*** Move to: src/new-name.ts',
      '@@',
      '-export const name = "old";',
      '+export const name = "new";',
      '*** End Patch',
    ].join('\n');

    const raw = await applyPatchTool.execute({ patch }, { rootDir: tempDir, sandbox });
    const converted = applyPatchTool.toExecutionResult!(raw);

    expect(fs.readFileSync(path.join(tempDir, 'src/added.ts'), 'utf-8')).toBe(
      'export const created = 42;\nexport const ready = true;\n',
    );
    expect(fs.readFileSync(path.join(tempDir, 'update.ts'), 'utf-8')).toBe(
      'export const a = 10;\nexport const mid = true;\nexport const b = 20;\n',
    );
    expect(fs.existsSync(path.join(tempDir, 'obsolete.ts'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, 'old-name.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(tempDir, 'src/new-name.ts'), 'utf-8')).toBe(
      'export const name = "new";\n',
    );

    const facts = converted.execution?.facts;
    expect(facts?.diff).toEqual({ additions: 5, deletions: 4 });
    expect(facts?.files).toHaveLength(4);
  });

  it('composes sequential operations on the same file in memory and rolls back zero bytes on later hunk mismatch', async () => {
    const fileA = path.join(tempDir, 'a.ts');
    const fileB = path.join(tempDir, 'b.ts');
    fs.writeFileSync(fileA, 'line1\nline2\n', 'utf-8');
    fs.writeFileSync(fileB, 'alpha\nbeta\n', 'utf-8');

    // First verify sequential overlay on the same file succeeds
    const validOverlayPatch = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '@@',
      '-line1',
      '+line1_v2',
      '*** Update File: a.ts',
      '@@',
      '-line1_v2',
      '+line1_v3',
      '*** End Patch',
    ].join('\n');
    await applyPatchTool.execute({ patch: validOverlayPatch }, { rootDir: tempDir, sandbox });
    expect(fs.readFileSync(fileA, 'utf-8')).toBe('line1_v3\nline2\n');

    // Now verify atomic rollback: a.ts hunk matches, b.ts hunk fails -> a.ts MUST NOT change on disk!
    const failingBatchPatch = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '@@',
      '-line1_v3',
      '+SHOULD_NOT_BE_WRITTEN',
      '*** Add File: should-not-exist.ts',
      '+nope',
      '*** Update File: b.ts',
      '@@',
      '-non_existent_line',
      '+changed',
      '*** End Patch',
    ].join('\n');

    await expect(
      applyPatchTool.execute({ patch: failingBatchPatch }, { rootDir: tempDir, sandbox }),
    ).rejects.toThrow(/Failed to find|not found|context/i);

    expect(fs.readFileSync(fileA, 'utf-8')).toBe('line1_v3\nline2\n');
    expect(fs.existsSync(path.join(tempDir, 'should-not-exist.ts'))).toBe(false);
    expect(fs.readFileSync(fileB, 'utf-8')).toBe('alpha\nbeta\n');
  });

  it('preserves UTF-8 BOM and CRLF line endings when updating files', async () => {
    const crlfBomPath = path.join(tempDir, 'win-bom.ts');
    fs.writeFileSync(crlfBomPath, '\uFEFFconst x = 1;\r\nconst y = 2;\r\n', 'utf-8');

    const patch = [
      '*** Begin Patch',
      '*** Update File: win-bom.ts',
      '@@',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 99;',
      '*** End Patch',
    ].join('\n');

    await applyPatchTool.execute({ patch }, { rootDir: tempDir, sandbox });
    const rawResult = fs.readFileSync(crlfBomPath, 'utf-8');
    expect(rawResult.startsWith('\uFEFF')).toBe(true);
    expect(rawResult).toBe('\uFEFFconst x = 1;\r\nconst y = 99;\r\n');
  });

  it('safely performs case-only rename (foo.ts -> Foo.ts) without deleting the renamed file', async () => {
    const lowerPath = path.join(tempDir, 'foo.ts');
    fs.writeFileSync(lowerPath, 'export const v = 1;\n', 'utf-8');

    const patch = [
      '*** Begin Patch',
      '*** Update File: foo.ts',
      '*** Move to: Foo.ts',
      '@@',
      '-export const v = 1;',
      '+export const v = 2;',
      '*** End Patch',
    ].join('\n');

    await applyPatchTool.execute({ patch }, { rootDir: tempDir, sandbox });

    const upperPath = path.join(tempDir, 'Foo.ts');
    expect(fs.existsSync(upperPath)).toBe(true);
    expect(fs.readFileSync(upperPath, 'utf-8')).toBe('export const v = 2;\n');
    const entries = fs.readdirSync(tempDir);
    expect(entries).toContain('Foo.ts');
    expect(entries).not.toContain('foo.ts');
  });

  it('M5: reports both destination and revived source path in files/diff when moving a.ts -> b.ts and adding new a.ts', async () => {
    fs.writeFileSync(path.join(tempDir, 'a.ts'), 'export const orig = 1;\n', 'utf-8');

    const patch = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '*** Move to: b.ts',
      '@@',
      '-export const orig = 1;',
      '+export const orig = 2;',
      '*** Add File: a.ts',
      '+export const fresh = true;',
      '+export const secondLine = 2;',
      '*** End Patch',
    ].join('\n');

    const raw = await applyPatchTool.execute({ patch }, { rootDir: tempDir, sandbox });
    const converted = applyPatchTool.toExecutionResult!(raw);

    expect(fs.readFileSync(path.join(tempDir, 'b.ts'), 'utf-8')).toBe('export const orig = 2;\n');
    expect(fs.readFileSync(path.join(tempDir, 'a.ts'), 'utf-8')).toBe(
      'export const fresh = true;\nexport const secondLine = 2;\n',
    );

    const files = converted.execution?.facts?.files ?? [];
    expect(files.map((f) => f.path).sort()).toEqual(['a.ts', 'b.ts']);
    expect(files.find((f) => f.path === 'b.ts')).toMatchObject({
      operation: 'move',
      previousPath: 'a.ts',
    });
    expect(files.find((f) => f.path === 'a.ts')).toMatchObject({
      operation: 'add',
      diff: { additions: 2, deletions: 0 },
    });
    expect(converted.execution?.facts?.diff).toEqual({ additions: 3, deletions: 1 });
  });
});

describe('M3.1 multi_edit atomic tool', () => {
  let tempDir: string;
  let sandbox: PathSandbox;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m3-multiedit-'));
    sandbox = new PathSandbox({ workspaceRoot: tempDir });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('applies sequential edits in memory including replace_all and preserves BOM/CRLF', async () => {
    const target = path.join(tempDir, 'service.ts');
    fs.writeFileSync(
      target,
      '\uFEFFconst token = "old";\r\nconsole.log(token);\r\nconst other = "old";\r\n',
      'utf-8',
    );

    const raw = await multiEditTool.execute(
      {
        path: 'service.ts',
        edits: [
          { old_string: '"old"', new_string: '"mid"', replace_all: true },
          { old_string: 'const token = "mid";', new_string: 'const token = "final";' },
        ],
      },
      { rootDir: tempDir, sandbox },
    );

    const updated = fs.readFileSync(target, 'utf-8');
    expect(updated).toBe(
      '\uFEFFconst token = "final";\r\nconsole.log(token);\r\nconst other = "mid";\r\n',
    );
    const execResult = multiEditTool.toExecutionResult!(raw);
    expect(execResult.execution?.facts?.diff).toEqual({ additions: 2, deletions: 2 });
  });

  it('aborts with zero disk writes when edit #3 fails or matches ambiguously', async () => {
    const target = path.join(tempDir, 'atomic.ts');
    const initial = 'const step1 = 1;\nconst dup = "x";\nconst dup2 = "x";\n';
    fs.writeFileSync(target, initial, 'utf-8');

    // Ambiguous match without replace_all on edit #2
    await expect(
      multiEditTool.execute(
        {
          path: 'atomic.ts',
          edits: [
            { old_string: 'const step1 = 1;', new_string: 'const step1 = 2;' },
            { old_string: '"x"', new_string: '"y"' },
          ],
        },
        { rootDir: tempDir, sandbox },
      ),
    ).rejects.toThrow(/occurs 2 times|multiple/i);

    expect(fs.readFileSync(target, 'utf-8')).toBe(initial);

    // Missing match on edit #3
    await expect(
      multiEditTool.execute(
        {
          path: 'atomic.ts',
          edits: [
            { old_string: 'const step1 = 1;', new_string: 'const step1 = 2;' },
            { old_string: '"x"', new_string: '"y"', replace_all: true },
            { old_string: 'DOES_NOT_EXIST', new_string: 'nope' },
          ],
        },
        { rootDir: tempDir, sandbox },
      ),
    ).rejects.toThrow(/not found/i);

    expect(fs.readFileSync(target, 'utf-8')).toBe(initial);
  });

  it('validates input bounds (1..50 edits, non-empty old_string, old_string !== new_string)', () => {
    expect(multiEditTool.validateInput?.({ path: 'a.ts', edits: [] })).toMatchObject({
      valid: false,
    });
    expect(
      multiEditTool.validateInput?.({
        path: 'a.ts',
        edits: [{ old_string: '', new_string: 'x' }],
      }),
    ).toMatchObject({ valid: false });
    expect(
      multiEditTool.validateInput?.({
        path: 'a.ts',
        edits: [{ old_string: 'same', new_string: 'same' }],
      }),
    ).toMatchObject({ valid: false });
    expect(
      multiEditTool.validateInput?.({
        path: 'a.ts',
        edits: Array.from({ length: 51 }, (_, i) => ({
          old_string: `a${i}`,
          new_string: `b${i}`,
        })),
      }),
    ).toMatchObject({ valid: false });
  });
});

describe('M3.1 multi-target write pre-check in approval.ts & summary.ts', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m3-approval-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('extracts all Add/Delete/Update/Move targets from apply_patch and hard-blocks protected zones without prompting even in FullAccess', async () => {
    const patchWithProtectedSecondTarget = [
      '*** Begin Patch',
      '*** Add File: src/safe.ts',
      '+export const ok = 1;',
      '*** Add File: .kapibala/permissions.json',
      '+{"rules":[]}',
      '*** End Patch',
    ].join('\n');

    expect(extractPatchTargetPaths(patchWithProtectedSecondTarget)).toEqual([
      'src/safe.ts',
      '.kapibala/permissions.json',
    ]);
    expect(parseV4APatch(patchWithProtectedSecondTarget)).toHaveLength(2);

    const check = inspectFileWriteTargets(
      'apply_patch',
      { patch: patchWithProtectedSecondTarget },
      tempDir,
    );
    expect(check.protectedTarget).toBe('.kapibala/permissions.json');

    let promptCalled = false;
    const approvalChannel: ApprovalChannel = {
      async requestApproval() {
        promptCalled = true;
        return 'allow_once';
      },
    };
    const registry = new ToolRegistry();
    for (const tool of builtinTools) registry.register(tool);

    const executor = new ToolExecutor({
      tools: registry,
      hooks: new HookRegistry(),
      rootDir: tempDir,
      workspaceRoot: tempDir,
      mode: 'FullAccess',
      approvalChannel,
    });

    const result = await executor.executeOne({
      type: 'tool_use',
      id: 'call-1',
      name: 'apply_patch',
      input: { patch: patchWithProtectedSecondTarget },
    });

    expect(promptCalled).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('PERMISSION_DENIED');
    expect(fs.existsSync(path.join(tempDir, 'src/safe.ts'))).toBe(false);
  });

  it('escalates escape-class targets (.github/workflows/**) in apply_patch to ask in Auto mode and surfaces impactedPaths', async () => {
    const escapePatch = [
      '*** Begin Patch',
      '*** Add File: src/index.ts',
      '+export const x = 1;',
      '*** Add File: .github/workflows/release.yml',
      '+name: Release',
      '*** End Patch',
    ].join('\n');

    let capturedRequest: ApprovalRequest | undefined;
    const approvalChannel: ApprovalChannel = {
      async requestApproval(req) {
        capturedRequest = req;
        return 'deny_once';
      },
    };
    const registry = new ToolRegistry();
    for (const tool of builtinTools) registry.register(tool);

    const executor = new ToolExecutor({
      tools: registry,
      hooks: new HookRegistry(),
      rootDir: tempDir,
      workspaceRoot: tempDir,
      mode: 'Auto',
      approvalChannel,
    });

    const result = await executor.executeOne({
      type: 'tool_use',
      id: 'call-2',
      name: 'apply_patch',
      input: { patch: escapePatch },
    });

    expect(result.isError).toBe(true);
    expect(capturedRequest).toBeDefined();
    expect(capturedRequest?.impactedPaths).toEqual([
      'src/index.ts',
      '.github/workflows/release.yml',
    ]);
  });

  it('records modifiedFiles for multi_edit and multi-file apply_patch in extractFileDetails', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/one.ts',
      '+1',
      '*** Update File: src/two.ts',
      '*** Move to: src/two-renamed.ts',
      '@@',
      '-old',
      '+new',
      '*** End Patch',
    ].join('\n');

    const history: CanonicalMessage[] = [
      {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'c1',
            name: 'multi_edit',
            source: 'builtin',
            executionRoot: tempDir,
            input: {
              path: 'src/multi.ts',
              edits: [{ old_string: 'a', new_string: 'b' }],
            },
          },
          {
            type: 'tool_use',
            id: 'c2',
            name: 'apply_patch',
            source: 'builtin',
            executionRoot: tempDir,
            input: { patch },
          },
        ],
      },
      {
        id: 'm2',
        role: 'tool',
        content: [
          { type: 'tool_result', toolUseId: 'c1', content: 'ok' },
          { type: 'tool_result', toolUseId: 'c2', content: 'ok' },
        ],
      },
    ];

    const details = extractFileDetails(history, tempDir);
    const modifiedPaths = details.modifiedFiles.map((f) => path.basename(f.path));
    expect(modifiedPaths).toEqual(['multi.ts', 'one.ts', 'two-renamed.ts']);
  });
});

describe('M3.1 filterToolsForModel & AgentSession dynamic visibility', () => {
  const gpt5ResponsesProfile: ModelProfile = {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    provider: 'openai-responses',
    modelName: 'gpt-5.4',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
  };

  const gpt5CompatibleProfile: ModelProfile = {
    id: 'custom-gpt5',
    name: 'Custom GPT-5',
    provider: 'openai-compatible',
    modelName: 'gpt-5-mini',
    baseURL: 'https://gateway.example.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
  };

  const gptOssProfile: ModelProfile = {
    id: 'gpt-oss',
    name: 'GPT-OSS 120B',
    provider: 'openai-compatible',
    modelName: 'gpt-oss-120b',
    baseURL: 'https://gateway.example.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
  };

  const claudeProfile: ModelProfile = {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    modelName: 'claude-sonnet-4-6',
    baseURL: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
  };

  it('exposes apply_patch + write_file (hiding edit_file & multi_edit) for GPT-5/6 and openai-responses, and vice versa for Claude/DeepSeek/gpt-oss', () => {
    const gpt5Names = filterToolsForModel(builtinTools, gpt5ResponsesProfile).map((t) => t.name);
    expect(gpt5Names).toContain('apply_patch');
    expect(gpt5Names).toContain('write_file');
    expect(gpt5Names).not.toContain('edit_file');
    expect(gpt5Names).not.toContain('multi_edit');

    const gpt5CompatNames = filterToolsForModel(builtinTools, gpt5CompatibleProfile).map(
      (t) => t.name,
    );
    expect(gpt5CompatNames).toContain('apply_patch');
    expect(gpt5CompatNames).not.toContain('edit_file');
    expect(gpt5CompatNames).not.toContain('multi_edit');

    const gptOssNames = filterToolsForModel(builtinTools, gptOssProfile).map((t) => t.name);
    expect(gptOssNames).toContain('edit_file');
    expect(gptOssNames).toContain('multi_edit');
    expect(gptOssNames).toContain('write_file');
    expect(gptOssNames).not.toContain('apply_patch');

    const claudeNames = filterToolsForModel(builtinTools, claudeProfile).map((t) => t.name);
    expect(claudeNames).toContain('edit_file');
    expect(claudeNames).toContain('multi_edit');
    expect(claudeNames).toContain('write_file');
    expect(claudeNames).not.toContain('apply_patch');
  });

  it('filters ModelRequest.tools and inspectContextAnatomy().visibleTools on model switch while keeping all 4 executable', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m3-routing-'));
    try {
      let seenTools: string[] = [];
      const makeFakeProvider = (name: string): ModelProvider => ({
        name,
        async *create(req: ModelRequest): AsyncIterable<ModelEvent> {
          seenTools = (req.tools ?? []).map((t) => t.name);
          yield { type: 'text_delta', text: 'done' };
          yield {
            type: 'message_stop',
            finishReason: 'stop',
            usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
          };
        },
        assembleToolResults(results) {
          return [{ role: 'tool', content: results }];
        },
      });

      const session = new AgentSession({
        workspaceRoot: tempDir,
        defaultProfile: claudeProfile,
        defaultProvider: makeFakeProvider('anthropic'),
        mode: 'Auto',
      });
      for (const tool of builtinTools) session.tools.register(tool);

      for await (const _ of session.run('hello claude')) {
        /* drain */
      }
      expect(seenTools).toContain('edit_file');
      expect(seenTools).toContain('multi_edit');
      expect(seenTools).not.toContain('apply_patch');

      const claudeAnatomy = await session.inspectContextAnatomy();
      expect(claudeAnatomy.visibleTools.map((t) => t.name)).toContain('multi_edit');
      expect(claudeAnatomy.visibleTools.map((t) => t.name)).not.toContain('apply_patch');

      // Switch to GPT-5.4 mid-session
      session.switchModel(gpt5ResponsesProfile, 'default', makeFakeProvider('openai-responses'));
      const gptAnatomy = await session.inspectContextAnatomy();
      expect(gptAnatomy.visibleTools.map((t) => t.name)).toContain('apply_patch');
      expect(gptAnatomy.visibleTools.map((t) => t.name)).not.toContain('edit_file');
      expect(gptAnatomy.visibleTools.map((t) => t.name)).not.toContain('multi_edit');

      for await (const _ of session.run('hello gpt5')) {
        /* drain */
      }
      expect(seenTools).toContain('apply_patch');
      expect(seenTools).not.toContain('edit_file');
      expect(seenTools).not.toContain('multi_edit');
      await session.destroy();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
