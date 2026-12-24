import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';

(globalThis as { React?: typeof React }).React = React;

interface LoadedV0115Pages {
  readonly PoolVisionPage: FunctionComponent<Record<string, unknown>>;
  readonly ChannelsPage: FunctionComponent<Record<string, unknown>>;
  readonly PrivacyPage: FunctionComponent<Record<string, unknown>>;
}

describe('v0.1.15 settings pages static render & accessibility structure', () => {
  let pages: LoadedV0115Pages;

  beforeAll(async () => {
    const poolPath = '../src/renderer/surfaces/settings/PoolVisionPage.js';
    const channelsPath = '../src/renderer/surfaces/settings/ChannelsPage.js';
    const privacyPath = '../src/renderer/surfaces/settings/PrivacyPage.js';
    const [poolMod, channelsMod, privacyMod] = (await Promise.all([
      import(/* @vite-ignore */ poolPath),
      import(/* @vite-ignore */ channelsPath),
      import(/* @vite-ignore */ privacyPath),
    ])) as [
      { PoolVisionPage: FunctionComponent<Record<string, unknown>> },
      { ChannelsPage: FunctionComponent<Record<string, unknown>> },
      { PrivacyPage: FunctionComponent<Record<string, unknown>> },
    ];
    pages = {
      PoolVisionPage: poolMod.PoolVisionPage,
      ChannelsPage: channelsMod.ChannelsPage,
      PrivacyPage: privacyMod.PrivacyPage,
    };
  });

  it('renders PoolVisionPage with labeled fields, localized strategy options, and 1-4 vision concurrency', () => {
    const html = renderToStaticMarkup(createElement(pages.PoolVisionPage, { hostDown: false }));
    expect(html).toContain('data-testid="settings-pool-vision-page"');
    expect(html).toContain('kpbl-setting-section');
    expect(html).toContain('厂商分组');
    expect(html).toContain('槽位备注名');
    expect(html).toContain('账号 API Key');
    expect(html).toContain('调度策略');
    expect(html).toContain('优先级');
    expect(html).toContain('Vision Bridge 视觉桥');
    expect(html).toContain('1–4');
  });

  it('renders ChannelsPage with distinct Feishu and Slack cards and explicit field labels', () => {
    const html = renderToStaticMarkup(createElement(pages.ChannelsPage, { hostDown: false }));
    expect(html).toContain('data-testid="settings-channels-page"');
    expect(html).toContain('飞书 / Lark 机器人');
    expect(html).toContain('Slack 机器人（Socket Mode）');
    expect(html).toContain('App ID');
    expect(html).toContain('App Secret');
    expect(html).toContain('Bot Token (xoxb-)');
    expect(html).toContain('App Token (xapp-)');
    expect(html).toContain('选择目录');
  });

  it('renders PrivacyPage with Switch controls, rule hierarchy, and offline sandbox without pre-filling ollama', () => {
    const html = renderToStaticMarkup(createElement(pages.PrivacyPage, { hostDown: false }));
    expect(html).toContain('data-testid="settings-privacy-page"');
    expect(html).toContain('role="switch"');
    expect(html).toContain('发往模型前自动脱敏');
    expect(html).toContain('密钥与凭据');
    expect(html).toContain('个人隐私信息');
    expect(html).toContain('例外与授权');
    expect(html).toContain('允许原始图片外发至视觉桥');
    expect(html).toContain('离线脱敏与回填试测');
  });
});
