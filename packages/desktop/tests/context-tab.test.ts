import type { ViewContextInspection } from '@kiturone/kapibala-host/view-model';
import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

interface LoadedWorkbenchModule {
  readonly WorkbenchStage: FunctionComponent<Record<string, unknown>>;
  readonly ContextTab: FunctionComponent<Record<string, unknown>>;
}

interface LoadedShellStoreModule {
  readonly CONTEXT_TAB_ID: string;
  readonly WORKBENCH_TAB_ORDER: readonly string[];
  readonly WORKBENCH_TAB_LABELS: Readonly<Record<string, string>>;
  readonly createShellStore: () => {
    readonly getState: () => {
      readonly workbenchBySession: Readonly<
        Record<
          string,
          {
            readonly open: boolean;
            readonly activeTabId: string;
            readonly tabs: readonly { readonly id: string; readonly kind: string }[];
          }
        >
      >;
      readonly activateTabByIndex: (sessionKey: string, index: number) => void;
      readonly openWorkbenchTab: (sessionKey: string, input: { readonly kind: string }) => void;
    };
  };
}

interface LoadedComposerModule {
  readonly LiveStatusStrip: FunctionComponent<Record<string, unknown>>;
}

interface LoadedShortcutsModule {
  readonly dispatchAppShellShortcut: (
    event: {
      readonly key: string;
      readonly metaKey?: boolean;
      readonly ctrlKey?: boolean;
      readonly altKey?: boolean;
      readonly shiftKey?: boolean;
      readonly isEditableTarget?: boolean;
      readonly preventDefault?: () => void;
    },
    ctx: {
      readonly viewportWidth: number;
      readonly activeSurface: 'workspace' | 'settings';
      readonly activeSessionKey: string | null;
      readonly onToggleCommandPalette: () => void;
      readonly onToggleSettings: () => void;
      readonly onToggleRail: (width: number) => void;
      readonly onToggleWorkbench: (sessionKey: string) => void;
      readonly onNewConversation: () => void;
      readonly onActivateWorkbenchTab: (sessionKey: string, index: number) => void;
      readonly onEscapeLayer: () => boolean;
    },
  ) => boolean;
}

let wb: LoadedWorkbenchModule;
let stores: LoadedShellStoreModule;
let composer: LoadedComposerModule;
let shortcuts: LoadedShortcutsModule;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).React = React;
  const wbPath: string = '../src/renderer/surfaces/workbench/index.js';
  const storePath: string = '../src/renderer/stores/shell-store.js';
  const composerPath: string = '../src/renderer/surfaces/composer/index.js';
  const shortcutsPath: string = '../src/renderer/surfaces/shell/shell-shortcuts.js';
  wb = (await import(wbPath)) as LoadedWorkbenchModule;
  stores = (await import(storePath)) as LoadedShellStoreModule;
  composer = (await import(composerPath)) as LoadedComposerModule;
  shortcuts = (await import(shortcutsPath)) as LoadedShortcutsModule;
});

