import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { LocalClient } from '@kiturone/kapibala-host/client';
import { loadSettings, trustProject } from '@kiturone/kapibala-host/internal';
import { PROTOCOL_VERSION } from '@kiturone/kapibala-host/protocol';
import { createStdioTransport } from '@kiturone/kapibala-host/transport';
import { afterEach, describe, expect, it } from 'vitest';
import { handleV019LocalRpc } from '../src/local-host/routes/cron-oauth.js';
import { LocalHostServer } from '../src/local-host/server.js';
import type { SessionResources } from '../src/local-host/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function connectClient(server: LocalHostServer, capabilities: readonly string[]) {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const clientTransport = createStdioTransport(s2c, c2s);
  const serverTransport = createStdioTransport(c2s, s2c);
  const acceptTask = server.accept(serverTransport);
  const client = await LocalClient.connect(clientTransport, {
    protocolVersion: PROTOCOL_VERSION,
    clientName: 'security-gate-test',
    capabilities: [...capabilities],
  });
  return {
    client,
    close: async () => {
      await client.close();
      c2s.end();
      s2c.end();
      await acceptTask.catch(() => {});
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('LocalHostServer authorization and trust gates', () => {
  it('rejects read-only observers on memory/write, lsp/approve, lsp/revoke, and agents/importRun', async () => {
    const homeDir = makeTempDir('kpbl-sec-home-');
    const trustedWs = makeTempDir('kpbl-sec-trusted-');
    trustProject(loadSettings({ homeDir }).settings, trustedWs, { homeDir });

    const server = new LocalHostServer({
      homeDir,
      create: async (): Promise<SessionResources> => ({
        conversationId: 'conv-sec-1',
        history: () => [],
        run: async function* () {},
        dispose: async () => {},
      }),
    });

    const controller = await connectClient(server, [...server.capabilities]);
    const observer = await connectClient(server, [...server.capabilities]);
    try {
      const created = await controller.client.call('session/create', {
        workspaceRoot: trustedWs,
      });
      await controller.client.call('session/attach', {
        sessionId: created.sessionId,
        mode: 'control',
      });
      await observer.client.call('session/attach', {
        sessionId: created.sessionId,
        mode: 'observe',
      });

      // Read-only observer can still read memory/state and lsp/status
      const memState = await observer.client.call('memory/state', {
        sessionId: created.sessionId,
      });
      expect(memState.exists).toBe(false);

      // Read-only observer MUST be rejected on session-scoped mutations
      await expect(
        observer.client.call('memory/write', {
          sessionId: created.sessionId,
          content: '# unauthorized write',
        }),
      ).rejects.toThrow(/CONTROL_REQUIRED/);

      await expect(
        observer.client.call('lsp/approve', {
          sessionId: created.sessionId,
          languageId: 'typescript',
        }),
      ).rejects.toThrow(/CONTROL_REQUIRED/);

      await expect(
        observer.client.call('lsp/revoke', {
          sessionId: created.sessionId,
          languageId: 'typescript',
        }),
      ).rejects.toThrow(/CONTROL_REQUIRED/);

      await expect(
        observer.client.call('agents/importRun', {
          sessionId: created.sessionId,
          scope: 'project',
          items: [{ harness: 'claude', name: 'reviewer', sourceDigest: 'deadbeef' }],
        }),
      ).rejects.toThrow(/CONTROL_REQUIRED/);

      // Controller CAN write memory
      const written = await controller.client.call('memory/write', {
        sessionId: created.sessionId,
        content: '# authorized write',
      });
      expect(written.deleted).toBe(false);
    } finally {
      await observer.close();
      await controller.close();
      await server.shutdown();
    }
  });

  it('rejects untrusted workspaces on permissions/hooks/plugins approveProject, project-scoped mutations, and automation/create', async () => {
    const homeDir = makeTempDir('kpbl-sec-untrust-home-');
    const untrustedWs = makeTempDir('kpbl-sec-untrusted-');
    const fakeSha = 'a'.repeat(64);

    const server = new LocalHostServer({
      homeDir,
      create: async (): Promise<SessionResources> => ({
        conversationId: 'conv-sec-2',
        history: () => [],
        run: async function* () {},
        dispose: async () => {},
      }),
    });

    const conn = await connectClient(server, [...server.capabilities]);
    try {
      await expect(
        conn.client.call('permissions/approveProject', {
          workspaceRoot: untrustedWs,
          sha256: fakeSha,
        }),
      ).rejects.toThrow(/TRUST_REQUIRED/);

      await expect(
        conn.client.call('permissions/upsert', {
          workspaceRoot: untrustedWs,
          scope: 'project',
          rule: {
            action: 'write_file',
            resource: 'src/**',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        }),
      ).rejects.toThrow(/TRUST_REQUIRED/);

      await expect(
        conn.client.call('hooks/approveProject', {
          workspaceRoot: untrustedWs,
          sha256: fakeSha,
        }),
      ).rejects.toThrow(/TRUST_REQUIRED/);

      await expect(
        conn.client.call('hooks/toggle', {
          workspaceRoot: untrustedWs,
          hookId: 'any-hook',
          enabled: true,
          scope: 'project',
        }),
      ).rejects.toThrow(/TRUST_REQUIRED/);

      await expect(
        conn.client.call('plugins/approveProject', {
          workspaceRoot: untrustedWs,
          pluginId: 'demo-plugin',
          sha256: fakeSha,
        }),
      ).rejects.toThrow(/TRUST_REQUIRED/);

      await expect(
        conn.client.call('plugins/toggle', {
          workspaceRoot: untrustedWs,
          pluginId: 'demo-plugin',
          scope: 'project',
          enabled: true,
        }),
      ).rejects.toThrow(/TRUST_REQUIRED/);

      // automation/create: validate untrusted and relative workspaceRoot via server's resolveTrustedWorkspace
      const v019Context = {
        homeDir,
        observability: server.observability,
        requireCapability: () => {},
        resolveTrustedWorkspace: (workspaceRoot: string) =>
          (
            server as unknown as {
              resolveTrustedWorkspace(root: string): { readonly root: string };
            }
          ).resolveTrustedWorkspace(workspaceRoot),
      };

      await expect(
        handleV019LocalRpc(
          {
            jsonrpc: '2.0',
            id: 'c:1',
            method: 'automation/create',
            params: {
              name: 'untrusted-cron',
              workspaceRoot: untrustedWs,
              prompt: 'do something',
              cronExpression: '0 9 * * *',
            },
          },
          v019Context,
        ),
      ).rejects.toThrow(/TRUST_REQUIRED/);

      // Relative workspaceRoot on automation/create is also rejected
      await expect(
        handleV019LocalRpc(
          {
            jsonrpc: '2.0',
            id: 'c:2',
            method: 'automation/create',
            params: {
              name: 'relative-cron',
              workspaceRoot: 'relative/path',
              prompt: 'do something',
              cronExpression: '0 9 * * *',
            },
          },
          v019Context,
        ),
      ).rejects.toThrow(/INVALID_PARAMS/);
    } finally {
      await conn.close();
      await server.shutdown();
    }
  });
});

it('只有持有当前控制权且 runId 一致的连接能向活动运行纠偏', async () => {
  const homeDir = makeTempDir('kpbl-steer-home-');
  const workspaceRoot = makeTempDir('kpbl-steer-ws-');
  trustProject(loadSettings({ homeDir }).settings, workspaceRoot, { homeDir });
  const received: string[][] = [];
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const server = new LocalHostServer({
    homeDir,
    create: async (): Promise<SessionResources> => ({
      conversationId: 'steer-conv',
      history: () => [],
      async *run() {
        yield { type: 'text_delta', text: 'started' };
        await pending;
      },
      async submitSteer(id, text) {
        received.push([id, text]);
        return true;
      },
      dispose: async () => {},
    }),
  });
  const controller = await connectClient(server, server.capabilities);
  const observer = await connectClient(server, server.capabilities);
  try {
    const { sessionId } = await controller.client.call('session/create', { workspaceRoot });
    const { streamEpoch, controlEpoch } = await controller.client.call('session/attach', {
      sessionId,
      mode: 'control',
    });
    await observer.client.call('session/attach', { sessionId, mode: 'observe' });
    const control = { sessionId, streamEpoch, controlEpoch };
    const { runId } = await controller.client.call('run/start', {
      ...control,
      clientOperationId: 'op',
      input: 'hello',
    });
    const request = { ...control, runId, messageId: 'm1', input: 'change direction' };
    await expect(observer.client.call('run/steer', request)).rejects.toThrow(/CONTROL_REQUIRED/);
    expect(await controller.client.call('run/steer', { ...request, runId: 'old' })).toEqual({
      accepted: false,
    });
    expect(await controller.client.call('run/steer', request)).toEqual({ accepted: true });
    expect(received).toEqual([['m1', 'change direction']]);
  } finally {
    finish();
    await observer.close();
    await controller.close();
    await server.shutdown();
  }
});

it('同批连续发送 host/shutdown 与 run/start 时同步进入停机并拒绝后到运行', async () => {
  const homeDir = makeTempDir('kpbl-shutdown-home-');
  const workspaceRoot = makeTempDir('kpbl-shutdown-ws-');
  trustProject(loadSettings({ homeDir }).settings, workspaceRoot, { homeDir });
  let runStarted = false;
  const server = new LocalHostServer({
    homeDir,
    create: async (): Promise<SessionResources> => ({
      conversationId: 'conv-shutdown-order',
      history: () => [],
      async *run() {
        runStarted = true;
        yield { type: 'text_delta', text: 'unexpected' };
      },
      dispose: async () => {},
    }),
  });
  const conn = await connectClient(server, server.capabilities);
  try {
    const { sessionId } = await conn.client.call('session/create', { workspaceRoot });
    const { streamEpoch, controlEpoch } = await conn.client.call('session/attach', {
      sessionId,
      mode: 'control',
    });
    const shutdownTask = conn.client.call('host/shutdown', {});
    const runTask = conn.client.call('run/start', {
      sessionId,
      streamEpoch,
      controlEpoch,
      clientOperationId: 'op-after-shutdown',
      input: 'should-not-start',
    });
    await expect(shutdownTask).resolves.toEqual({ stopped: true });
    await expect(runTask).rejects.toThrow(/SHUTTING_DOWN/);
    expect(runStarted).toBe(false);
  } finally {
    await conn.close();
    await server.shutdown();
  }
});
