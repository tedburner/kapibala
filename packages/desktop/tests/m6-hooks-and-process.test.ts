import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ViewHooksSnapshot } from '@kiturone/kapibala-host/view-model';
import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DesktopHost } from '../src/agent-host/desktop-host.js';
import { NOTIFICATION, PARAMS, RESULTS } from '../src/shared/contracts.js';

let HooksSection: FunctionComponent<Record<string, unknown>>;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).React = React;
  const hooksEntry: string = '../src/renderer/surfaces/settings/HooksSection.js';
  const mod = (await import(hooksEntry)) as {
    HooksSection: FunctionComponent<Record<string, unknown>>;
  };
  HooksSection = mod.HooksSection;
});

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

describe('Desktop M6 hooks section, DesktopHost IPC & watch.triggered process_exit', () => {
  it('validates hooks IPC contracts and watch.triggered process_exit notification', () => {
    expect(PARAMS['hooks.list'].parse({ workspaceId: 'ws-1' })).toEqual({ workspaceId: 'ws-1' });
    expect(
      PARAMS['hooks.toggle'].parse({
        workspaceId: 'ws-1',
        hookId: 'proj-lint',
        enabled: false,
        scope: 'project',
      }),
    ).toMatchObject({ hookId: 'proj-lint', enabled: false });

    const fakeDigest = 'a'.repeat(64);
    expect(
      PARAMS['hooks.approveProject'].parse({ workspaceId: 'ws-1', sha256: fakeDigest }),
    ).toEqual({ workspaceId: 'ws-1', sha256: fakeDigest });

    expect(
      NOTIFICATION.parse({
        type: 'watch.triggered',
        sessionId: 'sess-1',
        watchId: 'watch-1',
        kind: 'process_exit',
        state: 'fired',
      }),
    ).toMatchObject({ kind: 'process_exit', state: 'fired' });
  });

  it('handles hooks.list, hooks.approveProject, and hooks.toggle in DesktopHost with project trust gate', async () => {
    const homeDir = makeTempDir('kpbl-desk-m6-home-');
    const projectDir = makeTempDir('kpbl-desk-m6-proj-');
    const host = new DesktopHost(homeDir, async () => {});

    try {
      const ws = (await host.dispatch('workspace.pick', {}, projectDir)) as {
        id: string;
        trustToken: string;
      };
      fs.mkdirSync(path.join(projectDir, '.kapibala'), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, '.kapibala', 'hooks.json'),
        JSON.stringify({
          version: 1,
          hooks: {
            PostToolUse: [
              {
                id: 'proj-lint',
                matcher: 'write_file|edit_file',
                command: 'pnpm lint',
              },
            ],
          },
        }),
        'utf8',
      );

      // Untrusted workspace -> pendingApproval true, approveProject rejected
      const untrustedSnap = RESULTS['hooks.list'].parse(
        await host.dispatch('hooks.list', { workspaceId: ws.id }),
      );
      expect(untrustedSnap.projectStatus.exists).toBe(true);
      expect(untrustedSnap.projectStatus.trusted).toBe(false);
      expect(untrustedSnap.projectStatus.pendingApproval).toBe(true);
      await expect(
        host.dispatch('hooks.approveProject', {
          workspaceId: ws.id,
          sha256: untrustedSnap.projectStatus.currentSha256!,
        }),
      ).rejects.toThrow(/PROJECT_UNTRUSTED/);

      // Trust workspace, then approve project hooks digest
      await host.dispatch('workspace.confirmTrust', {
        workspaceId: ws.id,
        trustToken: ws.trustToken,
        accept: true,
      });
      const approvedSnap = RESULTS['hooks.approveProject'].parse(
        await host.dispatch('hooks.approveProject', {
          workspaceId: ws.id,
          sha256: untrustedSnap.projectStatus.currentSha256!,
        }),
      );
      expect(approvedSnap.projectStatus.approved).toBe(true);
      expect(approvedSnap.projectHooks[0]!.active).toBe(true);
      expect(fs.existsSync(path.join(homeDir, '.kapibala', 'trust-digests.json'))).toBe(true);
      expect(fs.existsSync(path.join(projectDir, '.kapibala', 'trust-digests.json'))).toBe(false);

      // Toggle hook off
      const toggledSnap = RESULTS['hooks.toggle'].parse(
        await host.dispatch('hooks.toggle', {
          workspaceId: ws.id,
          hookId: 'proj-lint',
          enabled: false,
          scope: 'project',
        }),
      );
      expect(toggledSnap.projectHooks[0]!.enabled).toBe(false);
      expect(toggledSnap.projectHooks[0]!.active).toBe(false);
    } finally {
      await host.disconnect();
    }
  });

  it('renders pending project digest approval banner, matcher badge, and toggle switch in HooksSection', () => {
    const fakeDigest = 'b'.repeat(64);
    const snapshot: ViewHooksSnapshot = {
      globalHooks: [
        {
          id: 'global-stop',
          scope: 'global',
          event: 'Stop',
          command: 'pnpm typecheck',
          timeoutMs: 20_000,
          enabled: true,
          active: true,
        },
      ],
      projectHooks: [
        {
          id: 'proj-pre',
          scope: 'project',
          event: 'PreToolUse',
          command: 'node check.mjs',
          matcher: 'run_command',
          timeoutMs: 10_000,
          enabled: true,
          active: false,
        },
      ],
      projectStatus: {
        exists: true,
        trusted: true,
        approved: false,
        pendingApproval: true,
        currentSha256: fakeDigest,
        invalidCount: 0,
        hooks: [
          {
            id: 'proj-pre',
            scope: 'project',
            event: 'PreToolUse',
            command: 'node check.mjs',
            matcher: 'run_command',
            timeoutMs: 10_000,
            enabled: true,
            active: false,
          },
        ],
      },
    };

    const html = renderToStaticMarkup(
      createElement(HooksSection, { workspaceId: 'ws-demo', initialSnapshot: snapshot }),
    );
    expect(html).toContain('生命周期钩子（Hooks）');
    expect(html).toContain('项目钩子配置待确认摘要');
    expect(html).toContain('批准项目钩子');
    expect(html).toContain('global-stop');
    expect(html).toContain('proj-pre');
    expect(html).toContain('匹配：run_command');
    expect(html).toContain('切换钩子 proj-pre 启用状态');

    const untrustedHtml = renderToStaticMarkup(
      createElement(HooksSection, {
        workspaceId: 'ws-demo',
        initialSnapshot: {
          ...snapshot,
          projectStatus: { ...snapshot.projectStatus, trusted: false },
        },
      }),
    );
    expect(untrustedHtml).toContain('当前项目工作区尚未授信');
    expect(untrustedHtml).toMatch(/disabled[^>]*>批准项目钩子/);
  });
});
