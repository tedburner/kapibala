import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { Badge, Button, SearchField, StatusDot } from '../../ui/index.js';
import { ProviderModelModal } from './ProviderModelModal.js';
import { ProviderVendorDetail } from './ProviderVendorDetail.js';
import {
  type SettingsCatalog,
  type SettingsModelProfile,
  profileToDraft,
  withSettingsWatchdog,
} from './settings-helpers.js';

/**
 * `ProvidersPage` 入参契约（017 §6.7）：
 * 承载「模型与服务商」双栏复合设置页（`max-width: 980px`），支持按厂商分组共享 API Key 更新、
 * 模型碳素墨 `Switch` 启停、单点连接探测（`测试连接`）及单层模态框新建/编辑自定义端点。
 */
export interface ProvidersPageProps {
  readonly catalog?: SettingsCatalog;
  readonly reload?: () => Promise<void>;
  readonly report?: (message: string) => void;
  readonly hostDown?: boolean;
  readonly onClearVendorKey?: (providerKey: string) => Promise<void>;
}

/**
 * 壳内设置中心「模型与服务商」页面。
 */
export function ProvidersPage({
  catalog,
  reload,
  report,
  hostDown = false,
  onClearVendorKey,
}: ProvidersPageProps) {
  const { t, locale } = useI18n();
  const defaultProviderKey = useMemo(
    () => catalog?.profiles.find((item) => item.id === catalog.defaultModel)?.providerKey,
    [catalog],
  );
  const [selectedVendorKey, setSelectedVendorKey] = useState<string>(
    () => defaultProviderKey ?? catalog?.providers[0]?.key ?? 'custom',
  );
  const [search, setSearch] = useState('');
  const [sharedKey, setSharedKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string>();
  const [testState, setTestState] = useState<{
    readonly id: string;
    readonly ok: boolean;
    readonly message: string;
  }>();
  const [notice, setNotice] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<SettingsModelProfile>();
  const [autoProbeModal, setAutoProbeModal] = useState(false);

  useEffect(() => {
    if (!catalog) return;
    const exists = catalog.providers.some((p) => p.key === selectedVendorKey);
    if (!exists) {
      setSelectedVendorKey(defaultProviderKey ?? catalog.providers[0]?.key ?? 'custom');
    }
  }, [catalog, defaultProviderKey, selectedVendorKey]);

  const groupedModels = useMemo(() => {
    const map = new Map<string, SettingsModelProfile[]>();
    for (const item of catalog?.profiles ?? []) {
      const bucket = map.get(item.providerKey);
      if (bucket) bucket.push(item);
      else map.set(item.providerKey, [item]);
    }
    return map;
  }, [catalog]);

  // 仅翻译内置展示元数据。用户自建的分组名、模型名和存储键保持原样。
  const providers = useMemo(() => {
    const labels: Record<string, { name: string; description?: string }> = {
      custom: { name: t('providers.customName'), description: t('providers.customDesc') },
      qwen: { name: t('providers.qwen'), description: t('providers.qwenDesc') },
      zhipu: { name: t('providers.zhipu') },
      moonshot: { name: t('providers.moonshot') },
      ollama: { name: t('providers.ollama'), description: t('providers.ollamaDesc') },
    };
    return (catalog?.providers ?? []).map((meta) => ({
      ...meta,
      originalName: meta.name,
      ...(locale === 'en' ? labels[meta.key] : undefined),
    }));
  }, [catalog, locale, t]);

  const visibleProviders = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = providers;
    const filtered = q
      ? all.filter(
          (meta) =>
            meta.name.toLowerCase().includes(q) ||
            meta.originalName.toLowerCase().includes(q) ||
            (groupedModels.get(meta.key) ?? []).some(
              (m) => m.name.toLowerCase().includes(q) || m.modelName.toLowerCase().includes(q),
            ),
        )
      : all;
    const rank = (key: string) => {
      if (key === defaultProviderKey) return 0;
      const list = groupedModels.get(key) ?? [];
      if (list.length > 0 && list.every((m) => m.disabled)) return 2;
      return list.some((m) => m.credential.configured) ? 1 : 2;
    };
    return [...filtered].sort((a, b) => rank(a.key) - rank(b.key));
  }, [providers, defaultProviderKey, groupedModels, search]);

  const providerMeta = providers.find((item) => item.key === selectedVendorKey);
  const vendorName = providerMeta?.name ?? t('providers.vendor');
  const isCustomGroup = Boolean(providerMeta?.custom) || selectedVendorKey === 'custom';

  const providerModels = useMemo(() => {
    const rank = (item: SettingsModelProfile) => {
      if (item.id === catalog?.defaultModel) return 0;
      if (item.disabled) return 3;
      return item.credential.configured ? 1 : 2;
    };
    return [...(groupedModels.get(selectedVendorKey) ?? [])].sort((a, b) => rank(a) - rank(b));
  }, [catalog, groupedModels, selectedVendorKey]);

  const primaryGlobalModel = useMemo(
    () =>
      providerModels.find((m) => m.scope === 'global' && m.credential.configured) ??
      providerModels.find((m) => m.scope === 'global'),
    [providerModels],
  );

  async function saveVendorSharedKey(): Promise<void> {
    if (!primaryGlobalModel || !sharedKey.trim() || busy || hostDown) return;
    if (typeof window === 'undefined' || !window.kapibala) return;
    setBusy(true);
    setNotice('');
    try {
      await withSettingsWatchdog(
        window.kapibala.settings.saveProfile({
          profile: profileToDraft(primaryGlobalModel),
          apiKey: sharedKey.trim(),
          editId: primaryGlobalModel.id,
        }),
        t('providers.keyTimeout'),
      );
      setSharedKey('');
      await reload?.();
      setNotice(t('providers.keyUpdated', { name: vendorName }));
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('providers.keySaveError'));
    } finally {
      setBusy(false);
    }
  }

  async function clearVendorKey(): Promise<void> {
    setSharedKey('');
    if (sharedKey || !onClearVendorKey || busy || hostDown) return;
    setBusy(true);
    try {
      await onClearVendorKey(selectedVendorKey);
      await reload?.();
      setNotice(t('providers.keyCleared', { name: vendorName }));
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('providers.keyClearError'));
    } finally {
      setBusy(false);
    }
  }

  async function probeModelConnection(item: SettingsModelProfile): Promise<void> {
    if (typeof window === 'undefined' || !window.kapibala) return;
    setTestingId(item.id);
    setTestState(undefined);
    try {
      const result = await withSettingsWatchdog(
        window.kapibala.settings.testProfile(item.id),
        t('providers.testTimeout'),
        12_000,
      );
      setTestState({ id: item.id, ok: result.ok, message: result.message });
    } catch (error) {
      setTestState({
        id: item.id,
        ok: false,
        message: error instanceof Error ? error.message : t('providers.testError'),
      });
    } finally {
      setTestingId(undefined);
    }
  }

  async function toggleModelEnabled(item: SettingsModelProfile, enabled: boolean): Promise<void> {
    if (typeof window === 'undefined' || !window.kapibala) return;
    setBusy(true);
    try {
      await withSettingsWatchdog(
        window.kapibala.settings.setEnabled({ profileId: item.id, enabled }),
        t('providers.timeout'),
      );
      await reload?.();
      setNotice(
        enabled
          ? t('providers.enabled', { name: item.name })
          : t('providers.disabled', { name: item.name }),
      );
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('providers.updateError'));
    } finally {
      setBusy(false);
    }
  }

  async function deleteModelProfile(item: SettingsModelProfile): Promise<void> {
    if (typeof window === 'undefined' || !window.kapibala) return;
    setBusy(true);
    try {
      await withSettingsWatchdog(
        window.kapibala.settings.deleteProfile(item.id),
        t('providers.deleteTimeout'),
      );
      await reload?.();
      setNotice(
        item.builtin
          ? t('providers.retained', { name: item.name })
          : t('providers.deleted', { name: item.name }),
      );
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('providers.deleteError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="kpbl-settings-stack">
      {notice ? (
        <output className="kpbl-settings-banner" data-tone="success">
          <span>{notice}</span>
        </output>
      ) : null}

      <div className="kpbl-providers-toolbar">
        <SearchField
          aria-label={t('providers.search')}
          placeholder={t('providers.placeholder')}
          value={search}
          containerClassName="kpbl-providers-search"
          onValueChange={setSearch}
        />
        <Button
          variant="solid"
          size="sm"
          leadingIcon="plus"
          disabled={hostDown}
          onClick={() => {
            setAutoProbeModal(false);
            setEditingModel(undefined);
            setModalOpen(true);
          }}
        >
          {t('providers.add')}
        </Button>
      </div>

      <div className="kpbl-providers-grid">
        <nav aria-label={t('providers.vendors')} className="kpbl-vendor-list">
          {visibleProviders.map((meta) => {
            const models = groupedModels.get(meta.key) ?? [];
            const configured = models.some((m) => m.credential.configured);
            return (
              <button
                key={meta.key}
                type="button"
                aria-pressed={selectedVendorKey === meta.key}
                className="kpbl-vendor-item"
                onClick={() => {
                  setSelectedVendorKey(meta.key);
                  setSharedKey('');
                  setTestState(undefined);
                }}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span className="truncate" title={meta.name}>
                    {meta.name}
                  </span>
                  {meta.custom && meta.key !== 'custom' ? (
                    <Badge>{t('providers.custom')}</Badge>
                  ) : null}
                </span>
                <StatusDot
                  status={configured ? 'success' : 'offline'}
                  label={configured ? t('providers.configured') : t('providers.missing')}
                />
              </button>
            );
          })}
          {visibleProviders.length === 0 ? (
            <p className="kpbl-field-hint p-3 text-center">
              {catalog ? t('providers.empty') : t('providers.loading')}
            </p>
          ) : null}
        </nav>

        <ProviderVendorDetail
          vendorName={vendorName}
          vendorDescription={providerMeta?.description}
          defaultModelId={catalog?.defaultModel}
          primaryGlobalModel={primaryGlobalModel}
          providerModels={providerModels}
          sharedKey={sharedKey}
          canClearSavedKey={Boolean(onClearVendorKey)}
          busy={busy}
          hostDown={hostDown}
          testingId={testingId}
          testState={testState}
          onChangeSharedKey={setSharedKey}
          onSaveSharedKey={() => void saveVendorSharedKey()}
          onClearSharedKey={() => void clearVendorKey()}
          onTestModel={(item) => void probeModelConnection(item)}
          onEditModel={(item) => {
            setAutoProbeModal(false);
            setEditingModel(item);
            setModalOpen(true);
          }}
          onDeleteModel={(item) => void deleteModelProfile(item)}
          onToggleModel={(item, enabled) => void toggleModelEnabled(item, enabled)}
          onManageModels={
            isCustomGroup && primaryGlobalModel
              ? () => {
                  setAutoProbeModal(true);
                  setEditingModel(primaryGlobalModel);
                  setModalOpen(true);
                }
              : undefined
          }
        />
      </div>

      <ProviderModelModal
        open={modalOpen}
        onOpenChange={(nextOpen) => {
          setModalOpen(nextOpen);
          if (!nextOpen) setAutoProbeModal(false);
        }}
        editingModel={editingModel}
        existingModels={catalog?.profiles}
        defaultVendorName={
          isCustomGroup && selectedVendorKey !== 'custom' ? (providerMeta?.name ?? '') : ''
        }
        isCustomGroup={isCustomGroup}
        autoProbe={autoProbeModal}
        hostDown={hostDown}
        report={report}
        onSaved={async (savedProfile, noticeText) => {
          if (savedProfile) setSelectedVendorKey(savedProfile.providerKey);
          await reload?.();
          setNotice(noticeText);
        }}
      />
    </div>
  );
}
