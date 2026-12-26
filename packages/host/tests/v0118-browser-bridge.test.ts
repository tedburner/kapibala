import type { EventLogger, LogInput } from '@kiturone/kapibala';
import { describe, expect, it } from 'vitest';
import {
  type HostBrowserBridge,
  HostBrowserService,
  createHostBrowserTools,
  isLoopbackBrowserTarget,
} from '../src/host/browser/index.js';

function createMemoryLogger(): { logger: EventLogger; audits: LogInput[] } {
  const audits: LogInput[] = [];
  return {
    audits,
    logger: {
      record: async () => {},
      recordAudit: async (evt) => {
        audits.push(evt);
      },
    },
  };
}

describe('v0.1.18 HostBrowserService', () => {
  it('returns BROWSER_UNAVAILABLE when no desktop browser bridge is attached', async () => {
    const svc = new HostBrowserService();
    expect(svc.isAvailable()).toBe(false);
    await expect(svc.getState()).rejects.toThrow('BROWSER_UNAVAILABLE');
  });

  it('allows explicit-port loopback URLs and blocks non-loopback / private / file URLs with audit log', async () => {
    expect(isLoopbackBrowserTarget('http://localhost:5173/app').ok).toBe(true);
    expect(isLoopbackBrowserTarget('http://127.0.0.1:3000').ok).toBe(true);
    expect(isLoopbackBrowserTarget('http://[::1]:8080').ok).toBe(true);
    expect(isLoopbackBrowserTarget('https://example.com').ok).toBe(false);
    expect(isLoopbackBrowserTarget('http://169.254.169.254:80/latest/meta-data').ok).toBe(false);
    expect(isLoopbackBrowserTarget('file:///etc/passwd').ok).toBe(false);
    expect(isLoopbackBrowserTarget('http://user:pass@localhost:5173').ok).toBe(false);
    expect(isLoopbackBrowserTarget('http://localhost:22').ok).toBe(false);
    expect(
      isLoopbackBrowserTarget('http://localhost:5174', { hostOrigin: 'http://localhost:5174' }).ok,
    ).toBe(false);

    const { logger, audits } = createMemoryLogger();
    const bridge: HostBrowserBridge = {
      getState: async () => ({
        open: true,
        url: 'http://localhost:5173/',
        title: 'Dev App',
        errorCount: 1,
        warningCount: 0,
        networkErrorCount: 0,
      }),
      getDiagnostics: async () => ({
        console: [{ level: 'error', text: 'TypeError: boom', timestamp: 1 }],
        network: [],
      }),
      captureScreenshot: async () => ({
        dataUrl: 'data:image/png;base64,AA==',
        width: 100,
        height: 80,
      }),
      navigate: async (url) => ({
        open: true,
        url,
        title: 'Navigated',
        errorCount: 0,
        warningCount: 0,
        networkErrorCount: 0,
      }),
    };

    const svc = new HostBrowserService({ bridge, logger });
    expect(svc.isAvailable()).toBe(true);

    await expect(svc.navigate('http://169.254.169.254/latest/meta-data', 'sess-1')).rejects.toThrow(
      'BROWSER_NAVIGATION_BLOCKED',
    );
    expect(
      audits.some((a) => a.event === 'browser.navigation_blocked' && a.domain === 'host.browser'),
    ).toBe(true);

    const nav = await svc.navigate('http://localhost:5173/dashboard', 'sess-1');
    expect(nav.url).toBe('http://localhost:5173/dashboard');
    const diag = await svc.getDiagnostics('sess-1');
    expect(diag.console).toHaveLength(1);
    const shot = await svc.captureScreenshot('sess-1');
    expect(shot?.width).toBe(100);
    expect(audits.filter((a) => a.event === 'browser.action_executed').length).toBe(3);

    const tools = createHostBrowserTools(svc, 'sess-1');
    expect(tools.map((t) => t.name)).toEqual([
      'browser_snapshot',
      'browser_console',
      'browser_network',
      'browser_screenshot',
      'browser_navigate',
      'browser_interact',
    ]);
    const snapJson = await tools[0]!.execute({}, {} as never);
    expect(snapJson).toContain('Dev App');
    const consoleJson = await tools[1]!.execute({ onlyErrors: true }, {} as never);
    expect(consoleJson).toContain('TypeError: boom');
    const tool = tools[3]!;
    const raw = await tool.execute({}, {
      stageImageBlob: async () => ({ type: 'image', mediaType: 'image/png', blobId: 'fixture' }),
    } as never);
    const result = tool.toExecutionResult?.(raw);
    expect(result?.content).not.toContain('base64');
    expect(result?.attachments).toMatchObject([{ type: 'image', blobId: 'fixture' }]);
  });
});
