import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { evaluateNativeApprovalWithAutoReview } from '../src/agent-host/auto-review-wire.js';
import { CdpDiagnosticsBuffer } from '../src/main/browser/cdp-ring-buffer.js';
import { isBlockedBrowserSubresourceUrl } from '../src/main/browser/cdp-security-guard.js';
import { DesktopLedgerBridge } from '../src/renderer/app/desktop-ledger-bridge.js';
import {
  formatBrowserIssuesForAgent,
  guardBrowserNavigationUrl,
  redactBrowserText,
  sanitizeBrowserUrlForDisplay,
} from '../src/shared/cdp-browser.js';

describe('v0.1.18 CDP 浏览器安全守卫、脱敏缓冲与 M0 接线', () => {
  it('严格放行本机回环开发端口，拦截私网、云元数据 IP、file:// 与宿主自身端口', () => {
    const ok = guardBrowserNavigationUrl('http://localhost:5173/app', 'http://localhost:5174');
    expect(ok.allowed).toBe(true);

    const selfPort = guardBrowserNavigationUrl('http://localhost:5174/', 'http://localhost:5174');
    expect(selfPort.allowed).toBe(false);

    const ext = guardBrowserNavigationUrl('https://example.com/docs');
    expect(ext.allowed).toBe(false);
    if (!ext.allowed) expect(ext.openExternalUrl).toBe('https://example.com/docs');

    const meta = guardBrowserNavigationUrl('http://169.254.169.254/latest/meta-data');
    expect(meta.allowed).toBe(false);

    expect(isBlockedBrowserSubresourceUrl('http://169.254.169.254/latest/meta-data')).toBe(true);
    expect(isBlockedBrowserSubresourceUrl('file:///etc/passwd')).toBe(true);
    expect(isBlockedBrowserSubresourceUrl('http://192.168.1.10:8080/api')).toBe(true);
    expect(isBlockedBrowserSubresourceUrl('http://localhost:5173/assets/app.js')).toBe(false);
  });

  it('CdpDiagnosticsBuffer 自动脱敏敏感凭据、限制环形上限并正确生成 Agent 报错摘要', () => {
    const buf = new CdpDiagnosticsBuffer(12);
    for (let i = 0; i < 15; i += 1) {
      buf.pushConsole({ level: 'log', text: `line ${i}` });
    }
    expect(buf.snapshot().console).toHaveLength(12);

    const entry = buf.pushConsole({
      level: 'error',
      text: 'Auth failed: Bearer super_secret_token_123456 and sk-secretkey999999',
      url: 'http://localhost:5173/login?token=abc123&page=1',
      lineNumber: 42,
    });
    expect(entry.text).not.toContain('super_secret_token_123456');
    expect(entry.text).not.toContain('sk-secretkey999999');
    expect(entry.url).toContain('token=REDACTED');

    buf.recordRequestStart('req-1', 'POST', 'http://localhost:5173/api?api_key=xyz', 100);
    const net = buf.recordResponse('req-1', 500, 'Internal Server Error', undefined, 160);
    expect(net.ok).toBe(false);
    expect(net.durationMs).toBe(60);
    expect(net.url).toContain('api_key=REDACTED');

    expect(buf.counts()).toEqual({ errorCount: 1, warningCount: 0, networkErrorCount: 1 });

    const summary = formatBrowserIssuesForAgent(buf.snapshot());
    expect(summary).toContain('[内嵌浏览器诊断摘要]');
    expect(summary).toContain('POST');
    expect(summary).toContain('500');
    expect(redactBrowserText('Cookie: sid=topsecret')).toContain('[REDACTED]');
    expect(sanitizeBrowserUrlForDisplay('http://user:pass@localhost:3000/?secret=1')).not.toContain(
      'pass',
    );
  });

  it('DesktopLedgerBridge 防止过期快照擦除实时写入并支持 60ms 合流同步刷新', () => {
    const bridge = new DesktopLedgerBridge({ coalesceWindowMs: 60 });
    bridge.markLiveWrite('s1', 'm2', 200);
    const reconciled = bridge.reconcileSnapshot(
      's1',
      [
        { id: 'm1', text: 'first' },
        { id: 'm2', text: 'live-local' },
      ],
      [{ id: 'm1', text: 'first' }],
      100, // 发起于 m2 写入之前的过期快照
    );
    expect(reconciled.map((m) => m.id)).toEqual(['m1', 'm2']);

    const flushed: string[] = [];
    bridge.pushStreamDelta('s1', 'A', (m) => flushed.push(m));
    bridge.pushStreamDelta('s1', 'B', (m) => flushed.push(m));
    bridge.pushStreamDelta('s1', 'C', (m) => flushed.push(m));
    bridge.flushStream('s1');
    expect(flushed).toEqual(['A', 'BC']);
    bridge.dispose();
  });

  it('Auto-Review 实时审批接线在关闭时回落人工，开启时按 Layer 1 底线放行安全命令并拦截发包', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-ar-wire-'));
    const kpblDir = path.join(tmpHome, '.kapibala');
    fs.mkdirSync(kpblDir, { recursive: true });

    // 默认未开启 -> 回落人工（null）
    const offRes = await evaluateNativeApprovalWithAutoReview({
      request: { toolName: 'run_command', input: { command: 'pnpm test' } } as never,
      homeDir: tmpHome,
      sessionId: 's1',
    });
    expect(offRes).toBeNull();

    // 全局开启 Auto-Review
    fs.writeFileSync(
      path.join(kpblDir, 'settings.json'),
      JSON.stringify({
        defaultModel: 'deepseek-flash',
        profiles: [],
        autoReview: { enabled: true },
      }),
    );

    const recordAudit = vi.fn(async () => {});
    const allowRes = await evaluateNativeApprovalWithAutoReview({
      request: { toolName: 'run_command', input: { command: 'pnpm test' } } as never,
      homeDir: tmpHome,
      sessionId: 's1',
      logger: { record: async () => {}, recordAudit },
    });
    expect(allowRes).toBe('allow_once');
    expect(recordAudit).toHaveBeenCalled();

    const denyRes = await evaluateNativeApprovalWithAutoReview({
      request: { toolName: 'run_command', input: { command: 'npm publish' } } as never,
      homeDir: tmpHome,
      sessionId: 's1',
    });
    expect(denyRes).toBe('deny_once');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  });
});
