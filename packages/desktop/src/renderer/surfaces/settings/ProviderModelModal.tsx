import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProfileDraft } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Button, ModalDialog, SecretField, Select, TextField } from '../../ui/index.js';
import { ModelAdvancedSettings } from './ModelAdvancedSettings.js';
import { ModelChipPicker } from './ModelChipPicker.js';
import {
  CONTEXT_WINDOW_PRESETS,
  OUTPUT_TOKEN_PRESETS,
  findSameEndpointModels,
  persistProviderModelForm,
  resolveInitialProbedSelection,
  translateModelListError,
} from './provider-model-helpers.js';
import {
  type SettingsModelProfile,
  createBlankCustomProfileDraft,
  profileToDraft,
  withSettingsWatchdog,
} from './settings-helpers.js';

export { CONTEXT_WINDOW_PRESETS, OUTPUT_TOKEN_PRESETS };

type CustomFieldErrors = Partial<Record<'baseURL' | 'modelName' | 'apiKey', string>>;

/**
 * `ProviderModelModal` 入参契约（017 §0 铁律 3 & §6.7）：
 * 以单层原生 `<ModalDialog>` 承载自定义兼容端点新增、多模型勾选与单模型参数编辑，消灭页内长表单嵌套。
 */
export interface ProviderModelModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly editingModel?: SettingsModelProfile;
  readonly existingModels?: readonly SettingsModelProfile[];
  readonly defaultVendorName?: string;
  readonly isCustomGroup: boolean;
  /** 打开弹窗时自动拉取当前端点的 `/models` 列表并进入多选勾选态。 */
  readonly autoProbe?: boolean;
  readonly hostDown?: boolean;
  readonly onSaved: (saved: SettingsModelProfile | undefined, noticeText: string) => Promise<void>;
  readonly report?: (message: string) => void;
}

/**
 * 模型与自定义服务商单层新建/编辑模态框：支持端点在线枚举 `/models` 多选勾选、容量预设芯片与改端点自动另存。
 */
