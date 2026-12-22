import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { useShellStore } from '../../stores/index.js';
import { Button, SettingRow, SettingSection } from '../../ui/index.js';
import type { ExternalHarnessItem } from './external-helpers.js';
import type { SettingsCatalog } from './settings-helpers.js';

/** 模型与服务商页共享宿主目录。预置代理仅供首帧展示，工作区切换后重新读取。 */
export interface QuickSetupProps {
  readonly catalog?: SettingsCatalog;
  readonly workspaceId?: string;
  readonly hostDown?: boolean;
  readonly initialHarnesses?: readonly ExternalHarnessItem[];
}

/** 返回常规页时重新核对代理启用状态，读取失败或尚未加载时不提示用户重复配置。 */
export function GeneralQuickSetupSection({
  catalog,
  workspaceId,
  hostDown,
  initialHarnesses,
}: QuickSetupProps) {
  const { locale } = useI18n();
  const profile = catalog?.profiles.find((p) => p.id === catalog.defaultModel);
  const hasConfiguredModel = !!profile && !profile.disabled && profile.credential.configured;
  const defaultModel = profile?.name || catalog?.defaultModel;
  const [harnesses, setHarnesses] = useState(initialHarnesses);
  useEffect(() => {
    if (hostDown || typeof window === 'undefined' || !window.kapibala?.external) return;
    let active = true;
    void window.kapibala.external.harnesses(workspaceId).then(
      (result) => {
        if (active) setHarnesses(result.harnesses);
      },
      () => {
        if (active) setHarnesses(undefined);
      },
    );
    return () => {
      active = false;
    };
  }, [hostDown, workspaceId]);
  const activeHarnessCount = harnesses?.filter((h) => h.enabled).length ?? 0;
  const unavailable = locale === 'en' ? 'Status unavailable' : '暂无法获取配置状态';

  return (
    <SettingSection
      title={locale === 'en' ? 'Quick Setup' : '首屏快捷入口'}
      description={
        locale === 'en'
          ? 'Jump directly to your default model credentials or external agent harnesses.'
          : '快速检查并前往配置默认模型凭证与外部代理连接。'
      }
    >
      <SettingRow
        title={locale === 'en' ? 'Default Model' : '默认模型'}
        description={
          !catalog || hostDown
            ? unavailable
            : hasConfiguredModel
              ? locale === 'en'
                ? `Current default: ${defaultModel}`
                : `当前默认模型：${defaultModel}`
              : locale === 'en'
                ? 'The default model is disabled or has no configured credentials.'
                : '默认模型未启用或尚未配置凭证。'
        }
        control={
          <Button
            variant={hasConfiguredModel ? 'outline' : 'solid'}
            size="sm"
            onClick={() => useShellStore.getState().setSettingsTab('providers')}
          >
            {hasConfiguredModel
              ? locale === 'en'
                ? 'Manage Models'
                : '管理模型'
              : locale === 'en'
                ? 'Configure Model'
                : '配置模型'}
          </Button>
        }
      />
      <SettingRow
        title={locale === 'en' ? 'External Agents' : '外部代理'}
        description={
          !harnesses || hostDown
            ? unavailable
            : activeHarnessCount > 0
              ? locale === 'en'
                ? `${activeHarnessCount} external harness(es) enabled.`
                : `已启用 ${activeHarnessCount} 个外部代理。`
              : locale === 'en'
                ? 'Connect Claude Code, Codex, Pi, or custom ACP agents.'
                : '尚未连接外部代理，可一步前往接入 Claude Code / Codex / ACP。'
        }
        control={
          <Button
            variant="outline"
            size="sm"
            onClick={() => useShellStore.getState().setSettingsTab('external')}
          >
            {activeHarnessCount > 0
              ? locale === 'en'
                ? 'Manage Agents'
                : '管理外部代理'
              : locale === 'en'
                ? 'Connect Agent'
                : '连接外部代理'}
          </Button>
        }
      />
    </SettingSection>
  );
}
