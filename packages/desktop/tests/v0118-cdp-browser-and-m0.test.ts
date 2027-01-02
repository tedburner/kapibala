import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { evaluateNativeApprovalWithAutoReview } from '../src/agent-host/auto-review-wire.js';
import { CdpDiagnosticsBuffer } from '../src/main/browser/cdp-ring-buffer.js';
import { isBlockedBrowserSubresourceUrl } from '../src/main/browser/cdp-security-guard.js';
import { CdpSessionBridge } from '../src/main/browser/cdp-session-bridge.js';
import { DesktopLedgerBridge } from '../src/renderer/app/desktop-ledger-bridge.js';
import {
  formatBrowserIssuesForAgent,
  guardBrowserNavigationUrl,
  redactBrowserText,
  sanitizeBrowserUrlForDisplay,
} from '../src/shared/cdp-browser.js';
import { resolveSteerTarget } from '../src/shared/contracts/browser-steer.js';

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

    const aborted = new AbortController();
    aborted.abort();
    const abortedRes = await evaluateNativeApprovalWithAutoReview({
      request: { toolName: 'run_command', input: { command: 'pnpm test' } } as never,
      homeDir: tmpHome,
      sessionId: 's1',
      signal: aborted.signal,
    });
    expect(abortedRes).toBeNull();

    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('resolveSteerTarget 正确解析 native sessionKey 为 workspaceId + conversationId 并拒绝外部会话', () => {
    expect(resolveSteerTarget('ws-fallback', 'native:ws-1:conv-42')).toEqual({
      workspaceId: 'ws-1',
      sessionId: 'conv-42',
    });
    expect(resolveSteerTarget('ws-1', 'bare-sess-id')).toEqual({
      workspaceId: 'ws-1',
      sessionId: 'bare-sess-id',
    });
    expect(resolveSteerTarget('ws-1', 'external:ext-1')).toBeNull();
    expect(resolveSteerTarget(null, 'bare-sess-id')).toBeNull();
  });
});

