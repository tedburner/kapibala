import { useState } from 'react';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  SecretField,
  SettingRow,
  SettingSection,
  Switch,
} from '../../ui/index.js';
import type { SettingsModelProfile } from './settings-helpers.js';

function formatContextTokens(t: ReturnType<typeof useI18n>['t'], tokens?: number): string {
  if (!tokens) return t('providers.estimate');
  const count =
    tokens >= 1_000_000
      ? `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
      : `${Math.round(tokens / 1000)}k`;
  return t('providers.contextSize', { count });
}

/**
 * `ProviderVendorDetail` 入参契约：
 * 渲染当前选中服务商分组的共享 API Key 表单与单层模型列表行。
 */
export interface ProviderVendorDetailProps {
  readonly vendorName: string;
  readonly vendorDescription?: string;
  readonly defaultModelId?: string;
  readonly primaryGlobalModel?: SettingsModelProfile;
  readonly providerModels: readonly SettingsModelProfile[];
  readonly sharedKey: string;
  readonly canClearSavedKey: boolean;
  readonly busy: boolean;
  readonly hostDown: boolean;
  readonly testingId?: string;
  readonly testState?: { readonly id: string; readonly ok: boolean; readonly message: string };
  readonly onChangeSharedKey: (value: string) => void;
  readonly onSaveSharedKey: () => void;
  readonly onClearSharedKey: () => void;
  readonly onTestModel: (model: SettingsModelProfile) => void;
  readonly onEditModel: (model: SettingsModelProfile) => void;
  readonly onDeleteModel: (model: SettingsModelProfile) => void;
  readonly onToggleModel: (model: SettingsModelProfile, enabled: boolean) => void;
  /** 自定义服务商快捷拉取并批量勾选同端点模型；内置服务商不传此回调。 */
  readonly onManageModels?: () => void;
}

/**
 * 模型与服务商页右栏详情：共享凭证卡片 + 模型启停与连接探测列表。
 */
export function ProviderVendorDetail({
  vendorName,
  vendorDescription,
  defaultModelId,
  primaryGlobalModel,
  providerModels,
  sharedKey,
  canClearSavedKey,
  busy,
  hostDown,
  testingId,
  testState,
  onChangeSharedKey,
  onSaveSharedKey,
  onClearSharedKey,
  onTestModel,
  onEditModel,
  onDeleteModel,
  onToggleModel,
  onManageModels,
}: ProviderVendorDetailProps) {
  const { t } = useI18n();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>();
  const vendorConfigured = Boolean(primaryGlobalModel?.credential.configured);

  return (
    <div className="kpbl-vendor-detail">
      {primaryGlobalModel ? (
        <SettingSection
          title={t('providers.credentials', { name: vendorName })}
          description={vendorDescription || t('providers.keyHint')}
          actions={
            <Badge tone={vendorConfigured ? 'success' : 'neutral'}>
              {vendorConfigured
                ? primaryGlobalModel.credential.source === 'env' ||
                  primaryGlobalModel.credential.source === 'family-env'
                  ? t('providers.env')
                  : t('providers.global')
                : t('providers.missing')}
            </Badge>
          }
        >
          <SettingRow
            align="start"
            title={t('providers.key')}
            description={
              primaryGlobalModel.credential.env
                ? t('providers.credentialEnv', {
                    group: primaryGlobalModel.credential.group,
                    env: primaryGlobalModel.credential.env,
                  })
                : t('providers.credentialGroup', { group: primaryGlobalModel.credential.group })
            }
          >
            <div className="kpbl-inline-key-form">
              <SecretField
                aria-label={t('providers.shared')}
                value={sharedKey}
                configured={vendorConfigured}
                disabled={busy || hostDown}
                containerClassName="kpbl-inline-key-field"
                onValueChange={onChangeSharedKey}
              />
              <Button
                variant="solid"
                size="sm"
                disabled={busy || hostDown || !sharedKey.trim()}
                onClick={onSaveSharedKey}
              >
                {t('providers.saveKey')}
              </Button>
              {(sharedKey.length > 0 || (canClearSavedKey && vendorConfigured)) && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || hostDown}
                  onClick={onClearSharedKey}
                >
                  {sharedKey.length > 0 ? t('providers.clearInput') : t('providers.clearKey')}
                </Button>
              )}
            </div>
          </SettingRow>
        </SettingSection>
      ) : null}

      <SettingSection
        title={t('providers.models', { name: vendorName })}
        description={t('providers.toggleHint')}
        actions={
          onManageModels ? (
            <Button
              variant="outline"
              size="xs"
              leadingIcon="list-checks"
              disabled={busy || hostDown}
              onClick={onManageModels}
            >
              {t('providers.fetchModels')}
            </Button>
          ) : undefined
        }
      >
        {providerModels.length === 0 ? (
          <EmptyState
            icon="plugs-connected"
            title={t('providers.emptyGroup')}
            description={t('providers.emptyGroupHint')}
          />
        ) : (
          providerModels.map((item) => {
            const isDefault = defaultModelId === item.id;
            const rowTest = testState?.id === item.id ? testState : undefined;
            const confirmingDelete = confirmDeleteId === item.id;
            return (
              <SettingRow
                key={item.id}
                title={
                  <span className="kpbl-row-title-line">
                    <span>{item.name}</span>
                    {isDefault ? <Badge tone="info">{t('providers.default')}</Badge> : null}
                    {item.scope === 'project' ? (
                      <Badge outline>{t('providers.readOnly')}</Badge>
                    ) : null}
                    {!item.credential.configured ? (
                      <Badge tone="warning">{t('providers.missing')}</Badge>
                    ) : null}
                    {item.supportsThinking ? <Badge>{t('providers.thinking')}</Badge> : null}
                    {item.disabled ? <Badge>{t('providers.off')}</Badge> : null}
                  </span>
                }
                description={`${item.modelName} · ${formatContextTokens(t, item.contextWindow)}`}
                control={
                  item.scope === 'global' ? (
                    <>
                      <Button
                        variant="ghost"
                        size="xs"
                        leadingIcon="plugs-connected"
                        aria-label={t('providers.testModel', { name: item.name })}
                        loading={testingId === item.id}
                        disabled={busy || hostDown}
                        onClick={() => onTestModel(item)}
                      >
                        {t('providers.test')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        leadingIcon="pencil"
                        aria-label={t('providers.editModel', { name: item.name })}
                        disabled={busy || hostDown}
                        onClick={() => onEditModel(item)}
                      >
                        {t('providers.edit')}
                      </Button>
                      {!item.builtin ? (
                        confirmingDelete ? (
                          <>
                            <Button
                              variant="danger"
                              size="xs"
                              aria-label={t('providers.confirmModel', { name: item.name })}
                              disabled={busy || hostDown}
                              onClick={() => {
                                setConfirmDeleteId(undefined);
                                onDeleteModel(item);
                              }}
                            >
                              {t('providers.confirm')}
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setConfirmDeleteId(undefined)}
                            >
                              {t('providers.cancel')}
                            </Button>
                          </>
                        ) : (
                          <IconButton
                            size="xs"
                            icon="trash"
                            aria-label={t('providers.deleteModel', { name: item.name })}
                            disabled={busy || hostDown}
                            onClick={() => setConfirmDeleteId(item.id)}
                          />
                        )
                      ) : null}
                      <Switch
                        size="sm"
                        checked={!item.disabled}
                        disabled={busy || hostDown}
                        aria-label={t(
                          item.disabled ? 'providers.enableModel' : 'providers.disableModel',
                          { name: item.name },
                        )}
                        onCheckedChange={(checked) => onToggleModel(item, checked)}
                      />
                    </>
                  ) : undefined
                }
              >
                {rowTest ? (
                  <output
                    className={rowTest.ok ? 'kpbl-field-hint' : 'kpbl-field-error'}
                    role={rowTest.ok ? 'status' : 'alert'}
                  >
                    {rowTest.message}
                  </output>
                ) : null}
              </SettingRow>
            );
          })
        )}
      </SettingSection>
    </div>
  );
}
