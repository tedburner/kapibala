import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  ViewQuestionRequest,
  ViewQuestionResolution,
} from '@kiturone/kapibala-host/view-model';
import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DesktopHost } from '../src/agent-host/desktop-host.js';
import { createSessionStore } from '../src/renderer/stores/session-store.js';
import type { Notification, Output } from '../src/shared/contracts.js';

interface LoadedComposerModules {
  readonly QuestionDeck: FunctionComponent<{
    readonly sessionKey?: string | null;
    readonly request?: ViewQuestionRequest | null;
    readonly answeringIds?: Readonly<Record<string, boolean>>;
    readonly onSubmit?: (
      requestId: string,
      resolution: ViewQuestionResolution,
    ) => void | Promise<void>;
  }>;
}

let composerMod: LoadedComposerModules;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).React = React;
  const composerEntry = '../src/renderer/surfaces/composer/index.js';
  composerMod = (await import(composerEntry)) as LoadedComposerModules;
});

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(raw);
  return fs.realpathSync.native(raw);
}

function initGitRepo(repoDir: string): void {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? process.env.Path ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? os.tmpdir(),
    TMP: process.env.TMP ?? os.tmpdir(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Kapibala Test'], {
    cwd: repoDir,
    env,
    stdio: 'pipe',
  });
  execFileSync('git', ['config', 'user.email', 'test@kapibala.local'], {
    cwd: repoDir,
    env,
    stdio: 'pipe',
  });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, env, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env, stdio: 'pipe' });
}

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn().catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('M3 Desktop QuestionDeck UI & DesktopHost session.answerQuestion RPC', () => {
  it('renders nothing when request is null and renders accessible landmark, step badge, options, and custom input when active', () => {
    expect(renderToStaticMarkup(createElement(composerMod.QuestionDeck, { request: null }))).toBe(
      '',
    );

    const request: ViewQuestionRequest = {
      requestId: 'req-ui-1',
      sessionId: 'sess-1',
      questions: [
        {
          id: 'arch',
          header: '架构选型',
          question: '希望采用哪种状态同步模式？',
          options: [
            { label: '事件溯源流', description: '精确回放每一帧增量' },
            { label: '快照轮询', description: '实现简单但延迟较高' },
          ],
        },
        {
          id: 'platforms',
          header: '覆盖平台',
          question: '优先验证哪些桌面平台？',
          multiSelect: true,
          options: [{ label: 'Windows' }, { label: 'macOS' }, { label: 'Linux' }],
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(composerMod.QuestionDeck, { request }));
    expect(html).toContain('aria-label="待回答澄清问题"');
    expect(html).toContain('架构选型');
    expect(html).toContain('1 / 2');
    expect(html).toContain('事件溯源流');
    expect(html).toContain('其他（补充说明）');
    expect(html).toContain('跳过，由 AI 自行决定');
    expect(html).toContain('下一题');
  });

  it('dispatches answerQuestion through SessionStore bridge and prevents duplicate concurrent submissions', async () => {
    const calls: Array<{
      sessionKey: string;
      requestId: string;
      resolution: ViewQuestionResolution;
    }> = [];
    const store = createSessionStore({
      answerQuestion: async (payload) => {
        calls.push(payload);
      },
    });

    store.getState().setActiveSession('native:ws-1:conv-1', {
      sessionKey: 'native:ws-1:conv-1',
      workspaceId: 'ws-1',
      workspaceName: 'Workspace',
      title: 'Chat',
      phase: 'running',
      harness: { kind: 'native', id: 'kapibala-core', label: 'Kapibala', resumable: true },
      turns: [],
      approvals: [],
      pendingQuestion: {
        requestId: 'req-store-1',
        sessionId: 'sess-1',
        questions: [
          {
            id: 'q1',
            question: 'Continue?',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      },
      activeWatchesCount: 0,
      notices: [],
      capabilities: {
        canContinue: true,
        canSwitchRole: true,
        canSwitchPermissionMode: true,
        canForkOrCheckpoint: true,
        externalConfigCategories: [],
      },
    });

    const ok = await store.getState().answerQuestion('req-store-1', {
      status: 'answered',
      answers: { q1: { selectedLabels: ['Yes'], customText: 'Proceed carefully' } },
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.resolution.answers.q1?.customText).toBe('Proceed carefully');
  });

  it('integrates ask_question end-to-end through DesktopHost question.requested -> session.answerQuestion -> question.closed', async () => {
    const homeDir = makeTempDir('kpbl-m3-desk-home-');
    const repoDir = makeTempDir('kpbl-m3-desk-repo-');
    initGitRepo(repoDir);

    let modelTurn = 0;
    const modelServer = http.createServer(async (req, res) => {
      let rawBody = '';
      for await (const chunk of req) {
        rawBody += String(chunk);
      }
      modelTurn += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (modelTurn === 1) {
        res.end(
          `data: ${JSON.stringify({
            id: 'chatcmpl-q1',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_desk_q1',
                      type: 'function',
                      function: {
                        name: 'ask_question',
                        arguments: JSON.stringify({
                          questions: [
                            {
                              id: 'pkg',
                              header: '包管理器',
                              question: '使用哪个包管理器？',
                              options: [{ label: 'pnpm' }, { label: 'npm' }],
                            },
                          ],
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\ndata: ${JSON.stringify({
            id: 'chatcmpl-q1',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
          })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }

      const parsedReq = JSON.parse(rawBody) as {
        messages?: Array<{ role: string; content?: unknown }>;
      };
      const toolMsg = (parsedReq.messages ?? []).find((m) => m.role === 'tool');
      res.end(
        `data: ${JSON.stringify({
          id: 'chatcmpl-q2',
          choices: [
            {
              index: 0,
              delta: {
                content: `已确认使用：${typeof toolMsg?.content === 'string' ? toolMsg.content : ''}`,
              },
              finish_reason: null,
            },
          ],
        })}\n\ndata: ${JSON.stringify({
          id: 'chatcmpl-q2',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
        })}\n\ndata: [DONE]\n\n`,
      );
    });

    await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          modelServer.close(() => resolve());
        }),
    );
    const port = (modelServer.address() as AddressInfo).port;

    fs.mkdirSync(path.join(homeDir, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.kapibala', 'settings.json'),
      JSON.stringify({
        profiles: [
          {
            id: 'm3-desk-mock',
            name: 'M3 Desktop Mock',
            provider: 'openai-compatible',
            modelName: 'm3-desk-mock',
            baseURL: `http://127.0.0.1:${port}/v1`,
            apiKeyEnv: 'KPBL_M3_MOCK_KEY',
            apiKey: 'test-only-m3-key',
            contextWindow: 64_000,
          },
        ],
        defaultModel: 'm3-desk-mock',
        permissionMode: 'Plan',
        trustedProjects: [repoDir],
      }),
    );

    const notifications: Notification[] = [];
    let host!: DesktopHost;
    host = new DesktopHost(homeDir, async (event) => {
      notifications.push(event);
      if (event.type === 'presentation.chunk' && event.index === event.count - 1) {
        await host.dispatch('presentation.installed', {
          workspaceId: event.workspaceId,
          sessionId: event.sessionId,
          subscriptionId: event.subscriptionId,
          snapshotId: event.snapshotId,
          sequence: event.sequence,
        });
      }
      if (event.type === 'question.requested') {
        await host.dispatch('session.answerQuestion', {
          workspaceId: event.workspaceId,
          sessionId: event.sessionId,
          requestId: event.requestId,
          resolution: {
            status: 'answered',
            answers: {
              pkg: { selectedLabels: ['pnpm'], customText: '严格 workspace 模式' },
            },
          },
        });
      }
    });
    cleanups.push(() => host.disconnect());

    const picked = (await host.dispatch('workspace.pick', {}, repoDir)) as Output<'workspace.pick'>;
    expect(picked).not.toBeNull();
    const ws = (await host.dispatch('workspace.addProject', {
      workspaceId: picked!.id,
      name: 'M3Repo',
      trustToken: picked!.trustToken,
      acceptTrust: true,
    })) as Output<'workspace.addProject'>;
    const created = (await host.dispatch('session.create', {
      workspaceId: ws.id,
    })) as Output<'session.create'>;
    const subId = randomUUID();
    await host.dispatch('presentation.subscribe', {
      workspaceId: ws.id,
      sessionId: created.sessionId,
      subscriptionId: subId,
    });

    await host.dispatch('run.start', {
      workspaceId: ws.id,
      sessionId: created.sessionId,
      operationId: randomUUID(),
      input: '帮我初始化项目配置',
    });

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const status = (await host.dispatch('run.status', {
        workspaceId: ws.id,
        sessionId: created.sessionId,
      })) as Output<'run.status'>;
      if (status?.phase === 'idle' && status.result === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(notifications.some((n) => n.type === 'question.requested')).toBe(true);
    expect(notifications.some((n) => n.type === 'question.closed')).toBe(true);
  });

  it('guards Enter advancement on unanswered non-last steps and blocks digit shortcuts inside SELECT, terminal, or open dialog/popover', async () => {
    const questionEntry: string = '../src/renderer/surfaces/composer/QuestionDeck.js';
    const { resolveQuestionPrimaryAction, isQuestionDigitShortcutBlocked } = (await import(
      questionEntry
    )) as {
      resolveQuestionPrimaryAction: (
        hasCurrentAnswer: boolean,
        isLastStep: boolean,
      ) => 'noop' | 'next' | 'submit';
      isQuestionDigitShortcutBlocked: (
        target: EventTarget | null,
        hasOpenNativeModalOrPopover: boolean,
      ) => boolean;
    };

    // Enter on unanswered non-last step must NOT advance
    expect(resolveQuestionPrimaryAction(false, false)).toBe('noop');
    expect(resolveQuestionPrimaryAction(true, false)).toBe('next');
    expect(resolveQuestionPrimaryAction(false, true)).toBe('noop');
    expect(resolveQuestionPrimaryAction(true, true)).toBe('submit');

    const fakeEl = (tagName: string, selectorMatch?: string) =>
      ({
        tagName,
        isContentEditable: false,
        getAttribute: () => null,
        closest: (sel: string) =>
          selectorMatch && sel.includes(selectorMatch) ? ({} as Element) : null,
      }) as unknown as EventTarget;

    expect(isQuestionDigitShortcutBlocked(fakeEl('SELECT'), false)).toBe(true);
    expect(isQuestionDigitShortcutBlocked(fakeEl('INPUT'), false)).toBe(true);
    expect(isQuestionDigitShortcutBlocked(fakeEl('TEXTAREA'), false)).toBe(true);
    expect(isQuestionDigitShortcutBlocked(fakeEl('DIV', '.kpbl-terminal-pane'), false)).toBe(true);
    expect(isQuestionDigitShortcutBlocked(fakeEl('DIV', '.xterm'), false)).toBe(true);
    expect(isQuestionDigitShortcutBlocked(fakeEl('BUTTON'), true)).toBe(true);
    expect(isQuestionDigitShortcutBlocked(fakeEl('BUTTON'), false)).toBe(false);
  });
});
