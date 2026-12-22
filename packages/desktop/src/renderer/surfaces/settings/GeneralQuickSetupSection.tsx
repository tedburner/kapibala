import { useI18n } from '../../i18n.js';
import { useSettingsStore, useShellStore } from '../../stores/index.js';
import { Button, SettingRow, SettingSection } from '../../ui/index.js';

/**
 * 设置首屏快捷入口（UX-5）：在常规页顶部直出「默认模型」与「外部代理」状态及一步前往按钮。
 */
export function GeneralQuickSetupSection() {
  const { locale } = useI18n();
  const profiles = useSettingsStore((s) => s.profiles);
  const defaultModel = useSettingsStore((s) => s.defaultModel);
  const harnesses = useSettingsStore((s) => s.harnesses);
  const hasConfiguredModel = profiles.some((p) => !p.disabled && p.credential.configured);
  const activeHarnessCount = harnesses.filter((h) => h.enabled).length;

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
          hasConfiguredModel
            ? locale === 'en'
              ? `Current default: ${defaultModel}`
              : `当前默认模型：${defaultModel}`
            : locale === 'en'
              ? 'No configured API credential yet — configure a provider to start.'
              : '尚未配置可用模型凭证，点击一步前往配置。'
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
          activeHarnessCount > 0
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
