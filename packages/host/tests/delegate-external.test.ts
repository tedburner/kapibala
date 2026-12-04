import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDelegateExternalTool } from '../src/host/external/delegate-tool.js';
import type { ExternalSessionService } from '../src/host/external/service.js';
import type { WorktreeService } from '../src/host/worktree/service.js';

const repoRoot = path.resolve(__dirname, '../../..');

function fakeExternal(overrides: {
  allow?: boolean;
  enabled?: boolean;
  delay?: number;
  snapshot?: unknown;
}): ExternalSessionService {
  return {
    listHarnesses: () => ({
      harnesses: [
        {
          id: 'claude-code',
          enabled: overrides.enabled !== false,
          allowProgrammaticDispatch: overrides.allow !== false,
        },
        {
          id: 'antigravity',
          enabled: true,
          allowProgrammaticDispatch: false,
        },
      ],
      templates: [],
    }),
    startSession: async () => {
      if (overrides.delay) await new Promise((resolve) => setTimeout(resolve, overrides.delay));
      return (
        overrides.snapshot ?? {
          session: { id: 'ext-1', status: 'idle' },
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'done: 3 files changed' }] },
          ],
        }
      );
    },
  } as unknown as ExternalSessionService;
}

function fakeWorktrees(): WorktreeService {
  return {
    create: async ({ projectRoot, name }: { projectRoot: string; name?: string }) => ({
      binding: {
        id: 'wt-1',
        projectRoot,
        worktreePath: path.join(projectRoot, '.kapibala/worktrees/wt-1'),
        branch: `kpbl/${name ?? 'task'}`,
        baseRef: 'main',
        baseCommit: 'abc',
        createdAt: Date.now(),
      },
      record: {},
      executionCwd: projectRoot,
      copiedIncludeFiles: [],
    }),
    diff: async (id: string) => ({
      id,
      branch: 'kpbl/delegate',
      baseCommit: 'abc',
      headCommit: 'def',
      additions: 10,
      deletions: 2,
      truncated: false,
      files: [{ path: 'a.ts' }, { path: 'b.ts' }],
    }),
  } as unknown as WorktreeService;
}

describe('delegate_external tool', () => {
  it('blocks antigravity and disabled harnesses before creating any worktree', async () => {
    const tool = createDelegateExternalTool({
      getExternal: () => fakeExternal({}),
      worktrees: fakeWorktrees(),
    });
    await expect(
      tool.execute({ harnessId: 'antigravity', prompt: 'do it' }, { rootDir: repoRoot }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_DISPATCH_NOT_ALLOWED' });
    const disabled = createDelegateExternalTool({
      getExternal: () => fakeExternal({ enabled: false }),
      worktrees: fakeWorktrees(),
    });
    await expect(
      disabled.execute({ harnessId: 'claude-code', prompt: 'do it' }, { rootDir: repoRoot }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_DISPATCH_NOT_ALLOWED' });
  });

  it('rejects non-Git projects with an actionable error', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-delegate-'));
    try {
      const tool = createDelegateExternalTool({
        getExternal: () => fakeExternal({}),
        worktrees: fakeWorktrees(),
      });
      await expect(
        tool.execute({ harnessId: 'claude-code', prompt: 'do it' }, { rootDir: directory }),
      ).rejects.toMatchObject({ code: 'EXTERNAL_DISPATCH_NOT_GIT' });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('forces one concurrent dispatch per harness and returns a bounded summary with diff stats', async () => {
    const tool = createDelegateExternalTool({
      getExternal: () => fakeExternal({ delay: 30 }),
      worktrees: fakeWorktrees(),
    });
    const first = tool.execute(
      { harnessId: 'claude-code', prompt: 'refactor auth' },
      { rootDir: repoRoot },
    );
    await expect(
      tool.execute({ harnessId: 'claude-code', prompt: 'second' }, { rootDir: repoRoot }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_DISPATCH_BUSY' });
    const result = await first;
    expect(result).toMatchObject({
      harnessId: 'claude-code',
      sessionId: 'ext-1',
      worktree: { id: 'wt-1' },
      summary: 'done: 3 files changed',
      diff: { additions: 10, deletions: 2, files: 2, truncated: false },
    });
  });

  it('forwards cancellation to the external turn and rejects an interrupted result', async () => {
    const controller = new AbortController();
    const external = fakeExternal({
      snapshot: {
        session: { id: 'ext-1', status: 'idle' },
        operation: { result: 'aborted' },
        messages: [],
      },
    });
    const startSession = external.startSession;
    external.startSession = (input, signal) => {
      expect(signal).toBe(controller.signal);
      return startSession(input, signal);
    };
    const tool = createDelegateExternalTool({
      getExternal: () => external,
      worktrees: fakeWorktrees(),
    });
    await expect(
      tool.execute(
        { harnessId: 'claude-code', prompt: 'Summarize the changelog.' },
        { rootDir: repoRoot, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: 'EXTERNAL_DISPATCH_ABORTED' });
  });
});
