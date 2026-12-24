import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type CanonicalMessage,
  type ModelEvent,
  type ModelProfile,
  type ModelProvider,
  SessionManager,
  assembleCanonicalToolResults,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ADVISOR_NO_EDITS_SUFFIX,
  HANDOFF_SECTION_TITLES,
  generateHandoffBriefing,
  parseAdvisorInput,
  parseHandoffInput,
  pickAdvisorProfile,
  runAdvisor,
  runSideAsk,
} from '../src/host/collaboration/index.js';
import {
  importExternalCliHistory,
  scanExternalCliHistories,
} from '../src/host/external/history-import.js';
import { BUILTIN_PROFILES, createUserSettingsSkeleton } from '../src/host/settings.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createStubProvider(events: ModelEvent[]): ModelProvider {
  return {
    name: 'stub',
    credentialsReady: true,
    async *create() {
      for (const event of events) {
        yield event;
      }
    },
    assembleToolResults: assembleCanonicalToolResults,
  };
}

describe('v0.1.15 M0 collaboration & external CLI history import', () => {
  it('runSideAsk executes single-turn toolless query and flattens finalContent text blocks', async () => {
    let receivedToolsLen = -1;
    const provider: ModelProvider = {
      name: 'stub',
      credentialsReady: true,
      async *create(req) {
        receivedToolsLen = req.tools?.length ?? 0;
        yield { type: 'thinking_delta', thinking: 'internal thought' };
        yield {
          type: 'message_stop',
          finalContent: [
            { type: 'thinking', thinking: 'internal thought' },
            { type: 'text', text: '这是旁路直接回答。' },
          ],
          usage: { promptTokens: 100, completionTokens: 12, totalTokens: 112 },
        };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };
    const profile: ModelProfile = {
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      provider: 'openai-compatible',
      baseURL: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      modelName: 'deepseek-flash',
    };
    const history: CanonicalMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '正在重构模块 A' }], timestamp: 1 },
    ];

    const result = await runSideAsk({
      provider,
      profile,
      messages: history,
      question: '模块 A 的入口文件是什么？',
    });

    expect(receivedToolsLen).toBe(0);
    expect(result.answer).toBe('这是旁路直接回答。');
    expect(result.usage?.totalTokens).toBe(112);
  });

  it('pickAdvisorProfile prefers cross-vendor profile with available credentials', () => {
    const settings = {
      ...createUserSettingsSkeleton(),
      profiles: structuredClone(BUILTIN_PROFILES),
    };
    const deepseek = settings.profiles.find((p) => p.id === 'deepseek-flash')!;
    const anthropic = settings.profiles.find((p) => p.provider === 'anthropic')!;
    anthropic.apiKey = 'sk-ant-test-key';

    const picked = pickAdvisorProfile(settings, deepseek);
    expect(picked.crossVendor).toBe(true);
    expect(picked.profile.id).toBe(anthropic.id);
  });

  it('runAdvisor injects no-edits suffix and returns structured advice', async () => {
    const settings = {
      ...createUserSettingsSkeleton(),
      profiles: structuredClone(BUILTIN_PROFILES),
    };
    const current = settings.profiles[0]!;
    let seenPrompt = '';
    const result = await runAdvisor({
      settings,
      currentProfile: current,
      messages: [{ role: 'user', content: [{ type: 'text', text: '讨论缓存策略' }], timestamp: 1 }],
      question: '应该用 LRU 还是 TTL？',
      createProvider: () => ({
        name: 'stub',
        credentialsReady: true,
        async *create(req) {
          seenPrompt = req.messages
            .map((m) => (m.content[0]?.type === 'text' ? m.content[0].text : ''))
            .join('\n');
          yield { type: 'text_delta', text: '建议 LRU + 上限保护。' };
          yield { type: 'message_stop' };
        },
        assembleToolResults: assembleCanonicalToolResults,
      }),
    });

    expect(seenPrompt).toContain(ADVISOR_NO_EDITS_SUFFIX);
    expect(result.advice).toBe('建议 LRU + 上限保护。');
    expect(parseAdvisorInput('--model gpt-5 --keep 帮我审一下架构')).toEqual({
      question: '帮我审一下架构',
      modelId: 'gpt-5',
      keep: true,
      flagError: undefined,
    });
  });

  it('generateHandoffBriefing produces 8-section fallback when no provider credentials exist', async () => {
    const result = await generateHandoffBriefing({
      messages: [
        { role: 'user', content: [{ type: 'text', text: '实现隐私脱敏' }], timestamp: 1 },
        { role: 'assistant', content: [{ type: 'text', text: '已完成规则设计' }], timestamp: 2 },
      ],
      note: '接手继续实现流式回填',
    });

    expect(result.usedFallback).toBe(true);
    for (const section of HANDOFF_SECTION_TITLES) {
      expect(result.briefing).toContain(`## ${section}`);
    }
    expect(parseHandoffInput('--worktree=feat/handoff --model claude 接力收口')).toEqual({
      note: '接力收口',
      modelId: 'claude',
      worktree: true,
      branch: 'feat/handoff',
      flagError: undefined,
    });
  });

  it('scans and imports Claude Code and Codex JSONL histories without modifying source files', async () => {
    const homeDir = makeTempDir('kpbl-ext-history-');
    const claudeDir = path.join(homeDir, '.claude', 'projects', 'demo-proj');
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '12');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const claudeFile = path.join(claudeDir, 'sess-claude-1.jsonl');
    const claudeRaw = [
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-001',
        cwd: '/repo/demo',
        timestamp: '2026-12-20T10:00:00Z',
        message: { content: '帮我分析性能瓶颈' },
      }),
      '{corrupted-line',
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-001',
        timestamp: '2026-12-20T10:01:00Z',
        message: { content: [{ type: 'text', text: '主要瓶颈在磁盘同步。' }] },
      }),
    ].join('\n');
    fs.writeFileSync(claudeFile, claudeRaw, 'utf8');

    const codexFile = path.join(codexDir, 'sess-codex-1.jsonl');
    const codexRaw = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-001', cwd: '/repo/demo' } }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: '检查测试覆盖率' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'assistant', content: [{ type: 'output_text', text: '覆盖率 92%。' }] },
      }),
    ].join('\n');
    fs.writeFileSync(codexFile, codexRaw, 'utf8');

    const scan = scanExternalCliHistories({ homeDir });
    expect(scan.candidates).toHaveLength(2);
    expect(scan.candidates.map((c) => c.source).sort()).toEqual(['claude-code', 'codex']);

    const projectDir = makeTempDir('kpbl-proj-');
    const manager = new SessionManager({ cwd: projectDir, homeDirectory: homeDir });
    const claudeCandidate = scan.candidates.find((c) => c.source === 'claude-code')!;
    const imported = await importExternalCliHistory({
      candidate: claudeCandidate,
      manager,
      homeDir,
    });

    expect(imported.importedMessages).toBe(2);
    expect(imported.skippedLines).toBe(1);
    // 源文件未被修改
    expect(fs.readFileSync(claudeFile, 'utf8')).toBe(claudeRaw);
    const opened = await manager.open(imported.conversationId);
    try {
      const loaded = await opened.store.load();
      expect(loaded).toHaveLength(3); // 1 溯源块 + 2 原始消息
    } finally {
      await opened.release();
    }

    // 越出允许目录的外部路径必须被安全门禁拒绝
    const outsideFile = path.join(projectDir, 'outside.jsonl');
    fs.writeFileSync(outsideFile, codexRaw, 'utf8');
    await expect(
      importExternalCliHistory({
        candidate: { ...claudeCandidate, filePath: outsideFile },
        manager,
        homeDir,
      }),
    ).rejects.toThrow(/越出允许目录范围/);
  });

  it('runSideAsk strips dangling trailing tool_use blocks and generateHandoffBriefing propagates AbortError', async () => {
    const history: CanonicalMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'run check' }], timestamp: 1 },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking...' },
          { type: 'tool_use', id: 'tu-1', name: 'bash', input: { command: 'ls' } },
        ],
        timestamp: 2,
      },
    ];
    let seenMessages: CanonicalMessage[] = [];
    const provider: ModelProvider = {
      name: 'stub',
      async *create(req) {
        seenMessages = [...req.messages];
        yield { type: 'text_delta', text: 'ok' };
        yield { type: 'message_stop' };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };
    await runSideAsk({
      provider,
      profile: {
        id: 'p1',
        name: 'P1',
        provider: 'openai-compatible',
        baseURL: 'https://api.example.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        modelName: 'm1',
      },
      messages: history,
      question: 'what now?',
    });
    // 克隆历史末尾的悬空 tool_use 已被剥离，且原数组未受污染
    const assistantMsg = seenMessages.find((m) => m.role === 'assistant')!;
    expect(assistantMsg.content.some((b) => b.type === 'tool_use')).toBe(false);
    expect(history[1]!.content.some((b) => b.type === 'tool_use')).toBe(true);

    // generateHandoffBriefing 在 AbortSignal 取消时必须抛错，不得静默降级为模板继续建分支/会话
    const ac = new AbortController();
    ac.abort();
    const abortingProvider: ModelProvider = {
      name: 'abort-stub',
      async *create(req) {
        if (req.signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        yield { type: 'message_stop' };
      },
      assembleToolResults: assembleCanonicalToolResults,
    };
    await expect(
      generateHandoffBriefing({
        provider: abortingProvider,
        messages: history,
        sourceSessionId: 's-1',
        signal: ac.signal,
      }),
    ).rejects.toThrow(/aborted/);
  });

  it('deduplicates mirrored Codex response_item and event_msg records without dropping repeated turns', () => {
    const homeDir = makeTempDir('kpbl-codex-dedup-');
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '04', '20');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexJsonl = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-dedup-1', cwd: '/repo' } }),
      // 第 1 轮：event_msg 与 response_item 镜像同一条 user 消息
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续执行' },
        timestamp: 1000,
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: '继续执行' }] },
        timestamp: 1001,
      }),
      // 第 1 轮：response_item 与 event_msg 镜像同一条 assistant 消息
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'assistant', content: [{ type: 'output_text', text: '好的，已完成' }] },
        timestamp: 1002,
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: '好的，已完成' },
        timestamp: 1003,
      }),
      // 第 2 轮：用户再次发送相同文案“继续执行”，应保留为独立一轮（且其镜像只去重一次）
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续执行' },
        timestamp: 2000,
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: '继续执行' }] },
        timestamp: 2001,
      }),
    ].join('\n');
    fs.writeFileSync(path.join(codexDir, 'rollout-dedup.jsonl'), codexJsonl, 'utf8');

    const scan = scanExternalCliHistories({ homeDir, sources: ['codex'] });
    expect(scan.candidates).toHaveLength(1);
    expect(scan.candidates[0]!.messageCount).toBe(3);
  });
});