it('审批守卫保留人工边界、完整目标和凭据隔离', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-guard-'));
  const key = 'fixture-opaque-value-23456';
  const fetchMock = vi.fn(
    async () =>
      new Response(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: JSON.stringify({ decision: 'allow', reason: 'fixture' }) },
              finish_reason: 'stop',
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );
  vi.stubGlobal('fetch', fetchMock);
  try {
    fs.mkdirSync(path.join(homeDir, '.kapibala'));
    fs.writeFileSync(
      path.join(homeDir, '.kapibala', 'settings.json'),
      JSON.stringify({
        defaultModel: 'primary',
        profiles: ['primary', 'secondary'].map((id) => ({
          id,
          name: id,
          modelName: id,
          provider: 'openai-compatible',
          baseURL: 'http://127.0.0.1:1/v1',
          apiKeyEnv: 'NONE',
          apiKey: id === 'primary' ? key : 'mock-secondary',
        })),
        autoReview: { enabled: true, advisorModelId: 'secondary' },
      }),
    );
    const check = (toolName: string, extra: Record<string, unknown> = {}) =>
      evaluateNativeApprovalWithAutoReview({
        homeDir,
        sessionId: 's',
        request: {
          toolName,
          input: { command: 'pnpm test' },
          capabilities: [],
          rootDir: homeDir,
          sessionAllowed: false,
          ...extra,
        },
      });
    for (const name of [
      'delegate_external',
      'delegate_external_approval',
      'cron_create',
      'cron_delete',
      'browser_interact',
      'browser_navigate',
      'mcp_start',
    ])
      expect.soft(await check(name)).toBeNull();
    for (const sandboxEscalation of ['network-only', 'unsandboxed'])
      expect.soft(await check('run_command', { shell: { sandboxEscalation } })).toBeNull();
    expect.soft(await check('run_command', { batchItems: [{}, {}] })).toBeNull();
    expect
      .soft(await check('apply_patch', { input: { patch: 'test' }, impactedPaths: ['a', '.env'] }))
      .toBe('deny_once');
    expect.soft(fetchMock).not.toHaveBeenCalled();
    const receipt = { eligible: true, layer: undefined };
    expect(
      await check('run_command', { input: { command: `demo ${key}` }, autoReview: receipt }),
    ).toBe('allow_once');
    expect(receipt.layer).toBe('judge');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(key);
  } finally {
    vi.unstubAllGlobals();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
it('诊断摘要不含多段 Cookie、JSON 密码或令牌，并仅允许安全开发端口 WebSocket', () => {
  const b = new CdpDiagnosticsBuffer();
  b.pushConsole({
    level: 'error',
    text: 'Cookie: theme=dark; sid=FAKECOOKIE\n{"password":"OPAQUE","token":"EXAMPLE"}',
  });
  expect.soft(formatBrowserIssuesForAgent(b.snapshot())).not.toMatch(/FAKECOOKIE|OPAQUE|EXAMPLE/);
  const reserved = ['http://127.0.0.1:5173'];
  expect(guardBrowserNavigationUrl('http://localhost:5173/', undefined, reserved).allowed).toBe(
    false,
  );
  expect(isBlockedBrowserSubresourceUrl('http://localhost:5173/app', undefined, reserved)).toBe(
    true,
  );
  expect(isBlockedBrowserSubresourceUrl('ws://localhost:5173/hmr', undefined, reserved)).toBe(true);
  expect(isBlockedBrowserSubresourceUrl('ws://localhost:5173/hmr')).toBe(false);
  expect(isBlockedBrowserSubresourceUrl('ws://localhost:5173/hmr', 'http://localhost:5173')).toBe(
    true,
  );
});
it('较早发起的重连快照不能覆盖同 ID 的新文本', () => {
  const b = new DesktopLedgerBridge();
  b.markLiveWrite('s', 'id', 20);
  expect(
    b.reconcileSnapshot('s', [{ id: 'id', text: 'long' }], [{ id: 'id', text: 'lo' }], 10)[0]?.text,
  ).toBe('long');
});

it('浏览器审计降级写盘仍可查询动作与拦截原因', async () => {
  const { appendMainFallbackLog, queryLogsFromMainDisk } = await import(
    '../src/main/main-logger.js'
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cdp-audit-'));
  try {
    appendMainFallbackLog(home, {
      level: 'warn',
      event: 'browser.navigation_blocked',
      fields: { scheme: 'http', reason: '受限端口' },
    });
    appendMainFallbackLog(home, {
      level: 'info',
      event: 'browser.action_executed',
      fields: { browserAction: 'open', ok: true },
    });
    const rows = queryLogsFromMainDisk(home, { channel: 'audit' });
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          domain: 'desktop.browser',
          fields: { scheme: 'http', reason: '受限端口' },
        }),
        expect.objectContaining({
          domain: 'desktop.browser',
          fields: { browserAction: 'open', ok: true },
        }),
      ]),
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
it('Steer 延迟回执期间重排不会删除其他消息或重复发送', async () => {
  const dispatchPath = '../src/renderer/surfaces/composer/steer-dispatch.js';
  const { reserveSteer, canSteerText } = await import(dispatchPath);
  const { useSessionStore: store } = await import('../src/renderer/stores/index.js');
  const a = { text: 'a', references: [] };
  const b = { text: 'b', references: [] };
  expect(canSteerText({ ...a, text: '/help' })).toBe(false);
  expect(canSteerText({ ...a, attachments: [{} as never] })).toBe(false);
  expect(canSteerText({ ...a, references: [{} as never] })).toBe(false);
  store.setState({ queuedSendByKey: { s: [a, b] } });
  let ack!: (ok: boolean) => void;
  const send = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        ack = resolve;
      }),
  );
  const delivery = reserveSteer('s', a, send);
  await reserveSteer('s', a, send);
  expect(send).toHaveBeenCalledTimes(1);
  store.setState({ queuedSendByKey: { s: [b, a] } });
  ack(true);
  await delivery;
  expect(store.getState().queuedSendByKey.s).toEqual([b]);
  store.getState().clearQueuedSend('s');
});

it('批量推送高频 CDP 事件，隐藏期间仅缓存并在恢复可见时补发', () => {
  vi.useFakeTimers();
  try {
    const onDiagnosticsChanged = vi.fn();
    const bridge = new CdpSessionBridge({
      window: {} as Electron.BrowserWindow,
      onStateChanged: vi.fn(),
      onDiagnosticsChanged,
    });
    const bounds = { x: 0, y: 0, width: 400, height: 400, visible: true };
    // 直接投递调试器事件，避免真实 Chromium 调度把同一批事件拆至多个窗口。
    const emit = (value: string) =>
      // biome-ignore lint/complexity/useLiteralKeys: 私有方法只在单测通过索引访问，避免向生产 API 暴露调试入口。
      bridge['handleCdpEvent']('Runtime.consoleAPICalled', { type: 'log', args: [{ value }] });
    bridge.setBounds(bounds);
    for (let i = 0; i < 500; i++) emit(String(i));
    vi.advanceTimersByTime(60);
    expect(onDiagnosticsChanged).toHaveBeenCalledTimes(1);
    expect(onDiagnosticsChanged.mock.calls[0]![0].console.at(-1).text).toBe('499');
    emit('pending');
    bridge.setBounds({ ...bounds, visible: false });
    emit('hidden');
    vi.advanceTimersByTime(180);
    expect(onDiagnosticsChanged).toHaveBeenCalledTimes(1);
    bridge.setBounds(bounds);
    vi.advanceTimersByTime(60);
    expect(onDiagnosticsChanged).toHaveBeenCalledTimes(2);
    expect(onDiagnosticsChanged.mock.calls[1]![0].console.at(-1).text).toBe('hidden');
  } finally {
    vi.useRealTimers();
  }
});
