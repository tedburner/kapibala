import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ApprovalRequest,
  HookRegistry,
  type LogEvent,
  type LogSink,
  PathSandbox,
  PermissionPolicy,
  type PermissionRuleEntry,
  type ScopedPermissionRuleEntry,
  SessionApprovalCache,
  StructuredLogger,
  ToolExecutor,
  ToolRegistry,
  applyPatchTool,
  classifyToolCallRiskClass,
  computeApprovalBatchKey,
  defineTool,
  deriveSuggestedRule,
  evaluatePermissionRuleEntries,
  isProjectAllowMaxClassAllowed,
  isRiskClassWithinCeiling,
  matchPermissionRuleResource,
  mergeApprovalBatchRequests,
  validatePermissionRule,
  writeFileTool,
} from '../src/index.js';

class MemorySink implements LogSink {
  readonly events: LogEvent[] = [];
  async write(event: LogEvent): Promise<void> {
    this.events.push(event);
  }
}

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m5-core-'));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M5.1 Core permission rules validation & ceiling (016 §6/§10)', () => {
  it('validates run_command patterns and rejects wildcards / shell chaining', () => {
    const validPatterns = [
      'pnpm test*',
      'git log*',
      'cargo check*',
      'vitest run*',
      'pnpm *',
      'pwd',
    ];
    for (const resource of validPatterns) {
      expect(
        validatePermissionRule({
          id: 'r1',
          action: 'run_command',
          resource,
          effect: 'allow',
          maxClass: 'workspace-write',
        }),
      ).toEqual({ valid: true });
    }

    const rejectedPatterns = [
      '',
      '   ',
      '*',
      '**',
      '* test',
      'p* test',
      'pnpm test && rm -rf /',
      'pnpm test || true',
      'git status; whoami',
      'cat a.txt | sh',
      'echo `id`',
      'echo $(whoami)',
      'echo hi > .env',
      'cat < /etc/passwd',
      'pnpm test\nrm -rf /',
    ];
    for (const resource of rejectedPatterns) {
      const res = validatePermissionRule({
        id: 'r-bad',
        action: 'run_command',
        resource,
        effect: 'allow',
        maxClass: 'workspace-write',
      });
      expect(res.valid, `expected "${resource}" to be rejected`).toBe(false);
    }
  });

  it('validates file write patterns and rejects traversal, absolute paths, bare globs, and protected zones', () => {
    for (const action of ['write_file', 'edit_file', 'multi_edit', 'apply_patch']) {
      for (const resource of ['src/**', 'docs/**', 'packages/core/*.ts', 'README.md']) {
        expect(
          validatePermissionRule({
            id: 'f-ok',
            action,
            resource,
            effect: 'allow',
            maxClass: 'workspace-write',
          }),
        ).toEqual({ valid: true });
      }

      for (const resource of [
        '*',
        '**',
        '**/*',
        '../outside/**',
        'src/../.env',
        '/etc/passwd',
        'C:\\Windows\\System32\\*',
        '~/.ssh/*',
        '.git/**',
        '.git/hooks/*',
        '.kapibala/**',
        '.kapibala/permissions.json',
        '.env*',
        '.env.local',
        '.envrc',
        'nested/.envrc',
      ]) {
        const res = validatePermissionRule({
          id: 'f-bad',
          action,
          resource,
          effect: 'allow',
          maxClass: 'workspace-write',
        });
        expect(res.valid, `expected ${action} "${resource}" to be rejected`).toBe(false);
      }
    }
  });

  it('validates web_fetch site prefixes and rejects credentials, bare wildcard, or wildcard host', () => {
    for (const resource of [
      'https://react.dev/*',
      'https://docs.python.org/3/*',
      'http://example.com/api',
    ]) {
      expect(
        validatePermissionRule({
          id: 'w-ok',
          action: 'web_fetch',
          resource,
          effect: 'allow',
          maxClass: 'network',
        }),
      ).toEqual({ valid: true });
    }

    for (const resource of [
      '*',
      'https://*',
      'https://*.example.com/*',
      'https://user:pass@example.com/*',
      'ftp://example.com/*',
      'file:///etc/passwd',
    ]) {
      const res = validatePermissionRule({
        id: 'w-bad',
        action: 'web_fetch',
        resource,
        effect: 'allow',
        maxClass: 'network',
      });
      expect(res.valid, `expected web_fetch "${resource}" to be rejected`).toBe(false);
    }
  });

  it('enforces maxClass risk ceiling (pnpm * workspace-write allows pnpm test, falls back to ask on pnpm publish)', () => {
    expect(isRiskClassWithinCeiling('read', 'workspace-write')).toBe(true);
    expect(isRiskClassWithinCeiling('workspace-write', 'workspace-write')).toBe(true);
    expect(isRiskClassWithinCeiling('network', 'workspace-write')).toBe(false);
    expect(isRiskClassWithinCeiling('destructive', 'workspace-write')).toBe(false);
    expect(isRiskClassWithinCeiling('unknown', 'network')).toBe(false);

    expect(isProjectAllowMaxClassAllowed('read')).toBe(true);
    expect(isProjectAllowMaxClassAllowed('workspace-write')).toBe(true);
    expect(isProjectAllowMaxClassAllowed('network')).toBe(false);
    expect(isProjectAllowMaxClassAllowed('destructive')).toBe(false);
    expect(isProjectAllowMaxClassAllowed('escape')).toBe(false);

    const policy = new PermissionPolicy();
    const scopedRules: ScopedPermissionRuleEntry[] = [
      {
        scope: 'project',
        rule: {
          id: 'allow-pnpm',
          action: 'run_command',
          resource: 'pnpm *',
          effect: 'allow',
          maxClass: 'workspace-write',
        },
      },
    ];

    const testDecision = policy.decide({
      mode: 'Approval',
      toolName: 'run_command',
      capabilities: ['exec'],
      dangerous: true,
      shell: { command: 'pnpm test', interpreter: 'sh', cwd: '/repo' },
      commandClass: 'workspace-write',
      scopedRules,
    });
    expect(testDecision).toMatchObject({ decision: 'allow', source: 'rule_project' });

    const publishDecision = policy.decide({
      mode: 'Approval',
      toolName: 'run_command',
      capabilities: ['exec'],
      dangerous: true,
      shell: { command: 'pnpm publish', interpreter: 'sh', cwd: '/repo' },
      commandClass: 'network',
      scopedRules,
    });
    expect(publishDecision.decision).toBe('ask');

    const destructiveDecision = policy.decide({
      mode: 'Approval',
      toolName: 'run_command',
      capabilities: ['exec'],
      dangerous: true,
      shell: { command: 'pnpm dlx rimraf .', interpreter: 'sh', cwd: '/repo' },
      commandClass: 'destructive',
      scopedRules,
    });
    expect(destructiveDecision.decision).toBe('ask');
  });

  it('enforces strictest-wins across global, project, and session scopes (deny > ask > allow)', () => {
    const policy = new PermissionPolicy();

    // global allow + project deny -> deny
    const d1 = policy.decide({
      mode: 'Approval',
      toolName: 'write_file',
      capabilities: ['fs:write'],
      impactedPaths: ['src/secret.ts'],
      scopedRules: [
        {
          scope: 'global',
          rule: {
            id: 'g-allow',
            action: 'write_file',
            resource: 'src/**',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        },
        {
          scope: 'project',
          rule: {
            id: 'p-deny',
            action: 'write_file',
            resource: 'src/secret.ts',
            effect: 'deny',
            maxClass: 'workspace-write',
          },
        },
      ],
    });
    expect(d1).toMatchObject({ decision: 'deny', source: 'rule_project' });

    // session allow + global deny -> deny
    const d2 = policy.decide({
      mode: 'Approval',
      toolName: 'web_fetch',
      capabilities: ['net:outbound'],
      resourceUrl: 'https://blocked.example.com/page',
      scopedRules: [
        {
          scope: 'session',
          rule: {
            id: 's-allow',
            action: 'web_fetch',
            resource: 'https://blocked.example.com/*',
            effect: 'allow',
            maxClass: 'network',
          },
        },
        {
          scope: 'global',
          rule: {
            id: 'g-deny',
            action: 'web_fetch',
            resource: 'https://blocked.example.com/*',
            effect: 'deny',
            maxClass: 'read',
          },
        },
      ],
    });
    expect(d2).toMatchObject({ decision: 'deny', source: 'rule_global' });
  });

  it('requires ALL target paths in multi-file apply_patch to match allow rules and denies if ANY hits deny or protected zone', async () => {
    const root = createTempWorkspace();
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'docs/b.md'), 'hello\n', 'utf8');

    const rulesOnlySrc: ScopedPermissionRuleEntry[] = [
      {
        scope: 'project',
        rule: {
          id: 'p-src',
          action: 'apply_patch',
          resource: 'src/**',
          effect: 'allow',
          maxClass: 'workspace-write',
        },
      },
    ];

    // Touching src/a.ts + docs/b.md with only src/** allow -> NOT allowed (falls back to undefined/ask)
    const partialMatch = evaluatePermissionRuleEntries(rulesOnlySrc, {
      toolName: 'apply_patch',
      riskClass: 'workspace-write',
      impactedPaths: ['src/a.ts', 'docs/b.md'],
    });
    expect(partialMatch).toBeUndefined();

    // Adding docs/** allow covers both -> allowed
    const fullMatch = evaluatePermissionRuleEntries(
      [
        ...rulesOnlySrc,
        {
          scope: 'project',
          rule: {
            id: 'p-docs',
            action: 'apply_patch',
            resource: 'docs/**',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        },
      ],
      {
        toolName: 'apply_patch',
        riskClass: 'workspace-write',
        impactedPaths: ['src/a.ts', 'docs/b.md'],
      },
    );
    expect(fullMatch).toMatchObject({ decision: 'allow', source: 'rule_project' });

    // Even with allow on src/** and docs/**, touching .kapibala/permissions.json in apply_patch is hard-denied without prompting!
    const tools = new ToolRegistry();
    tools.register(applyPatchTool);
    const ask = vi.fn(async () => 'allow_once' as const);
    const executor = new ToolExecutor({
      tools,
      hooks: new HookRegistry(),
      rootDir: root,
      sandbox: new PathSandbox({ workspaceRoot: root }),
      mode: 'FullAccess',
      resolvePermissionRuleEntries: () => rulesOnlySrc,
      approvalChannel: { requestApproval: ask },
    });
    const result = await executor.executeOne({
      type: 'tool_use',
      id: 'patch-priv-esc',
      name: 'apply_patch',
      input: {
        patch: [
          '*** Begin Patch',
          '*** Update File: src/a.ts',
          '@@',
          '-export const a = 1;',
          '+export const a = 2;',
          '*** Add File: .kapibala/permissions.json',
          '+{"version":1,"rules":[]}',
          '*** End Patch',
        ].join('\n'),
      },
    });
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('PERMISSION_DENIED');
    expect(ask).not.toHaveBeenCalled();
  });

  it('derives clean suggested rules for run_command, write_file, and web_fetch', () => {
    expect(
      deriveSuggestedRule({
        toolName: 'run_command',
        input: { command: 'pnpm test src/foo.ts' },
        rootDir: '/repo',
        shell: { command: 'pnpm test src/foo.ts', interpreter: 'sh', cwd: '/repo' },
        riskClass: 'workspace-write',
      }),
    ).toEqual({
      action: 'run_command',
      resource: 'pnpm test*',
      maxClass: 'workspace-write',
    });

    expect(
      deriveSuggestedRule({
        toolName: 'write_file',
        input: { path: 'src/a/b.ts' },
        rootDir: '/repo',
        riskClass: 'workspace-write',
        impactedPaths: ['src/a/b.ts'],
      }),
    ).toEqual({
      action: 'write_file',
      resource: 'src/a/**',
      maxClass: 'workspace-write',
    });

    expect(
      deriveSuggestedRule({
        toolName: 'web_fetch',
        input: { url: 'https://react.dev/reference/react' },
        rootDir: '/repo',
        riskClass: 'network',
      }),
    ).toEqual({
      action: 'web_fetch',
      resource: 'https://react.dev/*',
      maxClass: 'network',
    });

    // Compound shell command cannot produce a suggested prefix rule
    expect(
      deriveSuggestedRule({
        toolName: 'run_command',
        input: { command: 'pnpm test && rm -rf dist' },
        rootDir: '/repo',
        shell: { command: 'pnpm test && rm -rf dist', interpreter: 'sh', cwd: '/repo' },
        riskClass: 'destructive',
      }),
    ).toBeUndefined();
  });

  it('batches identical-class concurrent ask calls in ToolExecutor.runAll and keeps distinct classes/actions unmerged (P2.1)', async () => {
    const root = createTempWorkspace();
    const tools = new ToolRegistry();
    const fetched: string[] = [];
    const written: string[] = [];
    tools.register(
      defineTool({
        name: 'web_fetch',
        description: 'Fetch URL',
        parameters: {},
        metadata: { permissions: ['net:outbound'], readOnlyHint: true },
        execute: async (input) => {
          fetched.push(String(input.url));
          return `ok:${String(input.url)}`;
        },
      }),
    );
    tools.register(
      defineTool({
        name: 'write_file',
        description: 'Write file',
        parameters: {},
        metadata: { permissions: ['fs:write'] },
        execute: async (input) => {
          written.push(String(input.path));
          return `wrote:${String(input.path)}`;
        },
      }),
    );

    const prompts: ApprovalRequest[] = [];
    const ask = vi.fn(async (req: ApprovalRequest) => {
      prompts.push(req);
      return 'allow_once' as const;
    });
    const audit = new MemorySink();
    const executor = new ToolExecutor({
      tools,
      hooks: new HookRegistry(),
      rootDir: root,
      mode: 'Approval',
      approvalChannel: { requestApproval: ask },
      eventLogger: new StructuredLogger({ operationSink: new MemorySink(), auditSink: audit }),
      sessionId: 'sess-batch',
    });

    // 3 write_file calls in same directory (workspace-write) collapse into 1 batch approval!
    const batchResults = await executor.runAll([
      {
        type: 'tool_use',
        id: 'w1',
        name: 'write_file',
        input: { path: 'src/one.ts', content: '1' },
      },
      {
        type: 'tool_use',
        id: 'w2',
        name: 'write_file',
        input: { path: 'src/two.ts', content: '2' },
      },
      {
        type: 'tool_use',
        id: 'w3',
        name: 'write_file',
        input: { path: 'src/three.ts', content: '3' },
      },
    ]);
    expect(batchResults.every((r) => !r.isError)).toBe(true);
    expect(written).toHaveLength(3);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(prompts[0]?.batchItems).toHaveLength(3);
    expect(prompts[0]?.suggestedRule).toEqual({
      action: 'write_file',
      resource: 'src/**',
      maxClass: 'workspace-write',
    });
    expect(prompts[0]?.projectRuleAllowed).toBe(true);

    // High-risk network calls (web_fetch) MUST NOT be batch-merged (HIGH-3)
    prompts.length = 0;
    ask.mockClear();
    const netResults = await executor.runAll([
      {
        type: 'tool_use',
        id: 'n1',
        name: 'web_fetch',
        input: { url: 'https://react.dev/reference/react' },
      },
      {
        type: 'tool_use',
        id: 'n2',
        name: 'web_fetch',
        input: { url: 'https://react.dev/learn/state' },
      },
    ]);
    expect(netResults.every((r) => !r.isError)).toBe(true);
    expect(fetched).toHaveLength(2);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(prompts[0]?.batchItems).toBeUndefined();
    expect(prompts[1]?.batchItems).toBeUndefined();

    // Mixed actions (web_fetch + write_file) stay unmerged!
    prompts.length = 0;
    ask.mockClear();
    const mixedResults = await executor.runAll([
      {
        type: 'tool_use',
        id: 'm1',
        name: 'web_fetch',
        input: { url: 'https://docs.example.org/a' },
      },
      {
        type: 'tool_use',
        id: 'm2',
        name: 'write_file',
        input: { path: 'src/a.ts', content: 'x' },
      },
    ]);
    expect(mixedResults.every((r) => !r.isError)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(prompts[0]?.batchItems).toBeUndefined();
    expect(prompts[1]?.batchItems).toBeUndefined();

    // Verify helper functions directly too
    const reqA: ApprovalRequest = {
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: 'src/a.ts' },
      rootDir: root,
      sessionAllowed: true,
      riskClass: 'workspace-write',
      suggestedRule: { action: 'write_file', resource: 'src/**', maxClass: 'workspace-write' },
      impact: { writes: ['src/a.ts'], network: false },
    };
    const reqB: ApprovalRequest = {
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: 'src/b.ts' },
      rootDir: root,
      sessionAllowed: true,
      riskClass: 'workspace-write',
      suggestedRule: { action: 'write_file', resource: 'src/**', maxClass: 'workspace-write' },
      impact: { writes: ['src/b.ts'], network: false },
    };
    expect(computeApprovalBatchKey(reqA)).toBe(computeApprovalBatchKey(reqB));
    const merged = mergeApprovalBatchRequests([reqA, reqB]);
    expect(merged.batchItems).toHaveLength(2);
    expect(merged.impact?.writes).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('stores structured session rules in SessionApprovalCache bounded by maxClass', () => {
    const cache = new SessionApprovalCache();
    const rule: PermissionRuleEntry = {
      id: 'sess-1',
      action: 'run_command',
      resource: 'pnpm test*',
      effect: 'allow',
      maxClass: 'workspace-write',
    };
    cache.upsertRule(rule);
    expect(cache.listRules()).toHaveLength(1);
    expect(cache.listScopedRules()[0]?.scope).toBe('session');
    expect(
      classifyToolCallRiskClass({
        toolName: 'web_fetch',
        capabilities: ['net:outbound'],
      }),
    ).toBe('network');
    expect(cache.removeRule('sess-1')).toBe(true);
    expect(cache.listRules()).toHaveLength(0);
  });

  it('C1: canonicalizes impactedPaths and fails closed on traversal/absolute paths so allow cannot escape and deny cannot be bypassed', async () => {
    const root = createTempWorkspace();
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'secrets'), { recursive: true });
    fs.mkdirSync(path.join(root, 'other'), { recursive: true });

    // Direct defense-in-depth check on matchPermissionRuleResource
    expect(
      matchPermissionRuleResource('write_file', 'docs/**', { path: 'docs/../src/auth.ts' }, true),
    ).toBe(false);
    expect(
      matchPermissionRuleResource(
        'write_file',
        'docs/**',
        { path: path.join(root, 'docs/readme.md') },
        true,
      ),
    ).toBe(false);
    expect(
      matchPermissionRuleResource('write_file', 'docs/**', { path: '/abs/docs/readme.md' }, true),
    ).toBe(false);
    expect(
      matchPermissionRuleResource(
        'write_file',
        'docs/**',
        { path: '\\\\server\\share\\docs\\a' },
        true,
      ),
    ).toBe(false);

    const tools = new ToolRegistry();
    tools.register(writeFileTool);

    // 1. allow write_file docs/** MUST NOT auto-allow write_file({ path: 'docs/../src/auth.ts' })
    const askAllowEscape = vi.fn(async () => 'deny_once' as const);
    const allowExecutor = new ToolExecutor({
      tools,
      hooks: new HookRegistry(),
      rootDir: root,
      sandbox: new PathSandbox({ workspaceRoot: root }),
      mode: 'Approval',
      resolvePermissionRuleEntries: () => [
        {
          scope: 'project',
          rule: {
            id: 'allow-docs',
            action: 'write_file',
            resource: 'docs/**',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        },
      ],
      approvalChannel: { requestApproval: askAllowEscape },
    });

    const escapeResult = await allowExecutor.executeOne({
      type: 'tool_use',
      id: 'c1-escape',
      name: 'write_file',
      input: { path: 'docs/../src/auth.ts', content: 'pwned' },
    });
    expect(escapeResult.isError).toBe(true);
    expect(escapeResult.errorCode).toBe('PERMISSION_DENIED');
    expect(askAllowEscape).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(root, 'src/auth.ts'))).toBe(false);

    // 2. deny write_file secrets/** MUST deny both absolute workspace path and traversal path without prompting
    const askDenyBypass = vi.fn(async () => 'allow_once' as const);
    const denyExecutor = new ToolExecutor({
      tools,
      hooks: new HookRegistry(),
      rootDir: root,
      sandbox: new PathSandbox({ workspaceRoot: root }),
      mode: 'Auto',
      resolvePermissionRuleEntries: () => [
        {
          scope: 'global',
          rule: {
            id: 'deny-secrets',
            action: 'write_file',
            resource: 'secrets/**',
            effect: 'deny',
            maxClass: 'workspace-write',
          },
        },
      ],
      approvalChannel: { requestApproval: askDenyBypass },
    });

    const absResult = await denyExecutor.executeOne({
      type: 'tool_use',
      id: 'c1-deny-abs',
      name: 'write_file',
      input: { path: path.join(root, 'secrets/token.txt'), content: 'leak' },
    });
    expect(absResult.isError).toBe(true);
    expect(absResult.errorCode).toBe('PERMISSION_DENIED');
    expect(fs.existsSync(path.join(root, 'secrets/token.txt'))).toBe(false);

    const traversalResult = await denyExecutor.executeOne({
      type: 'tool_use',
      id: 'c1-deny-trav',
      name: 'write_file',
      input: { path: 'other/../secrets/token.txt', content: 'leak' },
    });
    expect(traversalResult.isError).toBe(true);
    expect(traversalResult.errorCode).toBe('PERMISSION_DENIED');
    expect(askDenyBypass).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'secrets/token.txt'))).toBe(false);

    // 3. Symlink/junction inside allowed docs/ pointing to denied secrets/ MUST NOT bypass allow/deny
    const linkPath = path.join(root, 'docs', 'secret-link');
    fs.symlinkSync(
      path.join(root, 'secrets'),
      linkPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const symlinkEscape = await allowExecutor.executeOne({
      type: 'tool_use',
      id: 'c1-symlink-escape',
      name: 'write_file',
      input: { path: 'docs/secret-link/via-link.txt', content: 'pwned' },
    });
    expect(symlinkEscape.isError).toBe(true);
    expect(symlinkEscape.errorCode).toBe('PERMISSION_DENIED');
    expect(askAllowEscape).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(path.join(root, 'secrets/via-link.txt'))).toBe(false);

    const symlinkDeny = await denyExecutor.executeOne({
      type: 'tool_use',
      id: 'c1-symlink-deny',
      name: 'write_file',
      input: { path: 'docs/secret-link/via-link.txt', content: 'leak' },
    });
    expect(symlinkDeny.isError).toBe(true);
    expect(symlinkDeny.errorCode).toBe('PERMISSION_DENIED');
    expect(askDenyBypass).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'secrets/via-link.txt'))).toBe(false);
  });

  it('CRITICAL-1: blocks single &, subshell (), brace {}, unclosed quotes, unknown ceiling escalation, and high-risk run_command suggested rules', () => {
    for (const badCmd of [
      'pnpm test & curl https://evil.example',
      'pnpm (rm -rf .)',
      'pnpm { rm -rf .; }',
      'pnpm test "unclosed quote',
      'pnpm test \\',
    ]) {
      expect(
        matchPermissionRuleResource('run_command', 'pnpm *', { command: badCmd }, true),
        `allow rule must reject "${badCmd}"`,
      ).toBe(false);
    }

    for (const badResource of ['pnpm test &', 'pnpm (test)', 'pnpm {test}']) {
      expect(
        validatePermissionRule({
          id: 'bad-meta',
          action: 'run_command',
          resource: badResource,
          effect: 'allow',
          maxClass: 'workspace-write',
        }).valid,
      ).toBe(false);
    }

    // maxClass: 'unknown' MUST ONLY match actual === 'unknown', never network / destructive / escape
    expect(isRiskClassWithinCeiling('unknown', 'unknown')).toBe(true);
    expect(isRiskClassWithinCeiling('network', 'unknown')).toBe(false);
    expect(isRiskClassWithinCeiling('destructive', 'unknown')).toBe(false);
    expect(isRiskClassWithinCeiling('escape', 'unknown')).toBe(false);
    expect(isRiskClassWithinCeiling('workspace-write', 'unknown')).toBe(false);
    expect(isRiskClassWithinCeiling('read', 'unknown')).toBe(false);

    // deriveSuggestedRule MUST NOT derive wildcard run_command rules for unknown / destructive / escape
    for (const riskClass of ['unknown', 'destructive', 'escape'] as const) {
      expect(
        deriveSuggestedRule({
          toolName: 'run_command',
          input: { command: 'rm -rf dist' },
          rootDir: '/repo',
          shell: { command: 'rm -rf dist', interpreter: 'sh', cwd: '/repo' },
          riskClass,
        }),
      ).toBeUndefined();
    }
  });

  it('HIGH-3: restricts batching to low-risk classes, distinguishes shell cwd, preserves 800-char summaries, and enforces 32-item cap', async () => {
    const { summarizeApprovalRequest } = await import('../src/capabilities/security/rules.js');
    const makeReq = (overrides: Partial<ApprovalRequest>): ApprovalRequest => ({
      toolName: 'run_command',
      capabilities: ['exec'],
      input: { command: 'pnpm test' },
      rootDir: '/repo',
      shell: { command: 'pnpm test', interpreter: 'sh', cwd: '/repo' },
      sessionAllowed: true,
      riskClass: 'workspace-write',
      suggestedRule: { action: 'run_command', resource: 'pnpm test*', maxClass: 'workspace-write' },
      ...overrides,
    });

    // Low-risk classes allowed; vcs-write / network / destructive / escape / unknown rejected
    expect(computeApprovalBatchKey(makeReq({ riskClass: 'read' }))).toBeDefined();
    expect(computeApprovalBatchKey(makeReq({ riskClass: 'workspace-write' }))).toBeDefined();
    for (const blocked of ['vcs-write', 'network', 'destructive', 'escape', 'unknown'] as const) {
      expect(computeApprovalBatchKey(makeReq({ riskClass: blocked }))).toBeUndefined();
    }

    // Different shell cwd produces different batch key
    const keyA = computeApprovalBatchKey(
      makeReq({ shell: { command: 'pnpm test', interpreter: 'sh', cwd: '/repo/a' } }),
    );
    const keyB = computeApprovalBatchKey(
      makeReq({ shell: { command: 'pnpm test', interpreter: 'sh', cwd: '/repo/b' } }),
    );
    expect(keyA).toBeDefined();
    expect(keyB).toBeDefined();
    expect(keyA).not.toBe(keyB);

    // Commands up to 800 chars are preserved without silent 240-char truncation; > 800 chars never batch
    const cmd500 = `pnpm test ${'a'.repeat(490)}`;
    expect(
      summarizeApprovalRequest(
        makeReq({ shell: { command: cmd500, interpreter: 'sh', cwd: '/repo' } }),
      ),
    ).toBe(cmd500);
    expect(
      computeApprovalBatchKey(
        makeReq({ shell: { command: cmd500, interpreter: 'sh', cwd: '/repo' } }),
      ),
    ).toBeDefined();

    const cmd900 = `pnpm test ${'b'.repeat(890)}`;
    expect(
      computeApprovalBatchKey(
        makeReq({ shell: { command: cmd900, interpreter: 'sh', cwd: '/repo' } }),
      ),
    ).toBeUndefined();

    // mergeApprovalBatchRequests rejects > 32 items
    const thirtyThree = Array.from({ length: 33 }, () => makeReq({}));
    expect(() => mergeApprovalBatchRequests(thirtyThree)).toThrow(/32/);
  });
});
