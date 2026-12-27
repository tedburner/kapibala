import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileTool } from '../src/capabilities/tools/builtin/fs.js';
import { defineTool } from '../src/capabilities/tools/index.js';
import { SessionManager } from '../src/context/session-manager.js';
import { AgentSession } from '../src/context/session/index.js';
import { type LogEvent, StructuredLogger } from '../src/extensibility/logging/index.js';
import type { ModelProfile } from '../src/models/index.js';
import { ScriptedProvider } from './helpers/mock.js';

const profile: ModelProfile = {
  id: 'p',
  name: 'P',
  provider: 'openai-compatible',
  baseURL: 'http://127.0.0.1:9/v1',
  apiKeyEnv: 'NONE',
  modelName: 'm',
};

describe('session instruction and mode snapshots', () => {
  const dirs: string[] = [];
  const temp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-session-instructions-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refreshes instructions between runs while Plan filters model tools', async () => {
    const root = temp();
    const instruction = path.join(root, 'AGENTS.md');
    fs.writeFileSync(instruction, 'first instruction: approve write');
    const provider = new ScriptedProvider([
      [{ type: 'text_delta', text: 'one' }, { type: 'message_stop' }],
      [{ type: 'text_delta', text: 'two' }, { type: 'message_stop' }],
    ]);
    const session = new AgentSession({
      defaultProfile: profile,
      defaultProvider: provider,
      rootDir: root,
      mode: 'Plan',
      userInstructionsPath: path.join(root, 'missing-user-agents.md'),
      loggingDirectory: path.join(root, 'logging'),
    });
    session.tools.register(
      defineTool({
        name: 'read_file',
        description: 'Read',
        parameters: {},
        metadata: { permissions: ['fs:read'] },
        async execute() {
          return 'read';
        },
      }),
    );
    session.tools.register(
      defineTool({
        name: 'write',
        description: 'Write',
        parameters: {},
        metadata: { permissions: ['fs:write'] },
        async execute() {
          return 'write';
        },
      }),
    );
    const prompts: string[] = [];
    const lists: string[][] = [];
    session.hooks.on('model:before', async (_ctx, request) => {
      prompts.push(request.systemPrompt ?? '');
      lists.push((request.tools ?? []).map((tool) => tool.name));
      return request;
    });
    for await (const _event of session.run('first')) {
      /* consume */
    }
    expect(lists[0]).toEqual(['read_file']);
    expect(prompts[0]).toContain('first instruction: approve write');
    expect(prompts[0]).not.toContain('**write**');
    fs.writeFileSync(instruction, 'second instruction');
    session.switchMode('Auto');
    for await (const _event of session.run('second')) {
      /* consume */
    }
    expect(lists[1]).toEqual(['read_file', 'write']);
    expect(prompts[1]).toContain('second instruction');
    expect(session.getInstructionSources()).toEqual([fs.realpathSync.native(instruction)]);
  });

  it('fails first instruction load but retains a previous snapshot on later failure', async () => {
    const root = temp();
    const instruction = path.join(root, 'AGENTS.md');
    fs.writeFileSync(instruction, 'good');
    const session = new AgentSession({
      defaultProfile: profile,
      defaultProvider: new ScriptedProvider([]),
      rootDir: root,
      userInstructionsPath: path.join(root, 'missing'),
      loggingDirectory: path.join(root, 'logging'),
    });
    for await (const _event of session.run('first')) {
      /* consume */
    }
    fs.writeFileSync(instruction, 'x'.repeat(32 * 1024 + 1));
    for await (const _event of session.run('second')) {
      /* consume */
    }
    expect(session.getInstructionSources()).toEqual([fs.realpathSync.native(instruction)]);
    const fresh = new AgentSession({
      defaultProfile: profile,
      defaultProvider: new ScriptedProvider([]),
      rootDir: root,
      userInstructionsPath: path.join(root, 'missing'),
      loggingDirectory: path.join(root, 'logging'),
    });
    await expect(async () => {
      for await (const _event of fresh.run('new')) {
        /* consume */
      }
    }).rejects.toThrow(/32 KiB/);
  });

  it('injects nested subdirectory AGENTS.md once via tool_result without invalidating systemPrompt prefix or repeating across resume', async () => {
    const root = temp();
    const home = temp();
    const desktopSrc = path.join(root, 'packages', 'desktop', 'src');
    fs.mkdirSync(desktopSrc, { recursive: true });
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'ROOT_RULE');
    fs.writeFileSync(path.join(root, 'packages', 'desktop', 'AGENTS.md'), 'DESKTOP_NESTED_RULE');
    fs.writeFileSync(path.join(desktopSrc, 'App.tsx'), 'export const App = 1;');
    fs.writeFileSync(path.join(desktopSrc, 'Other.tsx'), 'export const Other = 2;');

    const logs: LogEvent[] = [];
    const logger = new StructuredLogger({
      operationSink: {
        async write(e) {
          logs.push(e);
        },
      },
      auditSink: {
        async write(e) {
          logs.push(e);
        },
      },
    });

    const manager = new SessionManager({
      workspaceRoot: root,
      homeDirectory: home,
      projectRootMode: 'exact',
    });
    const handle = await manager.create();
    try {
      const provider = new ScriptedProvider([
        [
          {
            type: 'tool_call_finish',
            id: 'call_read_1',
            name: 'read_file',
            input: { path: 'packages/desktop/src/App.tsx' },
          },
          { type: 'message_stop' },
        ],
        [
          {
            type: 'tool_call_finish',
            id: 'call_read_2',
            name: 'read_file',
            input: { path: 'packages/desktop/src/Other.tsx' },
          },
          { type: 'message_stop' },
        ],
        [{ type: 'text_delta', text: 'done' }, { type: 'message_stop' }],
      ]);

      const session = new AgentSession({
        defaultProfile: profile,
        defaultProvider: provider,
        workspaceRoot: root,
        executionCwd: root,
        projectRoot: root,
        store: handle.store,
        conversationId: handle.conversationId,
        mode: 'Auto',
        userInstructionsPath: path.join(home, 'missing-user.md'),
        eventLogger: logger,
      });
      session.tools.register(readFileTool);

      const seenRequests: Array<{ systemPrompt: string; toolContents: string[] }> = [];
      session.hooks.on('model:before', async (_ctx, req) => {
        const toolContents = req.messages
          .filter((m) => m.role === 'tool')
          .flatMap((m) =>
            m.content
              .filter(
                (b): b is Extract<typeof b, { type: 'tool_result' }> => b.type === 'tool_result',
              )
              .map((b) => b.content),
          );
        seenRequests.push({ systemPrompt: req.systemPrompt ?? '', toolContents });
        return req;
      });

      for await (const _event of session.run('inspect desktop files')) {
        /* consume */
      }

      expect(seenRequests).toHaveLength(3);
      // Step 1, 2, 3 systemPrompt must stay byte-identical (Prompt Cache preserved!)
      expect(seenRequests[0]!.systemPrompt).toContain('ROOT_RULE');
      expect(seenRequests[0]!.systemPrompt).not.toContain('DESKTOP_NESTED_RULE');
      expect(seenRequests[1]!.systemPrompt).toBe(seenRequests[0]!.systemPrompt);
      expect(seenRequests[2]!.systemPrompt).toBe(seenRequests[0]!.systemPrompt);

      // Step 1 tool_result injected DESKTOP_NESTED_RULE once; Step 2 tool_result did NOT repeat it
      expect(seenRequests[1]!.toolContents[0]).toContain(
        '<nested-instructions path="packages/desktop/AGENTS.md">',
      );
      expect(seenRequests[1]!.toolContents[0]).toContain('DESKTOP_NESTED_RULE');
      expect(seenRequests[2]!.toolContents[1]).not.toContain('<nested-instructions');

      expect(session.getInstructionSources()).toEqual([
        fs.realpathSync.native(path.join(root, 'AGENTS.md')),
        fs.realpathSync.native(path.join(root, 'packages', 'desktop', 'AGENTS.md')),
      ]);
      expect(
        logs.some((e) => e.domain === 'core.context' && e.event === 'instructions.nested_loaded'),
      ).toBe(true);
      await session.destroy();
    } finally {
      await handle.release();
    }

    // Reopen persisted session and verify reading another file in packages/desktop does NOT re-inject
    const reopened = await manager.open(handle.conversationId);
    try {
      const resumedProvider = new ScriptedProvider([
        [
          {
            type: 'tool_call_finish',
            id: 'call_read_3',
            name: 'read_file',
            input: { path: 'packages/desktop/src/Other.tsx' },
          },
          { type: 'message_stop' },
        ],
        [{ type: 'text_delta', text: 'resumed done' }, { type: 'message_stop' }],
      ]);
      const resumed = new AgentSession({
        defaultProfile: profile,
        defaultProvider: resumedProvider,
        workspaceRoot: root,
        executionCwd: root,
        projectRoot: root,
        store: reopened.store,
        conversationId: reopened.conversationId,
        mode: 'Auto',
        userInstructionsPath: path.join(home, 'missing-user.md'),
      });
      resumed.tools.register(readFileTool);

      let latestToolResult = '';
      resumed.hooks.on('model:before', async (_ctx, req) => {
        const allTools = req.messages
          .filter((m) => m.role === 'tool')
          .flatMap((m) =>
            m.content
              .filter(
                (b): b is Extract<typeof b, { type: 'tool_result' }> => b.type === 'tool_result',
              )
              .map((b) => b.content),
          );
        latestToolResult = allTools[allTools.length - 1] ?? '';
        return req;
      });

      for await (const _event of resumed.run('check again')) {
        /* consume */
      }
      expect(latestToolResult).toContain('export const Other = 2;');
      expect(latestToolResult).not.toContain('<nested-instructions');
      await resumed.destroy();
    } finally {
      await reopened.release();
    }
  });
});
