import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession, PermissionRuleEntry } from '@kiturone/kapibala';
import { loadSettings, trustProject } from '@kiturone/kapibala-host/internal';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultCommandDispatcher } from '../src/commands/assemble.js';
import type { CommandContext } from '../src/commands/dispatcher.js';
import { parsePermissionsCommandArgs } from '../src/commands/permissions.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockContext(homeDir: string, projectRoot: string) {
  const logs: string[] = [];
  const sessionRules = new Map<string, PermissionRuleEntry>();
  let mode: 'Approval' | 'Plan' | 'Auto' | 'FullAccess' = 'Approval';

  const session = {
    conversationId: 'conv-cli-perm',
    workspaceRoot: projectRoot,
    getMode: () => mode,
    switchMode: (next: typeof mode) => {
      mode = next;
    },
    isBusy: () => false,
    getSessionPermissionRules: () => [...sessionRules.values()],
    upsertSessionPermissionRule: (entry: Omit<PermissionRuleEntry, 'id'> & { id?: string }) => {
      const rule: PermissionRuleEntry = {
        id: entry.id ?? `sess_${sessionRules.size + 1}`,
        action: entry.action,
        resource: entry.resource,
        effect: entry.effect,
        maxClass: entry.maxClass,
        createdAt: Date.now(),
      };
      sessionRules.set(rule.id, rule);
      return rule;
    },
    removeSessionPermissionRule: (id: string) => sessionRules.delete(id),
  } as unknown as AgentSession;

  const ctx: CommandContext = {
    session,
    settings: loadSettings({ homeDir }).settings,
    homeDir,
    projectRoot,
    confirm: async () => true,
    output: {
      write: (text) => logs.push(text),
      log: (line) => logs.push(line),
      error: (line) => logs.push(`ERR: ${line}`),
    },
    onModelSwitched: () => {},
    onExit: () => {},
  };

  return { ctx, logs, sessionRules };
}

describe('M5.3 CLI /permissions command', () => {
  it('validates unsafe patterns and project maxClass > workspace-write in parser', () => {
    expect(parsePermissionsCommandArgs(['allow run_command "*"']).error).toBeTruthy();
    expect(
      parsePermissionsCommandArgs(['allow run_command "pnpm test && rm -rf /"']).error,
    ).toBeTruthy();
    expect(
      parsePermissionsCommandArgs(['allow web_fetch https://react.dev/* --project']).error,
    ).toMatch(/workspace-write/i);
    expect(
      parsePermissionsCommandArgs(['allow run_command "pnpm test*" --project']).value,
    ).toMatchObject({
      kind: 'upsert',
      scope: 'project',
      effect: 'allow',
      action: 'run_command',
      resource: 'pnpm test*',
      maxClass: 'workspace-write',
    });
  });

  it('supports allow, deny, list, remove, and approve-project end-to-end', async () => {
    const homeDir = makeTempDir('kpbl-cli-perm-home-');
    const projectRoot = makeTempDir('kpbl-cli-perm-proj-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });

    const dispatcher = createDefaultCommandDispatcher();
    const { ctx, logs } = createMockContext(homeDir, projectRoot);

    // 1. Add global rule & project rule & session rule
    await dispatcher.dispatch('/permissions allow run_command "pnpm test*" --project', ctx);
    await dispatcher.dispatch('/permissions deny web_fetch https://evil.example/* --global', ctx);
    await dispatcher.dispatch('/permissions allow write_file src/** --session', ctx);

    const combinedAdd = logs.join('\n');
    expect(combinedAdd).toContain('已写入项目权限规则');
    expect(combinedAdd).toContain('已写入全局权限规则');
    expect(combinedAdd).toContain('已写入会话权限规则');

    // 2. List prints all three tiers
    logs.length = 0;
    await dispatcher.dispatch('/permissions list', ctx);
    const listOut = logs.join('\n');
    expect(listOut).toContain('pnpm test*');
    expect(listOut).toContain('https://evil.example/*');
    expect(listOut).toContain('src/**');

    // 3. Extract project rule ID and remove it
    const idMatch = listOut.match(/\[(project_[a-f0-9]+)\]/);
    expect(idMatch?.[1]).toBeTruthy();
    logs.length = 0;
    await dispatcher.dispatch(`/permissions remove ${idMatch![1]}`, ctx);
    expect(logs.join('\n')).toContain(`已移除项目权限规则 [${idMatch![1]}]`);

    // 4. External edit to .kapibala/permissions.json requires approve-project
    fs.writeFileSync(
      path.join(projectRoot, '.kapibala', 'permissions.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'ext_1',
            action: 'run_command',
            resource: 'vitest run*',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        ],
      }),
      'utf8',
    );
    logs.length = 0;
    await dispatcher.dispatch('/permissions list', ctx);
    expect(logs.join('\n')).toContain('待确认摘要');

    logs.length = 0;
    await dispatcher.dispatch('/permissions approve-project', ctx);
    expect(logs.join('\n')).toContain('已批准当前项目权限规则摘要');
    expect(fs.existsSync(path.join(homeDir, '.kapibala', 'trust-digests.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, '.kapibala', 'trust-digests.json'))).toBe(false);
    // CLI mutations emit audit records into isolated homeDir
    const auditDir = path.join(homeDir, '.kapibala', 'audit');
    expect(fs.existsSync(auditDir)).toBe(true);
    expect(fs.readdirSync(auditDir).length).toBeGreaterThan(0);
  });

  it('supports quoted -- patterns, interactive confirm rejection, and non-interactive sha256 prefix check', async () => {
    expect(
      parsePermissionsCommandArgs(['allow write_file "--flag-dir/**" --global']).value,
    ).toMatchObject({
      kind: 'upsert',
      scope: 'global',
      action: 'write_file',
      resource: '--flag-dir/**',
    });
    expect(parsePermissionsCommandArgs(['allow run_command --unknown-flag']).error).toContain(
      '未知选项',
    );

    const homeDir = makeTempDir('kpbl-cli-perm-confirm-home-');
    const projectRoot = makeTempDir('kpbl-cli-perm-confirm-proj-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });
    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, '.kapibala', 'permissions.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'r1',
            action: 'write_file',
            resource: 'src/**',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        ],
      }),
      'utf8',
    );

    const dispatcher = createDefaultCommandDispatcher();
    const { ctx, logs } = createMockContext(homeDir, projectRoot);

    // Interactive decline keeps project unapproved
    ctx.confirm = async () => false;
    await dispatcher.dispatch('/permissions approve-project', ctx);
    expect(logs.join('\n')).toContain('已取消批准');
    expect(fs.existsSync(path.join(homeDir, '.kapibala', 'trust-digests.json'))).toBe(false);

    // Non-interactive without prefix refuses
    ctx.confirm = undefined;
    logs.length = 0;
    await dispatcher.dispatch('/permissions approve-project', ctx);
    expect(logs.join('\n')).toContain('必须显式传入摘要前缀');

    // Non-interactive with wrong prefix refuses
    logs.length = 0;
    await dispatcher.dispatch('/permissions approve-project 000000000000', ctx);
    expect(logs.join('\n')).toContain('PERMISSION_DIGEST_MISMATCH');

    // Extract actual sha256 prefix and approve non-interactively
    const shaMatch = logs.join('\n').match(/SHA-256:\s*([a-f0-9]{64})/i);
    expect(shaMatch?.[1]).toBeTruthy();
    logs.length = 0;
    await dispatcher.dispatch(`/permissions approve-project ${shaMatch![1]!.slice(0, 12)}`, ctx);
    expect(logs.join('\n')).toContain('已批准当前项目权限规则摘要');
  });
});

