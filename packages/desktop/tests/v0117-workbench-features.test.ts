import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  reorderQueuedItems,
  resolveQueueSteerCapability,
} from '../src/renderer/surfaces/composer/useQueueSteer.js';
import { isEditableUndoTarget } from '../src/renderer/surfaces/shell/useGtdUndo.js';

type AnyComp = FunctionComponent<any>;
const loadTsx = (rel: string): Promise<any> => import(rel);

let GtdSidebarView: AnyComp;
let SplitPaneContainer: AnyComp;
let clampSplitRatio: (ratio: number) => number;
let splitStreamingMarkdown: (
  source: string,
  streaming: boolean,
  maxHeadChars?: number,
) => { readonly headParts: readonly string[]; readonly tail: string };

beforeAll(async () => {
  (globalThis as Record<string, unknown>).React = React;
  const gtdMod = await loadTsx('../src/renderer/surfaces/shell/GtdSidebarView.js');
  GtdSidebarView = gtdMod.GtdSidebarView;
  const splitMod = await loadTsx('../src/renderer/surfaces/shell/SplitPaneContainer.js');
  SplitPaneContainer = splitMod.SplitPaneContainer;
  clampSplitRatio = splitMod.clampSplitRatio;
  const mdMod = await loadTsx('../src/renderer/surfaces/thread/StreamingMarkdownBlocks.js');
  splitStreamingMarkdown = mdMod.splitStreamingMarkdown;
});

describe('v0.1.17 M1/M2 桌面工作台模块单测', () => {
  it('splitStreamingMarkdown 对长流式文本按已闭合块增量封口，非流式或含引用定义时回退整篇', () => {
    const p1 = `${'A'.repeat(300)}\n\n${'B'.repeat(300)}\n\n尾段未闭合`;
    const split = splitStreamingMarkdown(p1, true, 400);
    expect(split.headParts.length).toBeGreaterThanOrEqual(2);
    expect(split.tail).toBe('尾段未闭合');

    const staticRes = splitStreamingMarkdown(p1, false, 400);
    expect(staticRes.headParts).toEqual([]);
    expect(staticRes.tail).toBe(p1);

    const refDef = `${'A'.repeat(600)}\n\n[ref]: https://example.com\n\n尾段`;
    expect(splitStreamingMarkdown(refDef, true, 400).headParts).toEqual([]);
  });

  it('GtdSidebarView 按 6 桶顺序渲染且将待审批会话置顶，useGtdUndo 不抢占输入框撤销', () => {
    const html = renderToStaticMarkup(
      createElement(GtdSidebarView, {
        items: [
          { sessionId: 's-active', title: '常规会话', lastActivityAt: 1_000 },
          {
            sessionId: 's-urgent',
            title: '待审批会话',
            hasPendingApproval: true,
            lastActivityAt: 500,
          },
        ],
        ledger: {},
        now: 2_000,
        onSelectSession: () => {},
        onPatchLedger: () => {},
      }),
    );
    expect(html.indexOf('待审批会话')).toBeGreaterThan(-1);
    expect(html.indexOf('常规会话')).toBeGreaterThan(-1);
    expect(html.indexOf('待审批会话')).toBeLessThan(html.indexOf('常规会话'));

    expect(isEditableUndoTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isEditableUndoTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableUndoTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget),
    ).toBe(false);
  });

  it('SplitPaneContainer 夹紧分栏比例并支持单栏/双栏渲染，QueueSteer 区分原生与外部运行时', () => {
    expect(clampSplitRatio(0.1)).toBe(0.25);
    expect(clampSplitRatio(0.95)).toBe(0.75);
    expect(clampSplitRatio(Number.NaN)).toBe(0.5);

    const single = renderToStaticMarkup(
      createElement(SplitPaneContainer, {
        primary: createElement('div', null, '主栏'),
        splitOpen: false,
      }),
    );
    expect(single).toContain('data-testid="split-pane-single"');

    const dual = renderToStaticMarkup(
      createElement(SplitPaneContainer, {
        primary: createElement('div', null, '主栏'),
        secondary: createElement('div', null, '副栏'),
        splitOpen: true,
        ratio: 0.45,
      }),
    );
    expect(dual).toContain('data-testid="split-pane-dual"');
    expect(dual).toContain('副栏');

    expect(resolveQueueSteerCapability('native').supported).toBe(true);
    expect(resolveQueueSteerCapability('external').supported).toBe(false);
    expect(reorderQueuedItems(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(reorderQueuedItems(['a', 'b'], -1, 1)).toEqual(['a', 'b']);
  });

  it('AutoReviewSettingsCard 离线底线试测器正确区分安全放行、高危硬拦截与灰区转交 Layer 2', async () => {
    const mod = await loadTsx('../src/renderer/surfaces/settings/AutoReviewSettingsCard.js');
    expect(mod.previewAutoReviewFloorCommand('pnpm test 2>&1', 'attended').verdict).toBe('allow');
    expect(mod.previewAutoReviewFloorCommand('npm publish', 'attended').verdict).toBe('deny');
    expect(mod.previewAutoReviewFloorCommand('git push origin main', 'unattended').verdict).toBe(
      'deny',
    );
    expect(mod.previewAutoReviewFloorCommand('npm install lodash', 'attended').verdict).toBe(
      'judge',
    );
  });
});
