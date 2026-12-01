import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentSession,
  type ModelEvent,
  type ModelProfile,
  type ModelProvider,
  type ModelRequest,
  type QuestionRequest,
  type SessionEvent,
  askQuestionTool,
  builtinTools,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-ask-question-'));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const TEST_PROFILE: ModelProfile = {
  id: 'claude-sonnet-test',
  name: 'Claude Sonnet Test',
  provider: 'anthropic',
  modelName: 'claude-sonnet-4-5',
  baseURL: 'https://api.anthropic.com',
  apiKeyEnv: 'ANTHROPIC_API_KEY',
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
};

describe('ask_question built-in tool & session suspension (M3.3)', () => {
  it('validates question count (1..4), unique question IDs, and option bounds (2..5)', () => {
    expect(builtinTools.some((tool) => tool.name === 'ask_question')).toBe(true);

    // Empty questions rejected
    expect(askQuestionTool.validateInput?.({ questions: [] })?.valid).toBe(false);

    // > 4 questions rejected
    const fiveQuestions = Array.from({ length: 5 }, (_, idx) => ({
      id: `q${idx + 1}`,
      question: `Question ${idx + 1}?`,
      options: [{ label: 'Yes' }, { label: 'No' }],
    }));
    expect(askQuestionTool.validateInput?.({ questions: fiveQuestions })?.valid).toBe(false);

    // Duplicate question IDs rejected
    expect(
      askQuestionTool.validateInput?.({
        questions: [
          { id: 'dup', question: 'First?', options: [{ label: 'A' }, { label: 'B' }] },
          { id: 'dup', question: 'Second?', options: [{ label: 'C' }, { label: 'D' }] },
        ],
      })?.valid,
    ).toBe(false);

    // < 2 options rejected
    expect(
      askQuestionTool.validateInput?.({
        questions: [{ id: 'q1', question: 'Only one?', options: [{ label: 'Only' }] }],
      })?.valid,
    ).toBe(false);

    // > 5 options rejected
    expect(
      askQuestionTool.validateInput?.({
        questions: [
          {
            id: 'q1',
            question: 'Too many?',
            options: Array.from({ length: 6 }, (_, i) => ({ label: `Opt ${i + 1}` })),
          },
        ],
      })?.valid,
    ).toBe(false);

    // Valid single & multi-select schema accepted
    expect(
      askQuestionTool.validateInput?.({
        questions: [
          {
            id: 'auth',
            header: '鉴权方案',
            question: '希望使用哪种登录鉴权方式？',
            options: [
              { label: 'JWT 无状态会话', description: '适合前后端分离' },
              { label: 'Cookie Session', description: '服务端可控吊销' },
            ],
          },
          {
            id: 'targets',
            question: '需要支持哪些端？',
            multiSelect: true,
            options: [{ label: 'CLI' }, { label: 'Desktop' }, { label: 'Web' }],
          },
        ],
      })?.valid,
    ).toBe(true);
  });

  it('returns structured unavailable fallback immediately without hanging when no QuestionHandler is bound', async () => {
    const rootDir = makeWorkspace();
    const raw = await askQuestionTool.execute(
      {
        questions: [
          {
            id: 'db',
            question: 'Which database should we target?',
            options: [{ label: 'SQLite' }, { label: 'PostgreSQL' }],
          },
        ],
      },
      { rootDir, workspaceRoot: rootDir },
    );

    expect(raw).toMatchObject({
      status: 'unavailable',
      answers: {},
    });
    expect(String((raw as { message?: string }).message)).toContain(
      'state your reasonable default assumptions',
    );
  });

  it('runs end-to-end in Plan mode, emits live question_requested / question_resolved events, and delivers multi-select + custom answers', async () => {
    const workspaceRoot = makeWorkspace();
    const capturedRequests: QuestionRequest[] = [];
    const observedToolSchemas: string[][] = [];
    let callStep = 0;

    const provider: ModelProvider = {
      name: 'mock-anthropic',
      async *create(req: ModelRequest): AsyncIterable<ModelEvent> {
        callStep += 1;
        observedToolSchemas.push((req.tools ?? []).map((t) => t.name));
        if (callStep === 1) {
          yield {
            type: 'tool_call_finish',
            id: 'call_ask_1',
            name: 'ask_question',
            input: {
              questions: [
                {
                  id: 'storage',
                  header: '存储选型',
                  question: '请选择持久化方案',
                  options: [{ label: 'SQLite' }, { label: 'JSONL' }],
                },
                {
                  id: 'features',
                  header: '特性开关',
                  question: '需要启用哪些特性？',
                  multiSelect: true,
                  options: [{ label: 'Audit' }, { label: 'Cache' }, { label: 'Metrics' }],
                },
              ],
            },
          };
          yield {
            type: 'message_stop',
            usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
          };
          return;
        }

        const lastMsg = req.messages.at(-1);
        const toolResultBlock = lastMsg?.content.find((b) => b.type === 'tool_result');
        const resultPayload =
          toolResultBlock && toolResultBlock.type === 'tool_result'
            ? JSON.parse(toolResultBlock.content)
            : null;

        yield {
          type: 'text_delta',
          text: `Confirmed: ${resultPayload?.answers?.storage?.selectedLabels?.join(',')} | ${resultPayload?.answers?.features?.customText}`,
        };
        yield {
          type: 'message_stop',
          usage: { promptTokens: 60, completionTokens: 15, totalTokens: 75 },
        };
      },
      assembleToolResults(results) {
        return [{ role: 'tool', content: results }];
      },
    };

    const session = new AgentSession({
      workspaceRoot,
      defaultProfile: TEST_PROFILE,
      defaultProvider: provider,
      mode: 'Plan',
      questionHandler: async (request) => {
        capturedRequests.push(request);
        return {
          status: 'answered',
          answers: {
            storage: { selectedLabels: ['JSONL'] },
            features: { selectedLabels: ['Audit', 'Metrics'], customText: '需开启 fsync' },
          },
        };
      },
    });
    for (const tool of builtinTools) {
      session.tools.register(tool);
    }

    const events: SessionEvent[] = [];
    for await (const event of session.run('帮我规划存储方案')) {
      events.push(event);
    }

    // Plan mode exposes ask_question while still hiding write_file / edit_file
    expect(observedToolSchemas[0]).toContain('ask_question');
    expect(observedToolSchemas[0]).not.toContain('write_file');

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.toolCallId).toBe('call_ask_1');
    expect(capturedRequests[0]?.questions).toHaveLength(2);

    const requestedIdx = events.findIndex((event) => event.type === 'question_requested');
    const resolvedIdx = events.findIndex((event) => event.type === 'question_resolved');
    const toolFinishIdx = events.findIndex((event) => event.type === 'tool_finish');
    expect(requestedIdx).toBeGreaterThan(-1);
    expect(resolvedIdx).toBeGreaterThan(requestedIdx);
    expect(toolFinishIdx).toBeGreaterThan(resolvedIdx);

    const textDeltas = events
      .filter((e): e is Extract<SessionEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(textDeltas).toContain('Confirmed: JSONL | 需开启 fsync');
  });

  it('supports user skip and aborts cleanly via AbortSignal when cancelled mid-question', async () => {
    const workspaceRoot = makeWorkspace();
    const skippedResult = await askQuestionTool.execute(
      {
        questions: [
          {
            id: 'style',
            question: 'Preferred CSS approach?',
            options: [{ label: 'CSS Variables' }, { label: 'Modules' }],
          },
        ],
      },
      {
        rootDir: workspaceRoot,
        workspaceRoot,
        askQuestion: async () => ({ status: 'skipped', answers: {} }),
      },
    );
    expect(skippedResult).toMatchObject({ status: 'skipped', answers: {} });

    const abortController = new AbortController();
    const pendingPromise = askQuestionTool.execute(
      {
        questions: [
          {
            id: 'hang',
            question: 'Wait forever?',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      },
      {
        rootDir: workspaceRoot,
        workspaceRoot,
        signal: abortController.signal,
        askQuestion: () => new Promise(() => {}),
      },
    );

    abortController.abort();
    await expect(pendingPromise).rejects.toThrow(/abort|cancel/i);
  });

  it('LOW: does not leak unhandledRejection when askQuestion rejects after AbortSignal already aborted', async () => {
    const workspaceRoot = makeWorkspace();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const ac = new AbortController();
      let rejectLater!: (err: Error) => void;
      const execPromise = askQuestionTool.execute(
        {
          questions: [
            {
              id: 'q-late',
              question: 'Pick one?',
              options: [{ label: 'A' }, { label: 'B' }],
            },
          ],
        },
        {
          rootDir: workspaceRoot,
          workspaceRoot,
          signal: ac.signal,
          askQuestion: () =>
            new Promise((_resolve, reject) => {
              rejectLater = reject;
            }),
        },
      );
      ac.abort();
      await expect(execPromise).rejects.toThrow(/abort|cancel/i);
      rejectLater(new Error('late transport close'));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