it('真实命令分发保持底层 Auto 档位，无头会话拒绝 /plan，CLI 审批只接受明确选择', async () => {
  const { AgentSession } = await import('@kiturone/kapibala');
  const { CliQuestionChannel } = await import('../src/ui/approval.js');
  const home = makeTempDir('kp-plan-home-');
  const projectRoot = makeTempDir('kp-plan-root-');
  const { ctx, logs } = createMockContext(home, projectRoot);
  const dispatcher = createDefaultCommandDispatcher();
  for (const planOrigin of ['interactive', 'headless'] as const) {
    const session = new AgentSession({
      workspaceRoot: projectRoot,
      planOrigin,
      defaultProvider: {
        name: 'fixture',
        assembleToolResults: () => [],
        async *create() {
          yield { type: 'message_stop' as const };
        },
      },
      mode: 'Auto',
      defaultProfile: {
        id: 'local',
        name: 'local',
        provider: 'openai-compatible',
        modelName: 'fixture',
        apiKeyEnv: 'NONE',
        baseURL: 'http://localhost',
      },
    });
    try {
      await session.init();
      await dispatcher.dispatch('/plan', { ...ctx, session });
      expect(session.getMode()).toBe('Auto');
      if (planOrigin === 'headless') {
        expect(session.getPermissionMode()).toBe('default');
        expect(logs.at(-1)).toContain('INTERACTIVE_PLAN_REQUIRED');
        continue;
      }
      expect(session.getPermissionMode()).toBe('plan');
      await dispatcher.dispatch('/plan invalid', { ...ctx, session });
      expect(session.getPermissionMode()).toBe('plan');
      await dispatcher.dispatch('/plan off', { ...ctx, session });
      expect(session.getPermissionMode()).toBe('default');
      await dispatcher.dispatch('/permissions plan', { ...ctx, session });
      expect(session.getPermissionMode()).toBe('plan');
      const channel = new CliQuestionChannel();
      expect(
        await channel.reviewPlan({ title: 'test', summary: 'test', planMarkdown: '步骤' }),
      ).toEqual({ decision: 'cancel' });
      channel.bind(async () => ({
        status: 'answered',
        answers: { plan: { selectedLabels: ['批准执行'] } },
      }));
      expect(
        await channel.reviewPlan({ title: 'test', summary: 'test', planMarkdown: '步骤' }),
      ).toEqual({ decision: 'approve' });
    } finally {
      await session.destroy();
    }
  }
});
