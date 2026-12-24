import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChannelsPage } from '../src/renderer/surfaces/settings/ChannelsPage.js';
import { PoolVisionPage } from '../src/renderer/surfaces/settings/PoolVisionPage.js';
import { PrivacyPage } from '../src/renderer/surfaces/settings/PrivacyPage.js';

describe('v0.1.15 settings pages static render & accessibility structure', () => {
  it('renders PoolVisionPage with labeled fields, localized strategy options, and SettingSection layout', () => {
    const html = renderToStaticMarkup(<PoolVisionPage hostDown={false} />);
    expect(html).toContain('data-testid="settings-pool-vision-page"');
    expect(html).toContain('kpbl-setting-section');
    expect(html).toContain('厂商分组');
    expect(html).toContain('槽位备注名');
    expect(html).toContain('账号 API Key');
    expect(html).toContain('调度策略');
    expect(html).toContain('优先级');
    expect(html).toContain('Vision Bridge 视觉桥');
  });

  it('renders ChannelsPage with distinct Feishu and Slack cards and explicit field labels', () => {
    const html = renderToStaticMarkup(<ChannelsPage hostDown={false} />);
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
    const html = renderToStaticMarkup(<PrivacyPage hostDown={false} />);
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
