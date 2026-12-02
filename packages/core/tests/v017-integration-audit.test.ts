import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../src/capabilities/net/html-markdown.js';
import {
  computeApprovalBatchKey,
  evaluatePermissionRuleEntries,
  validatePermissionRule,
} from '../src/capabilities/security/rules.js';
import { classifyShellCommandClass } from '../src/capabilities/shell/command-class.js';
import { applyUpdateHunksToContent } from '../src/capabilities/tools/builtin/patch.js';
import { redactFetchedContent } from '../src/capabilities/tools/builtin/web-fetch.js';
import { isPathInside } from '../src/context/workspace.js';
import { ChildProcessRegistry } from '../src/runtime/process/registry.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.7 integration audit — Core security & runtime regressions', () => {
  it('blocks run_command deny bypasses via inline quotes, escapes, PowerShell casing, subshells, and $() chaining', () => {
    const denyCat = [
      {
        scope: 'global' as const,
        rule: {
          id: 'deny-cat',
          action: 'run_command',
          resource: 'cat *',
          effect: 'deny' as const,
          maxClass: 'read' as const,
        },
      },
    ];
    for (const command of ["c'a't .env", 'c\\at .env', '(cat .env)', '{ cat .env; }']) {
      const hit = evaluatePermissionRuleEntries(denyCat, {
        toolName: 'run_command',
        riskClass: 'read',
        shell: { command, interpreter: 'bash', cwd: '/repo' },
      });
      expect(hit?.decision, `expected deny for ${command}`).toBe('deny');
    }

    const psHit = evaluatePermissionRuleEntries(denyCat, {
      toolName: 'run_command',
      riskClass: 'read',
      shell: { command: 'CAT .env', interpreter: 'powershell', cwd: 'C:\\repo' },
    });
    expect(psHit?.decision).toBe('deny');

    const denyGitCommit = [
      {
        scope: 'global' as const,
        rule: {
          id: 'deny-commit',
          action: 'run_command',
          resource: 'git commit*',
          effect: 'deny' as const,
          maxClass: 'vcs-write' as const,
        },
      },
    ];
    expect(
      evaluatePermissionRuleEntries(denyGitCommit, {
        toolName: 'run_command',
        riskClass: 'vcs-write',
        shell: { command: "git 'commit' -m x", interpreter: 'bash', cwd: '/repo' },
      })?.decision,
    ).toBe('deny');

    const denyRm = [
      {
        scope: 'global' as const,
        rule: {
          id: 'deny-rm',
          action: 'run_command',
          resource: 'rm *',
          effect: 'deny' as const,
          maxClass: 'destructive' as const,
        },
      },
    ];
    for (const command of ['echo $(true); rm -rf /', '(rm -rf /)', '{ rm -rf /; }']) {
      expect(
        evaluatePermissionRuleEntries(denyRm, {
          toolName: 'run_command',
          riskClass: 'destructive',
          shell: { command, interpreter: 'bash', cwd: '/repo' },
        })?.decision,
        `expected deny for ${command}`,
      ).toBe('deny');
    }
  });

  it('classifies git grep -O / --open-files-in-pager and sort --compress-program as unknown (not read)', () => {
    const cwd = makeTempDir('kpbl-cmd-class-');
    expect(
      classifyShellCommandClass(
        {
          command: 'git grep -O "sh -c id" foo',
          interpreter: 'bash',
          cwd,
        },
        cwd,
      ),
    ).toBe('unknown');
    expect(
      classifyShellCommandClass(
        {
          command: 'git grep --open-files-in-pager=sh foo',
          interpreter: 'bash',
          cwd,
        },
        cwd,
      ),
    ).toBe('unknown');
    expect(
      classifyShellCommandClass(
        {
          command: 'sort --compress-program=sh data.txt',
          interpreter: 'bash',
          cwd,
        },
        cwd,
      ),
    ).toBe('unknown');
  });

  it('enforces project allow maxClass <= workspace-write directly inside Core rule evaluator', () => {
    const hit = evaluatePermissionRuleEntries(
      [
        {
          scope: 'project',
          rule: {
            id: 'proj-destructive',
            action: 'run_command',
            resource: 'rm *',
            effect: 'allow',
            maxClass: 'destructive',
          },
        },
      ],
      {
        toolName: 'run_command',
        riskClass: 'destructive',
        shell: { command: 'rm temp.txt', interpreter: 'bash', cwd: '/repo' },
      },
    );
    expect(hit).toBeUndefined();
  });

  it('rejects C1 control characters and Unicode BiDi overrides in permission rule fields', () => {
    expect(
      validatePermissionRule({
        id: 'ok',
        action: 'run_command',
        resource: 'pnpm test\u009b2K',
        effect: 'allow',
        maxClass: 'read',
      }).valid,
    ).toBe(false);
    expect(
      validatePermissionRule({
        id: 'ok\u202e',
        action: 'run_command',
        resource: 'pnpm test*',
        effect: 'allow',
        maxClass: 'read',
      }).valid,
    ).toBe(false);
  });

  it('throws when apply_patch pure-addition hunk has an unmatched @@ changeContext anchor', () => {
    expect(() =>
      applyUpdateHunksToContent('a.ts', 'line1\nline2\n', [
        {
          changeContext: 'function nonExistent()',
          lines: [{ kind: 'add', text: 'added()' }],
          isEndOfFile: false,
        },
      ]),
    ).toThrow(/change context anchor/i);
  });

  it('preserves content after <script> containing unclosed </tag literal in htmlToMarkdown', () => {
    const md = htmlToMarkdown('<script>const s = "</div";</script><p>VisibleBody</p>');
    expect(md).toContain('VisibleBody');
    expect(md).not.toContain('const s');
  });

  it('redacts quoted secrets in ChildProcessRegistry output and github_pat_ in web_fetch', async () => {
    expect(redactFetchedContent('token=github_pat_1234567890abcdef1234')).not.toContain(
      'github_pat_1234567890abcdef1234',
    );
    const logDir = makeTempDir('kpbl-proc-redact-');
    const registry = new ChildProcessRegistry({ logDir });
    try {
      const handle = registry.spawn({
        command: 'echo secrets',
        cwd: logDir,
        executable: process.execPath,
        args: [
          '-e',
          'console.log(JSON.stringify({ api_key: "super_secret_val_999" })); console.log("password=\\"MyPass123!\\"");',
        ],
        env: process.env,
      });
      await new Promise<void>((resolve) => {
        registry.onExit(handle.handleId, () => resolve());
      });
      const out = registry.readOutput(handle.handleId);
      expect(out.output).not.toContain('super_secret_val_999');
      expect(out.output).not.toContain('MyPass123!');
      expect(out.output).toContain('[REDACTED]');
    } finally {
      await registry.destroyAll();
    }
  });

  it('allows workspace files whose names start with .. while blocking parent traversal', () => {
    const root = makeTempDir('kpbl-dotdot-');
    expect(isPathInside(root, path.join(root, '..config'))).toBe(true);
    expect(isPathInside(root, path.join(root, '..', 'outside'))).toBe(false);
  });

  it('keeps long (>800 chars) shell commands out of P2.1 batch merging', () => {
    const longCmd = `pnpm test ${'a'.repeat(810)}`;
    const key = computeApprovalBatchKey({
      toolName: 'run_command',
      input: { command: longCmd },
      capabilities: ['exec'],
      rootDir: '/repo',
      sessionAllowed: true,
      riskClass: 'workspace-write',
      shell: { command: longCmd, interpreter: 'bash', cwd: '/repo' },
      suggestedRule: { action: 'run_command', resource: 'pnpm test*', maxClass: 'workspace-write' },
    });
    expect(key).toBeUndefined();
  });
});
