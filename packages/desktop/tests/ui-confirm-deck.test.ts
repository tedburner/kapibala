import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cancelConfirmsForSession,
  requestConfirm,
  resolveConfirm,
  useConfirmStore,
} from '../src/renderer/stores/index.js';

/**
 * 确认层（017 §6.4）回归：
 * - `requestConfirm` / `resolveConfirm` 的入队与兑现契约（含未知 id 幂等）；
 * - `ConfirmDeck` 仅在有挂起条目时输出 `region[aria-label="待确认操作"]`，
 *   标题、明细行与「取消（安全焦点）/危险确认」按钮齐备。
 *
 * 与 `ui-thread-composer.test.ts` 同一加载纪律：`.tsx` 渲染层模块经变量路径动态 import，
 * 避免 node 型 tsconfig 静态跟随 .tsx 而报 `--jsx` 未设置；纯 `.ts` 的 store 走静态导入。
 */

interface PendingConfirmSnapshot {
  readonly id: string;
  readonly title: string;
}

interface LoadedConfirmModules {
  readonly ConfirmDeck: FunctionComponent<Record<string, unknown>>;
}

let confirmMod: LoadedConfirmModules;

beforeAll(async () => {
  /* Node vitest 下挂载全局 React 绑定以供 esbuild classic JSX 编译的渲染层组件执行 SSR。 */
  (globalThis as Record<string, unknown>).React = React;
  const composerEntry = '../src/renderer/surfaces/composer/index.js';
  confirmMod = (await import(composerEntry)) as LoadedConfirmModules;
});

beforeEach(() => {
  const store = useConfirmStore as unknown as {
    setState: (partial: { pending: readonly PendingConfirmSnapshot[] }) => void;
  };
  store.setState({ pending: [] });
});

describe('confirm store 契约', () => {
  it('requestConfirm 入队并保持挂起，resolveConfirm 兑现决策后出队', async () => {
    const pending = requestConfirm({
      title: '确认撤销全部会话变更',
      description: '将回滚 3 个检查点覆盖的全部磁盘改动。',
      confirmLabel: '确认撤销全部变更',
      cancelLabel: '取消',
    });
    expect(useConfirmStore.getState().pending).toHaveLength(1);
    expect(useConfirmStore.getState().pending[0]?.title).toBe('确认撤销全部会话变更');

    const item = useConfirmStore.getState().pending[0]!;
    resolveConfirm(item.id, true);
    await expect(pending).resolves.toBe(true);
    expect(useConfirmStore.getState().pending).toHaveLength(0);
  });

  it('取消路径兑现 false；未知 id 幂等不抛错', async () => {
    const pending = requestConfirm({
      title: '检测到手动修改冲突',
      details: ['src/app.ts'],
      confirmLabel: '强制覆盖还原',
      cancelLabel: '取消',
    });
    const item = useConfirmStore.getState().pending[0]!;
    resolveConfirm(item.id, false);
    await expect(pending).resolves.toBe(false);
    expect(() => resolveConfirm('confirm-unknown', true)).not.toThrow();
  });

  it('按 sessionKey 隔离展示并在 cancelConfirmsForSession 时将归属条目安全兑现为 false', async () => {
    const pA = requestConfirm({
      sessionKey: 'native:ws-1:sess-a',
      title: '会话 A 撤销确认',
      confirmLabel: '确认',
      cancelLabel: '取消',
    });
    const pB = requestConfirm({
      sessionKey: 'native:ws-1:sess-b',
      title: '会话 B 撤销确认',
      confirmLabel: '确认',
      cancelLabel: '取消',
    });
    const markupA = renderToStaticMarkup(
      createElement(confirmMod.ConfirmDeck, {
        sessionKey: 'native:ws-1:sess-a',
        pending: useConfirmStore.getState().pending,
      }),
    );
    expect(markupA).toContain('会话 A 撤销确认');
    expect(markupA).not.toContain('会话 B 撤销确认');

    cancelConfirmsForSession('native:ws-1:sess-a');
    await expect(pA).resolves.toBe(false);
    expect(useConfirmStore.getState().pending).toHaveLength(1);
    resolveConfirm(useConfirmStore.getState().pending[0]!.id, true);
    await expect(pB).resolves.toBe(true);
  });
});

describe('ConfirmDeck 渲染契约', () => {
  it('无挂起条目时不输出任何地标', () => {
    expect(renderToStaticMarkup(createElement(confirmMod.ConfirmDeck, {}))).toBe('');
  });

  it('受控条目输出 region、标题、明细行与取消/危险确认按钮（SSR 走 props 注入）', () => {
    const markup = renderToStaticMarkup(
      createElement(confirmMod.ConfirmDeck, {
        pending: [
          {
            id: 'confirm-1',
            title: '检测到手动修改冲突',
            description: '以下文件在轮次后被手动编辑过。',
            details: ['src/app.ts', 'src/feature.ts'],
            confirmLabel: '强制覆盖还原',
            cancelLabel: '取消',
          },
        ],
      }),
    );
    expect(markup).toContain('role="region"');
    expect(markup).toContain('待确认操作');
    expect(markup).toContain('检测到手动修改冲突');
    expect(markup).toContain('以下文件在轮次后被手动编辑过。');
    expect(markup).toContain('src/app.ts');
    expect(markup).toContain('强制覆盖还原');
    expect(markup).toContain('取消');
    expect(markup).toContain('data-variant="danger"');
  });
});