function buildSampleContextInspection(): ViewContextInspection {
  return {
    sessionId: 'sess-ctx-01',
    isExternal: false,
    modelId: 'claude-sonnet-4-6',
    modelLabel: 'Claude Sonnet 4.6',
    providerFamily: 'Anthropic',
    supportsVision: true,
    contextWindowTokens: 200_000,
    compactionThresholdTokens: 170_000,
    usedTokens: 48_000,
    usageRatio: 0.24,
    turnCount: 3,
    stepCount: 6,
    skillLoadCount: 1,
    modelReplyCount: 3,
    eventsSummary: {
      injections: 2,
      compactions: 1,
      prunes: 1,
      modelSwitches: 1,
    },
    ioSummary: {
      userPrompts: 3,
      fileReads: 5,
      fileWrites: 2,
      shellCommands: 1,
      toolCalls: 8,
    },
    fleet: {
      currentAgent: {
        tokens: 48_000,
        promptTokens: 42_000,
        completionTokens: 6_000,
        cachedTokens: 33_600,
        cacheCreationTokens: 4_200,
        cachedRatio: 0.8,
        costFormatted: '¥0.042 + $0.085',
        costsByCurrency: { CNY: 0.042, USD: 0.085 },
        costAvailable: true,
      },
      subagents: [
        {
          agentId: 'sub-det-1',
          sessionId: 'sess-child-review',
          label: '代码审计子代理',
          role: 'reviewer',
          kind: 'detached',
          status: 'completed',
          tokens: 12_500,
          costFormatted: '$0.021',
        },
      ],
      totalTokens: 60_500,
      totalCostFormatted: '¥0.042 + $0.106',
      totalCostsByCurrency: { CNY: 0.042, USD: 0.106 },
      costAvailable: true,
    },
    categories: [
      { key: 'system', tokens: 6_000, ratio: 0.125, itemCount: 1 },
      { key: 'tools', tokens: 9_000, ratio: 0.1875, itemCount: 4 },
      { key: 'injections', tokens: 2_000, ratio: 0.0417, itemCount: 2 },
      { key: 'skills', tokens: 3_000, ratio: 0.0625, itemCount: 1 },
      { key: 'user', tokens: 4_000, ratio: 0.0833, itemCount: 3 },
      { key: 'thinking', tokens: 5_000, ratio: 0.1042, itemCount: 2 },
      { key: 'assistant', tokens: 7_000, ratio: 0.1458, itemCount: 3 },
      { key: 'toolResults', tokens: 12_000, ratio: 0.25, itemCount: 8 },
    ],
    toolSchemas: [
      {
        name: 'mcp__github__search_code',
        source: 'mcp:github',
        tokens: 3_200,
        descriptionPreview: 'Search GitHub repositories',
      },
      {
        name: 'read_file',
        source: 'builtin',
        tokens: 820,
        descriptionPreview: 'Read file content safely',
      },
    ],
    timing: {
      waitDurationMs: 420,
      thinkingDurationMs: 1_800,
      generationDurationMs: 2_400,
      toolDurationMs: 950,
      totalDurationMs: 5_570,
      throughputTokPerSec: 185.4,
    },
    stepTrends: [
      {
        index: 1,
        kind: 'step',
        label: 'S1',
        totalTokens: 18_000,
        deltaTokens: 18_000,
        promptTokens: 16_000,
        completionTokens: 2_000,
        cachedTokens: 10_000,
        flags: ['injection'],
      },
      {
        index: 2,
        kind: 'step',
        label: 'S2',
        totalTokens: 48_000,
        deltaTokens: 30_000,
        promptTokens: 42_000,
        completionTokens: 6_000,
        cachedTokens: 33_600,
        flags: ['compaction'],
      },
    ],
    turnTrends: [
      {
        index: 1,
        kind: 'turn',
        label: '#1',
        totalTokens: 48_000,
        deltaTokens: 48_000,
        promptTokens: 42_000,
        completionTokens: 6_000,
        cachedTokens: 33_600,
        flags: [],
      },
    ],
    browserItems: [
      {
        id: 'item-sys-1',
        sequence: 1,
        category: 'system',
        title: '核心系统提示词',
        sourceTag: 'system',
        tokens: 6_000,
        shareRatio: 0.125,
        preview: 'You are Kapibala...',
      },
      {
        id: 'item-res-2',
        sequence: 2,
        category: 'toolResults',
        title: 'read_file · src/index.ts',
        sourceTag: 'builtin',
        tokens: 12_000,
        shareRatio: 0.25,
        pruned: true,
        isNewInLatestTurn: true,
        preview: '[pruned old tool output]',
      },
    ],
  };
}

