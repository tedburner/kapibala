import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { permissionsCommand } from '../src/commands/permissions.js';
import { RpcApprovalChannel } from '../src/local-host/approval.js';
import { SessionEventFeed, projectLiveEventsForClient } from '../src/local-host/events.js';
import { extractCliImageAttachments } from '../src/media-attachments.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeTinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.7 review remediation — CLI & local-host regressions', () => {
  it('fails closed in RpcApprovalChannel when allow_global/allow_project lacks suggestedRule or permission-rules capability', async () => {
    const channel = new RpcApprovalChannel({
      identity: () => ({
        sessionId: 's1',
        streamEpoch: 'e1',
        controlEpoch: 'c1',
        runId: 'r1',
      }),
      describe: () => 'run_command: pnpm test',
      includePermissionRules: () => false,
      request: async () => ({ choice: 'allow_global' }),
    });

    const decisionWithoutCap = await channel.requestApproval({
      toolName: 'run_command',
      capabilities: ['exec'],
      input: { command: 'pnpm test' },
      rootDir: '/repo',
      sessionAllowed: true,
      projectRuleAllowed: true,
      suggestedRule: {
        action: 'run_command',
        resource: 'pnpm test*',
        maxClass: 'workspace-write',
      },
    });
    expect(decisionWithoutCap).toBe('cancel');

    const channelNoRule = new RpcApprovalChannel({
      identity: () => ({
        sessionId: 's1',
        streamEpoch: 'e1',
        controlEpoch: 'c1',
        runId: 'r1',
      }),
      describe: () => 'run_command: rm -rf tmp',
      includePermissionRules: () => true,
      request: async () => ({ choice: 'allow_global' }),
    });
    const decisionNoRule = await channelNoRule.requestApproval({
      toolName: 'run_command',
      capabilities: ['exec'],
      input: { command: 'rm -rf tmp' },
      rootDir: '/repo',
      sessionAllowed: false,
      projectRuleAllowed: false,
    });
    expect(decisionNoRule).toBe('cancel');
  });

  it('allows /permissions remove <global_rule_id> inside an untrusted repository', async () => {
    const home = makeTempDir('kpbl-perm-cmd-home-');
    const untrustedRepo = makeTempDir('kpbl-perm-cmd-repo-');
    const logs: string[] = [];
    const ctx = {
      homeDir: home,
      projectRoot: untrustedRepo,
      output: { log: (line: string) => logs.push(line) },
      session: {
        workspaceRoot: untrustedRepo,
        getSessionPermissionRules: () => [],
        upsertSessionPermissionRule: () => {},
        removeSessionPermissionRule: () => false,
      },
    } as never;

    await permissionsCommand(['allow', 'run_command', '"pnpm test*"', '--global'], ctx);
    const createdLine = logs.find((l) => l.includes('已写入全局权限规则')) ?? '';
    const match = /\[([^\]]+)\]/.exec(createdLine);
    expect(match?.[1]).toBeTruthy();

    logs.length = 0;
    await permissionsCommand(['remove', match![1]!], ctx);
    expect(logs.some((l) => l.includes('已移除全局权限规则'))).toBe(true);
  });

  it('continues sequential numbering in projectLiveEventsForClient on Run #2+ snapshots', () => {
    const feed = new SessionEventFeed('srv-1', 'sess-1', 'epoch-1');
    feed.publish({ type: 'text_delta', runId: 'r1', payload: { text: 'first' } });
    feed.publish({ type: 'run_settled', runId: 'r1', payload: { outcome: 'completed' } });
    const baseSeqByMask = feed.snapshotWaterMarks();
    expect(baseSeqByMask[3]).toBe(2);

    const e1 = feed.publish({ type: 'text_delta', runId: 'r2', payload: { text: 'second' } });
    const e2 = feed.publish({ type: 'text_delta', runId: 'r2', payload: { text: 'hi' } });
    const projected = projectLiveEventsForClient(
      [e1, e2],
      { includeRetry: true, includeQuestion: true },
      baseSeqByMask,
    ) as Array<{ seq: number }>;
    expect(projected.map((e) => e.seq)).toEqual([3, 4]);
    expect(projected.at(-1)?.seq).toBe(
      feed.highWaterMarkFor({ includeRetry: true, includeQuestion: true }),
    );
  });

  it('extracts @image references followed by CJK punctuation and quoted paths with spaces', async () => {
    const repo = makeTempDir('kpbl-img-cjk-');
    const home = makeTempDir('kpbl-img-home-');
    fs.writeFileSync(path.join(repo, 'mockup.png'), makeTinyPng());
    fs.writeFileSync(path.join(repo, 'my shot.png'), makeTinyPng());

    const res = await extractCliImageAttachments({
      input: '请分析 @mockup.png，再看看 @"my shot.png"。',
      workspaceRoot: repo,
      homeDir: home,
      supportsVision: true,
    });
    expect(res.attachments).toHaveLength(2);
    expect(res.indicators).toHaveLength(2);
  });
});