export function ProviderModelModal({
  open,
  onOpenChange,
  editingModel,
  existingModels = [],
  defaultVendorName = '',
  isCustomGroup,
  autoProbe = false,
  hostDown = false,
  onSaved,
  report,
}: ProviderModelModalProps) {
  const { t, locale } = useI18n();
  const [draft, setDraft] = useState<ProfileDraft>(() =>
    editingModel ? profileToDraft(editingModel) : createBlankCustomProfileDraft(defaultVendorName),
  );
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchStatus, setFetchStatus] = useState('');
  const [probedModels, setProbedModels] = useState<readonly string[]>();
  const [selectedModels, setSelectedModels] = useState<readonly string[]>([]);
  const [manualModel, setManualModel] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<CustomFieldErrors & { submit?: string }>({});
  const probeSeq = useRef(0);

  const customMode = !editingModel || !editingModel.builtin || isCustomGroup;
  const sameEndpointModels = useMemo(
    () => findSameEndpointModels(existingModels, draft.provider, draft.baseURL),
    [existingModels, draft.provider, draft.baseURL],
  );
  const previouslyEnabledModels = useMemo(
    () =>
      new Set(sameEndpointModels.filter((item) => !item.disabled).map((item) => item.modelName)),
    [sameEndpointModels],
  );
  const endpointHasCredential =
    Boolean(editingModel?.credential.configured) ||
    sameEndpointModels.some((item) => item.credential.configured);
  const multiSelectActive = Boolean(probedModels && probedModels.length > 0 && !manualModel);

  useEffect(() => {
    if (!open) return;
    probeSeq.current += 1;
    const initialDraft = editingModel
      ? profileToDraft(editingModel)
      : createBlankCustomProfileDraft(defaultVendorName);
    setDraft(initialDraft);
    setApiKey('');
    setFetching(false);
    setFetchStatus('');
    setProbedModels(undefined);
    setSelectedModels(initialDraft.modelName ? [initialDraft.modelName] : []);
    setManualModel(false);
    setFieldErrors({});
    if (autoProbe && initialDraft.baseURL.trim()) {
      void probeEndpointModels(initialDraft);
    }
  }, [open, editingModel, defaultVendorName, autoProbe]);

  function patchDraft<K extends keyof ProfileDraft>(field: K, value: ProfileDraft[K]): void {
    setDraft((prev) => ({ ...prev, [field]: value }));
  }

  async function probeEndpointModels(overrideDraft?: ProfileDraft): Promise<void> {
    const targetDraft = overrideDraft ?? draft;
    if (!targetDraft.baseURL.trim()) {
      setFetchStatus(t('providers.urlFirst'));
      return;
    }
    if (typeof window === 'undefined' || !window.kapibala) return;
    setFetching(true);
    setFetchStatus('');
    const seq = ++probeSeq.current;
    try {
      const result = await withSettingsWatchdog(
        window.kapibala.settings.listModels({
          baseURL: targetDraft.baseURL.trim(),
          apiKey: apiKey.trim() || undefined,
          profileId: editingModel?.id,
          provider: targetDraft.provider,
        }),
        'MODEL_LIST_TIMEOUT',
        12_000,
      );
      if (seq !== probeSeq.current) return;
      setProbedModels(result.models);
      setManualModel(result.models.length === 0);
      setFetchStatus(
        result.models.length > 0
          ? t('providers.loaded', { count: result.models.length })
          : t('providers.noResults'),
      );
      const matched = findSameEndpointModels(
        existingModels,
        targetDraft.provider,
        targetDraft.baseURL,
      );
      const initial = resolveInitialProbedSelection(result.models, matched, targetDraft.modelName);
      setSelectedModels(initial);
      if (initial.length === 1 && !targetDraft.modelName.trim()) {
        patchDraft('modelName', initial[0]!);
      }
    } catch (error) {
      if (seq !== probeSeq.current) return;
      setProbedModels(undefined);
      setManualModel(true);
      setFetchStatus(translateModelListError(error, locale));
    } finally {
      if (seq === probeSeq.current) setFetching(false);
    }
  }

  function addManualCandidate(modelId: string): void {
    setProbedModels((prev) => {
      const list = prev ?? [];
      return list.includes(modelId) ? list : [...list, modelId];
    });
    setSelectedModels((prev) => (prev.includes(modelId) ? prev : [...prev, modelId]));
    setFieldErrors((prev) => ({ ...prev, modelName: undefined }));
  }

  async function submitSave(): Promise<void> {
    const selectedSet = new Set(selectedModels);
    const disableIds = multiSelectActive
      ? sameEndpointModels
          .filter((item) => !item.disabled && !selectedSet.has(item.modelName))
          .map((item) => item.id)
      : [];

    if (customMode) {
      const needsKey = !apiKey.trim() && !endpointHasCredential;
      const missingModel = multiSelectActive
        ? selectedModels.length === 0 && disableIds.length === 0
        : !draft.modelName.trim();
      const errors: CustomFieldErrors = {
        baseURL: draft.baseURL.trim() ? undefined : t('providers.urlRequired'),
        apiKey: needsKey ? t('providers.keyRequired') : undefined,
        modelName: missingModel
          ? multiSelectActive
            ? t('providers.chooseOne')
            : t('providers.modelRequired')
          : undefined,
      };
      if (errors.baseURL || errors.apiKey || errors.modelName) {
        setFieldErrors(errors);
        return;
      }
    }
    if (typeof window === 'undefined' || !window.kapibala) return;
    setFieldErrors({});
    setBusy(true);
    try {
      const { saved, noticeText } = await persistProviderModelForm({
        locale,
        customMode,
        multiSelectActive,
        draft,
        selectedModels,
        sameEndpointModels,
        disableIds,
        apiKey: apiKey.trim() || undefined,
        editingModel,
      });
      await onSaved(saved, noticeText);
      onOpenChange(false);
    } catch (error) {
      if (error instanceof Error && error.message === 'CONFIG_REQUIRED') {
        setFieldErrors({ apiKey: t('providers.keyRequired') });
      } else {
        const msg = error instanceof Error ? error.message : t('providers.saveError');
        setFieldErrors({ submit: msg });
        report?.(msg);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!busy) onOpenChange(nextOpen);
      }}
      title={
        autoProbe && editingModel
          ? t('providers.manage', { name: editingModel.vendorName || editingModel.name })
          : editingModel
            ? t('providers.editTitle', { name: editingModel.name })
            : t('providers.add')
      }
      description={customMode ? t('providers.customHint') : t('providers.builtinHint')}
      width="lg"
      closedBy={busy ? 'none' : 'closerequest'}
      closeLabel={t('providers.close')}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            {t('providers.cancel')}
          </Button>
          <Button
            variant="solid"
            loading={busy}
            disabled={hostDown}
            onClick={() => void submitSave()}
          >
            {t('providers.saveLocal')}
          </Button>
        </>
      }
    >
      <div className="kpbl-dialog-stack">
        {fieldErrors.submit ? (
          <div role="alert" className="kpbl-settings-banner" data-tone="danger">
            <span>{fieldErrors.submit}</span>
          </div>
        ) : null}
        {customMode ? (
          <>
            <div className="kpbl-form-grid-2">
              <TextField
                label={t('providers.vendorLabel')}
                placeholder={t('providers.vendorPlaceholder')}
                value={draft.vendorName ?? ''}
                maxLength={64}
                disabled={busy}
                onValueChange={(val) => patchDraft('vendorName', val)}
              />
              <Select
                aria-label={t('providers.protocol')}
                value={draft.provider}
                disabled={busy}
                onValueChange={(val) => patchDraft('provider', val)}
                options={[
                  { value: 'openai-compatible', label: t('providers.compatible') },
                  { value: 'openai-responses', label: 'OpenAI Responses' },
                  { value: 'anthropic', label: 'Anthropic Messages' },
                ]}
              />
            </div>
            <TextField
              mono
              label={t('providers.url')}
              placeholder="https://api.example.com/v1"
              value={draft.baseURL}
              error={fieldErrors.baseURL}
              disabled={busy}
              onValueChange={(val) => {
                patchDraft('baseURL', val);
                setFieldErrors((prev) => ({ ...prev, baseURL: undefined }));
              }}
            />
            <SecretField
              label={t('providers.api')}
              value={apiKey}
              configured={endpointHasCredential}
              error={fieldErrors.apiKey}
              disabled={busy}
              description={
                endpointHasCredential ? t('providers.keepKey') : t('providers.keyLocation')
              }
              onValueChange={(val) => {
                setApiKey(val);
                setFieldErrors((prev) => ({ ...prev, apiKey: undefined }));
              }}
            />
            <div className="kpbl-row-title-line">
              <Button
                variant="outline"
                size="sm"
                loading={fetching}
                disabled={busy || hostDown}
                onClick={() => void probeEndpointModels()}
              >
                {fetching ? t('providers.fetching') : t('providers.fetch')}
              </Button>
              {probedModels && probedModels.length > 0 ? (
                <Button variant="ghost" size="sm" onClick={() => setManualModel((prev) => !prev)}>
                  {manualModel ? t('providers.pick') : t('providers.manual')}
                </Button>
              ) : null}
              {fetchStatus ? <span className="kpbl-field-hint">{fetchStatus}</span> : null}
            </div>
            {multiSelectActive ? (
              <ModelChipPicker
                availableModels={probedModels ?? []}
                selectedModels={selectedModels}
                previouslyEnabledModels={previouslyEnabledModels}
                disabled={busy}
                error={fieldErrors.modelName}
                onChangeSelected={(next) => {
                  setSelectedModels(next);
                  if (next.length === 1) patchDraft('modelName', next[0]!);
                  setFieldErrors((prev) => ({ ...prev, modelName: undefined }));
                }}
                onAddManualModel={addManualCandidate}
              />
            ) : (
              <TextField
                mono
                label={t('providers.model')}
                placeholder="deepseek-chat"
                value={draft.modelName}
                error={fieldErrors.modelName}
                disabled={busy}
                onValueChange={(val) => {
                  patchDraft('modelName', val);
                  setFieldErrors((prev) => ({ ...prev, modelName: undefined }));
                }}
              />
            )}
            {!multiSelectActive || selectedModels.length <= 1 ? (
              <TextField
                label={t('providers.displayName')}
                placeholder={t('providers.displayHint')}
                value={draft.name}
                disabled={busy}
                onValueChange={(val) => patchDraft('name', val)}
              />
            ) : null}
          </>
        ) : (
          <SecretField
            label={t('providers.newKey')}
            value={apiKey}
            configured={Boolean(editingModel?.credential.configured)}
            disabled={busy}
            description={t('providers.reuse')}
            onValueChange={setApiKey}
          />
        )}

        <ModelAdvancedSettings
          busy={busy}
          draft={draft}
          customMode={customMode}
          patchDraft={patchDraft}
        />
      </div>
    </ModalDialog>
  );
}