describe('右侧工作台常驻「上下文」钉子标签（ContextTab & Ctrl+1 & LiveStatusStrip）', () => {
  it('WORKBENCH_TAB_ORDER 与目录顺序一致（context 为第 4 槽 / Ctrl+4），预览已折叠进文件工作区', () => {
    expect(stores.WORKBENCH_TAB_ORDER).toEqual([
      'files',
      'diff',
      'terminal',
      'context',
      'inspector',
      'swarm',
    ]);
    expect(stores.WORKBENCH_TAB_LABELS.context).toBe('上下文');

    const shell = stores.createShellStore();
    const sessionKey = 'native:ws-1:conv-ctx';
    const onActivate = vi.fn((sk: string, idx: number) =>
      shell.getState().activateTabByIndex(sk, idx),
    );

    const handled = shortcuts.dispatchAppShellShortcut(
      { key: '4', ctrlKey: true, preventDefault: vi.fn() },
      {
        viewportWidth: 1280,
        activeSurface: 'workspace',
        activeSessionKey: sessionKey,
        onToggleCommandPalette: vi.fn(),
        onToggleSettings: vi.fn(),
        onToggleRail: vi.fn(),
        onToggleWorkbench: vi.fn(),
        onNewConversation: vi.fn(),
        onActivateWorkbenchTab: onActivate,
        onEscapeLayer: () => false,
      },
    );

    expect(handled).toBe(true);
    expect(onActivate).toHaveBeenCalledWith(sessionKey, 3);
    const snap = shell.getState().workbenchBySession[sessionKey];
    expect(snap?.open).toBe(true);
    expect(snap?.activeTabId).toBe(stores.CONTEXT_TAB_ID);
  });

  it('LiveStatusStrip 渲染轮步速率胶囊、缓存命中率胶囊与可点击的上下文解剖触发器', () => {
    const html = renderToStaticMarkup(
      createElement(composer.LiveStatusStrip, {
        sessionKey: 'native:ws-1:conv-ctx',
        contextUsage: { usedTokens: 48_000, limitTokens: 200_000 },
        statusFacts: {
          turnCount: 3,
          stepCount: 6,
          throughputTokPerSec: 185.4,
          cacheHitRatio: 0.8,
          sessionTokens: 48_000,
          costSummary: '¥0.042 + $0.085',
        },
      }),
    );

    expect(html).toContain('3 轮 6 步 · 185 tok/s');
    expect(html).toContain('48k tok · 缓存 80%');
    expect(html).toContain('aria-label="打开上下文解剖标签页"');
    expect(html).toContain('48k (24%) · ¥0.042 + $0.085');
  });

  it('ContextTab 完整渲染五大卡片、8 类图例、编队多币种账本、MCP 工具来源标签与外部会话降级提示', () => {
    const sample = buildSampleContextInspection();
    const html = renderToStaticMarkup(
      createElement(wb.ContextTab, {
        inspection: sample,
        onRefresh: () => {},
        onOpenSubagentSession: () => {},
      }),
    );

    expect(html).toContain('会话统计与编队账本');
    expect(html).toContain('Token 构成统计');
    expect(html).toContain('执行耗时统计');
    expect(html).toContain('当前上下文窗口占用');
    expect(html).toContain('上下文演进趋势');
    expect(html).toContain('上下文内容浏览器');

    expect(html).toContain('Claude Sonnet 4.6');
    expect(html).toContain('支持视觉');
    expect(html).toContain('缓存 80%');
    expect(html).toContain('¥0.042 + $0.106');
    expect(html).toContain('代码审计子代理');
    expect(html).toContain('185 tok/s');
    expect(html).toContain('mcp__github__search_code');
    expect(html).toContain('mcp:github');
    expect(html).toContain('DNA 模式');

    const externalHtml = renderToStaticMarkup(
      createElement(wb.ContextTab, {
        inspection: {
          ...sample,
          isExternal: true,
          externalNote: '外部 ACP 代理未暴露内部系统提示词与逐工具 Schema 构成。',
        },
      }),
    );
    expect(externalHtml).toContain('外部 ACP 代理未暴露内部系统提示词与逐工具 Schema 构成。');
  });

  it('formatDurationCompact 对 119_600ms 先取整秒避免 1m 60s，formatThroughputCompact 压缩超千速率，ContextBrowser 无条目时展示 EmptyState', async () => {
    const formatEntry: string = '../src/renderer/surfaces/workbench/context/context-format.js';
    const browserEntry: string = '../src/renderer/surfaces/workbench/context/ContextBrowser.js';
    const fmt = (await import(formatEntry)) as {
      formatDurationCompact: (ms: number) => string;
      formatThroughputCompact: (tokPerSec: number) => string;
    };
    const { ContextBrowser } = (await import(browserEntry)) as {
      ContextBrowser: FunctionComponent<Record<string, unknown>>;
    };

    expect(fmt.formatDurationCompact(420)).toBe('420ms');
    expect(fmt.formatDurationCompact(5_570)).toBe('5.6s');
    expect(fmt.formatDurationCompact(59_960)).toBe('1m 0s');
    expect(fmt.formatDurationCompact(119_600)).toBe('2m 0s');
    expect(fmt.formatDurationCompact(125_400)).toBe('2m 5s');

    expect(fmt.formatThroughputCompact(185.4)).toBe('185');
    expect(fmt.formatThroughputCompact(52_500)).toBe('52.5k');
    expect(fmt.formatThroughputCompact(1_500_000)).toBe('1.5M');

    const fastSample = buildSampleContextInspection();
    const fastHtml = renderToStaticMarkup(
      createElement(wb.ContextTab, {
        inspection: {
          ...fastSample,
          timing: { ...fastSample.timing, throughputTokPerSec: 52_500 },
        },
      }),
    );
    expect(fastHtml).toContain('52.5k tok/s');
    expect(fastHtml).not.toContain('52500 tok/s');

    const emptyBrowserHtml = renderToStaticMarkup(
      createElement(ContextBrowser, {
        inspection: {
          ...fastSample,
          browserItems: [],
          toolSchemas: [],
        },
      }),
    );
    expect(emptyBrowserHtml).toContain('当前筛选范围内暂无上下文条目。');
  });
});
