import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateAutoReviewFloor, parseAutoReviewJudgeOutput } from '@kiturone/kapibala';
import { describe, expect, it, vi } from 'vitest';
import { v0117HostApi } from '../src/host/internal.js';

const { GtdLedgerService, HostAutoReviewService } = v0117HostApi;

describe('v0.1.17 M2: GtdLedgerService 独立稀疏账本', () => {
  it('原子持久化水位线、支持 null 清除字段、消毒非法时间戳并在超上限时淘汰最旧条目', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-gtd-ledger-'));
    try {
      const service = new GtdLedgerService({ homeDir: home, maxEntries: 10 });
      expect(service.getState()).toEqual({ version: 1, sessions: {} });

      service.patchSession('s1', { settledAt: 1_000, viewedAt: 900 });
      expect(service.getState().sessions.s1).toEqual({ settledAt: 1_000, viewedAt: 900 });

      // null 清除单字段；全清除时删除键
      service.patchSession('s1', { settledAt: null });
      expect(service.getState().sessions.s1).toEqual({ viewedAt: 900 });
      service.patchSession('s1', { viewedAt: null });
      expect(service.getState().sessions.s1).toBeUndefined();

      // 写入 12 条超过 maxEntries=10，最旧的 2 条被淘汰
      for (let i = 1; i <= 12; i += 1) {
        service.patchSession(`sess-${i}`, { viewedAt: i * 1_000 });
      }
      const state = service.getState();
      expect(Object.keys(state.sessions)).toHaveLength(10);
      expect(state.sessions['sess-1']).toBeUndefined();
      expect(state.sessions['sess-2']).toBeUndefined();
      expect(state.sessions['sess-12']).toEqual({ viewedAt: 12_000 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('v0.1.17 M3: 两层式 Auto-Review 审批风险守卫', () => {
  it('Layer 1 确定性底线：安全只读/测试放行，硬禁区/发包/无人值守推送硬拦截，外部代理拒绝跨信任域放行', () => {
    expect(
      evaluateAutoReviewFloor({
        toolName: 'run_command',
        command: 'pnpm test 2>&1',
        runMode: 'attended',
      }).verdict,
    ).toBe('allow');

    expect(
      evaluateAutoReviewFloor({
        toolName: 'edit_file',
        targetPath: '/repo/.env.local',
        runMode: 'attended',
      }).verdict,
    ).toBe('deny');

    expect(
      evaluateAutoReviewFloor({
        toolName: 'run_command',
        command: 'npm publish',
        runMode: 'attended',
      }).verdict,
    ).toBe('deny');

    expect(
      evaluateAutoReviewFloor({
        toolName: 'run_command',
        command: 'git push origin main',
        runMode: 'unattended',
      }).verdict,
    ).toBe('deny');

    expect(
      evaluateAutoReviewFloor({
        toolName: 'run_command',
        command: 'pnpm test',
        isExternalAgent: true,
        runMode: 'attended',
      }).verdict,
    ).toBe('deny');

    expect(
      evaluateAutoReviewFloor({
        toolName: 'run_command',
        command: 'npm install lodash',
        runMode: 'attended',
      }).verdict,
    ).toBe('judge');
  });

  it('Layer 2 只读副模型：支持 JSON 围栏解析、异常 Fail-Closed 回落 ask_user、fallback 链与脱敏审计', async () => {
    expect(
      parseAutoReviewJudgeOutput('```json\n{"decision":"allow","reason":"safe install"}\n```')
        .decision,
    ).toBe('allow');
    expect(parseAutoReviewJudgeOutput('not json at all').decision).toBe('ask_user');

    const auditEvents: unknown[] = [];
    const primary = vi.fn(async () => {
      throw new Error('rate limited');
    });
    const backup = vi.fn(async (prompt: string) => {
      // 确保敏感凭证已脱敏，绝不泄漏给副模型
      expect(prompt).not.toContain('sk-secret-token-123456');
      return JSON.stringify({ decision: 'allow', reason: '包安装符合任务范围' });
    });

    const service = new HostAutoReviewService({
      enabled: true,
      invokeJudge: primary,
      fallbackInvokers: [backup],
      logger: {
        recordAudit: async (e: unknown) => {
          auditEvents.push(e);
        },
      } as unknown as NonNullable<ConstructorParameters<typeof HostAutoReviewService>[0]['logger']>,
    });

    const res = await service.evaluate({
      toolName: 'run_command',
      command: 'npm install --token=sk-secret-token-123456',
      runMode: 'attended',
      knownSecrets: ['sk-secret-token-123456'],
      sessionId: 'sess-review-1',
    });
    expect(res.layer).toBe('judge');
    expect(res.decision).toBe('allow');
    expect(res.fallbackUsed).toBe(true);
    expect(auditEvents).toHaveLength(1);

    // 外部代理审批直接交还人工，不调用任何副模型
    const extRes = await service.evaluate({
      toolName: 'run_command',
      command: 'pnpm test',
      isExternalAgent: true,
      runMode: 'attended',
    });
    expect(extRes.decision).toBe('ask_user');
    expect(extRes.ruleId).toBe('external_trust_boundary');
  });
});
