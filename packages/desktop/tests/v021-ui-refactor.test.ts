import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

const settingsStorePath = '../src/renderer/stores/settings-store.js';
const routingPath = '../src/renderer/surfaces/settings/RoutingPage.js';
const palettePath = '../src/renderer/surfaces/shell/CommandPalette.js';

beforeAll(() => {
  (globalThis as { React?: typeof React }).React = React;
});

describe('v0.2.1 桌面 IA 与设置中心双语重构回归', () => {
  afterEach(async () => {
    const { useSettingsStore } = (await import(settingsStorePath)) as {
      readonly useSettingsStore: { setState(patch: { resolvedLocale: 'zh-CN' | 'en' }): void };
    };
    useSettingsStore.setState({ resolvedLocale: 'zh-CN' });
  });

  it('RoutingPage 在中英文模式下均完整本地化，英文态不混入硬编码中文', async () => {
    const { useSettingsStore } = (await import(settingsStorePath)) as {
      readonly useSettingsStore: { setState(patch: { resolvedLocale: 'zh-CN' | 'en' }): void };
    };
    const { RoutingPage } = (await import(routingPath)) as {
      readonly RoutingPage: FunctionComponent<Record<string, unknown>>;
    };

    const catalog = {
      defaultModel: 'claude-sonnet',
      projectOverride: false,
      routing: { planning: 'claude-sonnet' },
      profiles: [
        {
          id: 'claude-sonnet',
          name: 'Claude Sonnet',
          providerKey: 'anthropic',
          scope: 'global',
          disabled: false,
          credential: { configured: true },
        },
      ],
    };

    useSettingsStore.setState({ resolvedLocale: 'en' });
    const enHtml = renderToStaticMarkup(createElement(RoutingPage, { catalog }));
    expect(enHtml).toContain('Global Default Model');
    expect(enHtml).toContain('Scenario Role Routing');
    expect(enHtml).toContain('Planning Role');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);

    useSettingsStore.setState({ resolvedLocale: 'zh-CN' });
    const zhHtml = renderToStaticMarkup(createElement(RoutingPage, { catalog }));
    expect(zhHtml).toContain('全局默认模型');
    expect(zhHtml).toContain('场景角色路由');
    expect(zhHtml).toContain('规划角色');
  });

  it('CommandPalette 暴露自动化与洞察一级快捷直达入口', async () => {
    const { useSettingsStore } = (await import(settingsStorePath)) as {
      readonly useSettingsStore: { setState(patch: { resolvedLocale: 'zh-CN' | 'en' }): void };
    };
    const { CommandPalette } = (await import(palettePath)) as {
      readonly CommandPalette: FunctionComponent<Record<string, unknown>>;
    };

    useSettingsStore.setState({ resolvedLocale: 'zh-CN' });
    const zhHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => {},
        onOpenInbox: () => {},
        onOpenAutomations: () => {},
        onOpenInsights: () => {},
      }),
    );
    expect(zhHtml).toContain('待办收件箱');
    expect(zhHtml).toContain('自动化');
    expect(zhHtml).toContain('洞察');

    useSettingsStore.setState({ resolvedLocale: 'en' });
    const enHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => {},
        onOpenInbox: () => {},
        onOpenAutomations: () => {},
        onOpenInsights: () => {},
      }),
    );
    expect(enHtml).toContain('Inbox');
    expect(enHtml).toContain('Automations');
    expect(enHtml).toContain('Insights');
  });

  it('formatSettingMutationError 在英文模式下本地化中文宿主报错与错误码', async () => {
    const mutationPath = '../src/renderer/surfaces/settings/useSettingMutation.js';
    const { formatSettingMutationError } = (await import(mutationPath)) as {
      readonly formatSettingMutationError: (
        error: unknown,
        locale: 'zh-CN' | 'en',
        fallback: string,
      ) => string;
    };

    const codedErr = Object.assign(new Error('模型配置不可用'), { code: 'PROFILE_UNAVAILABLE' });
    expect(formatSettingMutationError(codedErr, 'en', 'Fallback error.')).toBe(
      'The selected model profile is no longer available.',
    );
    const zhOnlyErr = new Error('配置锁冲突，请稍后重试');
    expect(formatSettingMutationError(zhOnlyErr, 'en', 'Failed to update default model.')).toBe(
      'Failed to update default model.',
    );
    expect(formatSettingMutationError(zhOnlyErr, 'zh-CN', '更新失败')).toBe(
      '配置锁冲突，请稍后重试',
    );
  });

  it('Segmented 与 SplitPane 升级后保持 SSR 安全降级与无障碍语义完整', async () => {
    const uiPath = '../src/renderer/ui/index.js';
    const { Segmented, SplitPane } = (await import(uiPath)) as {
      readonly Segmented: FunctionComponent<Record<string, unknown>>;
      readonly SplitPane: FunctionComponent<Record<string, unknown>>;
    };

    const segHtml = renderToStaticMarkup(
      createElement(Segmented, {
        'aria-label': 'Mode',
        value: 'a',
        onValueChange: () => {},
        options: [
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta' },
        ],
      }),
    );
    expect(segHtml).toContain('role="radiogroup"');
    expect(segHtml).toContain('aria-checked="true"');
    expect(segHtml).toContain('Alpha');
    expect(segHtml).toContain('Beta');

    const splitHtml = renderToStaticMarkup(
      createElement(SplitPane, {
        rightOpen: true,
        ratio: 0.45,
        left: createElement('div', null, 'Left'),
        right: createElement('div', null, 'Right'),
      }),
    );
    expect(splitHtml).toContain('role="separator"');
    expect(splitHtml).toContain('data-open="true"');
  });
});
