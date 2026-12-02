import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  AgentSession,
  type ModelEvent,
  type ModelProfile,
  type ModelProvider,
  type ModelRequest,
  builtinTools,
} from '@kiturone/kapibala';
import { LocalClient } from '@kiturone/kapibala-host/client';
import { buildSessionEvidence } from '@kiturone/kapibala-host/internal';
import { PROTOCOL_VERSION, type WireEvent } from '@kiturone/kapibala-host/protocol';
import { createStdioTransport } from '@kiturone/kapibala-host/transport';
import { afterEach, describe, expect, it } from 'vitest';
import { CliInputCoordinator } from '../src/input-coordinator.js';
import { describeApproval } from '../src/local-host/approval-description.js';
import { LocalHostServer } from '../src/local-host/server.js';
import type { SessionResources } from '../src/local-host/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(raw);
  return fs.realpathSync.native(raw);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const PROFILE: ModelProfile = {
  id: 'm3-test-profile',
  name: 'M3 Test Model',
  provider: 'anthropic',
  modelName: 'claude-sonnet-4-5',
  baseURL: 'https://api.anthropic.com',
  apiKeyEnv: 'ANTHROPIC_API_KEY',
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
};

async function connectClient(server: LocalHostServer, capabilities: string[]) {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const clientTransport = createStdioTransport(s2c, c2s);
  const serverTransport = createStdioTransport(c2s, s2c);
  const acceptTask = server.accept(serverTransport);
  const client = await LocalClient.connect(clientTransport, {
    protocolVersion: PROTOCOL_VERSION,
    clientName: 'm3-wire-test',
    capabilities,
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

describe('M3 Host Evidence, Approval Descriptions, Wire question Capability & CLI Input', () => {
  it('buildSessionEvidence aggregates multi-file apply_patch and multi_edit file diffs accurately', () => {
    const evidence = buildSessionEvidence({
      conversationId: 'conv-m3',
      history: [
        {
          id: 'u1',
          role: 'user',
          content: [{ type: 'text', text: 'update two files' }],
        },
        {
          id: 'a1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_patch_1',
              name: 'apply_patch',
              input: {
                patch:
                  '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: src/b.ts\n*** End Patch',
              },
            },
            {
              type: 'tool_use',
              id: 'call_multi_1',
              name: 'multi_edit',
              input: { path: 'src/c.ts', edits: [{ old_string: 'a', new_string: 'b' }] },
            },
          ],
        },
        {
          id: 't1',
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolUseId: 'call_patch_1',
              content: 'Applied patch across 2 files',
              execution: {
                version: 1,
                dispatchOutcome: 'succeeded',
                facts: {
                  version: 1,
                  diff: { additions: 5, deletions: 2 },
                  files: [
                    { path: 'src/a.ts', operation: 'update', diff: { additions: 2, deletions: 2 } },
                    { path: 'src/b.ts', operation: 'add', diff: { additions: 3, deletions: 0 } },
                  ],
                },
              },
            },
            {
              type: 'tool_result',
              toolUseId: 'call_multi_1',
              content: 'Edited src/c.ts',
              execution: {
                version: 1,
                dispatchOutcome: 'succeeded',
                facts: {
                  version: 1,
                  diff: { additions: 4, deletions: 1 },
                  files: [
                    { path: 'src/c.ts', operation: 'update', diff: { additions: 4, deletions: 1 } },
                  ],
                },
              },
            },
          ],
        },
      ],
    });

    expect(evidence.summary.additions).toBe(9);
    expect(evidence.summary.deletions).toBe(3);
    expect(evidence.changes.map((c) => c.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('describeApproval formats multi_edit, apply_patch multi-target paths, and sanitized web_fetch URLs', () => {
    expect(
      describeApproval({
        toolName: 'multi_edit',
        capabilities: ['fs:write'],
        input: { path: 'src/index.ts', edits: [] },
        rootDir: '/repo',
        sessionAllowed: true,
      }),
    ).toBe('multi_edit src/index.ts');

    expect(
      describeApproval({
        toolName: 'apply_patch',
        capabilities: ['fs:write'],
        input: { patch: '*** Begin Patch\n*** End Patch' },
        impactedPaths: ['src/one.ts', 'src/two.ts'],
        rootDir: '/repo',
        sessionAllowed: true,
      }),
    ).toBe('apply_patch: src/one.ts, src/two.ts');

    expect(
      describeApproval({
        toolName: 'web_fetch',
        capabilities: ['net:outbound'],
        input: { url: 'https://docs.example.com/guide/intro?secret_query=hidden#frag' },
        rootDir: '/repo',
        sessionAllowed: true,
      }),
    ).toBe('web_fetch https://docs.example.com/guide/intro');
  });

  it('negotiates Wire question capability for run/answerQuestion and falls back cleanly on legacy clients without question capability', async () => {
    const homeDir = makeTempDir('kpbl-m3-wire-home-');
    const workspaceRoot = makeTempDir('kpbl-m3-wire-ws-');

    const createSessionResources = async (
      _root: string,
      _conversationId: string | undefined,
      approval: import('@kiturone/kapibala').ApprovalChannel,
      hooks?: import('../src/local-host/types.js').ResourceFactoryHooks,
    ): Promise<SessionResources> => {
      let step = 0;
      const provider: ModelProvider = {
        name: 'mock-wire-provider',
        async *create(req: ModelRequest): AsyncIterable<ModelEvent> {
          step += 1;
          if (step === 1) {
            yield {
              type: 'tool_call_finish',
              id: 'call_q_wire',
              name: 'ask_question',
              input: {
                questions: [
                  {
                    id: 'runtime',
                    header: '运行时',
                    question: '选择目标运行时？',
                    options: [{ label: 'Node 22' }, { label: 'Bun' }],
                  },
                ],
              },
            };
            yield {
              type: 'message_stop',
              usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            };
            return;
          }
          const last = req.messages.at(-1);
          const block = last?.content.find((b) => b.type === 'tool_result');
          const parsed = block && block.type === 'tool_result' ? JSON.parse(block.content) : {};
          yield {
            type: 'text_delta',
            text: `status=${parsed.status};choice=${parsed.answers?.runtime?.selectedLabels?.[0] ?? 'none'}`,
          };
          yield {
            type: 'message_stop',
            usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
          };
        },
        assembleToolResults(results) {
          return [{ role: 'tool', content: results }];
        },
      };

      const session = new AgentSession({
        workspaceRoot,
        defaultProfile: PROFILE,
        defaultProvider: provider,
        mode: 'Plan',
        approvalChannel: approval,
        questionHandler: hooks?.questionHandler,
      });
      for (const tool of builtinTools) session.tools.register(tool);
      await session.init();

      return {
        conversationId: session.conversationId,
        history: () => [],
        run: (input, signal) => session.run(input, { signal }),
        dispose: () => session.destroy(),
      };
    };

    const server = new LocalHostServer({
      homeDir,
      create: createSessionResources,
    });

    // 1) Client WITH 'question' capability receives question_requested and answers via run/answerQuestion
    const modern = await connectClient(server, ['sessions', 'retry', 'question']);
    try {
      const opened = await modern.client.call('session/create', { workspaceRoot });
      const attached = await modern.client.call('session/attach', {
        sessionId: opened.sessionId,
        mode: 'control',
      });
      const control = {
        sessionId: opened.sessionId,
        streamEpoch: attached.streamEpoch,
        controlEpoch: attached.controlEpoch,
      };

      const observedEvents: WireEvent[] = [];
      let settledResolve!: () => void;
      const settledPromise = new Promise<void>((resolve) => {
        settledResolve = resolve;
      });

      modern.client.subscribe((event) => {
        observedEvents.push(event);
        if (event.type === 'question_requested') {
          void modern.client.answerQuestion({
            ...control,
            requestId: event.payload.requestId,
            resolution: {
              status: 'answered',
              answers: { runtime: { selectedLabels: ['Node 22'] } },
            },
          });
        }
        if (event.type === 'run_settled') {
          settledResolve();
        }
      });

      await modern.client.call('run/start', {
        ...control,
        clientOperationId: 'op-modern-1',
        input: 'ask me',
      });
      await settledPromise;

      expect(observedEvents.some((e) => e.type === 'question_requested')).toBe(true);
      expect(observedEvents.some((e) => e.type === 'question_resolved')).toBe(true);
      const textOut = observedEvents
        .filter((e): e is Extract<WireEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.payload.text)
        .join('');
      expect(textOut).toBe('status=answered;choice=Node 22');
      await modern.client.call('session/close', control);
    } finally {
      await modern.close();
    }

    // 2) Legacy client WITHOUT 'question' capability immediately falls back to status=unavailable with contiguous seq
    const legacy = await connectClient(server, ['sessions', 'retry']);
    try {
      const opened = await legacy.client.call('session/create', { workspaceRoot });
      const attached = await legacy.client.call('session/attach', {
        sessionId: opened.sessionId,
        mode: 'control',
      });
      const control = {
        sessionId: opened.sessionId,
        streamEpoch: attached.streamEpoch,
        controlEpoch: attached.controlEpoch,
      };

      const legacyEvents: WireEvent[] = [];
      let settledResolve!: () => void;
      const settledPromise = new Promise<void>((resolve) => {
        settledResolve = resolve;
      });

      legacy.client.subscribe((event) => {
        legacyEvents.push(event);
        if (event.type === 'run_settled') {
          settledResolve();
        }
      });

      await legacy.client.call('run/start', {
        ...control,
        clientOperationId: 'op-legacy-1',
        input: 'ask legacy',
      });
      await settledPromise;

      expect(legacyEvents.some((e) => e.type === 'question_requested')).toBe(false);
      expect(legacyEvents.some((e) => e.type === 'question_resolved')).toBe(false);
      const legacyText = legacyEvents
        .filter((e): e is Extract<WireEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.payload.text)
        .join('');
      expect(legacyText).toBe('status=unavailable;choice=none');
      await legacy.client.call('session/close', control);
    } finally {
      await legacy.close();
      await server.shutdown();
    }
  });

  it('CliInputCoordinator.askStructuredQuestion returns unavailable in non-TTY and parses multi-select + custom note in interactive mode', async () => {
    const nonTtyIn = new PassThrough();
    const nonTtyOut = new PassThrough();
    const nonTty = new CliInputCoordinator({
      input: nonTtyIn,
      output: nonTtyOut,
      interactive: false,
    });
    const fallback = await nonTty.askStructuredQuestion({
      requestId: 'req-non-tty',
      questions: [
        {
          id: 'q1',
          question: 'Pick one?',
          options: [{ label: 'A' }, { label: 'B' }],
        },
      ],
    });
    expect(fallback).toEqual({ status: 'unavailable', answers: {} });
    nonTty.close();

    const ttyIn = new PassThrough();
    const ttyOut = new PassThrough();
    let rendered = '';
    ttyOut.on('data', (chunk) => {
      rendered += String(chunk);
    });
    const tty = new CliInputCoordinator({
      input: ttyIn,
      output: ttyOut,
      interactive: true,
      terminal: false,
    });

    const pending = tty.askStructuredQuestion({
      requestId: 'req-tty-1',
      questions: [
        {
          id: 'mods',
          header: '模块选择',
          question: '需要包含哪些子模块？',
          multiSelect: true,
          options: [{ label: 'Core' }, { label: 'Host' }, { label: 'Desktop' }],
        },
      ],
    });

    // Choose options 1,3 plus option 4 ("其他（自由输入）"), then type custom note
    await new Promise((r) => setTimeout(r, 10));
    ttyIn.write('1, 3, 4\n');
    await new Promise((r) => setTimeout(r, 10));
    ttyIn.write('同时更新 E2E 用例\n');

    const resolved = await pending;
    expect(rendered).toContain('模块选择');
    expect(resolved).toEqual({
      status: 'answered',
      answers: {
        mods: {
          selectedLabels: ['Core', 'Desktop'],
          customText: '同时更新 E2E 用例',
        },
      },
    });
    tty.close();
  });
});
