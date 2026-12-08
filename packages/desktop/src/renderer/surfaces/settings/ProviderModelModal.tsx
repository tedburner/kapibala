import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProfileDraft } from '../../../shared/contracts.js';
import { Button, ModalDialog, SecretField, Select, Switch, TextField } from '../../ui/index.js';
import { ModelChipPicker } from './ModelChipPicker.js';
import {
  CONTEXT_WINDOW_PRESETS,
  OUTPUT_TOKEN_PRESETS,
  findSameEndpointModels,
  formatTokenPreset,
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
      setFetchStatus('请先填写 Base URL。');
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
          ? `已获取 ${result.models.length} 个模型，可勾选多个。`
          : '端点未返回模型，请手动填写模型名。',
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
      setFetchStatus(translateModelListError(error));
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
        baseURL: draft.baseURL.trim() ? undefined : '请填写 Base URL。',
        apiKey: needsKey ? '请填写 API Key。' : undefined,
        modelName: missingModel
          ? multiSelectActive
            ? '请至少勾选一个模型。'
            : '请填写模型名。'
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
        setFieldErrors({ apiKey: '请填写 API Key。' });
      } else {
        const msg = error instanceof Error ? error.message : '配置保存失败，请检查输入后重试。';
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
          ? `管理模型列表 · ${editingModel.vendorName || editingModel.name}`
          : editingModel
            ? `编辑模型 · ${editingModel.name}`
            : '新增自定义模型'
      }
      description={
        customMode
          ? '配置兼容 OpenAI 或 Anthropic 协议的服务商端点，可一次勾选多个模型写入全局 settings.json。'
          : '调整内置模型的输出上限、思考模式或更新凭证。'
      }
      width="lg"
      closedBy={busy ? 'none' : 'closerequest'}
      closeLabel="关闭模型表单"
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            variant="solid"
            loading={busy}
            disabled={hostDown}
            onClick={() => void submitSave()}
          >
            保存到本地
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
                label="厂商名称"
                placeholder="如 OpenRouter；留空归入自定义端点"
                value={draft.vendorName ?? ''}
                maxLength={64}
                disabled={busy}
                onValueChange={(val) => patchDraft('vendorName', val)}
              />
              <Select
                aria-label="协议"
                value={draft.provider}
                disabled={busy}
                onValueChange={(val) => patchDraft('provider', val)}
                options={[
                  { value: 'openai-compatible', label: 'Chat Completions (OpenAI 兼容)' },
                  { value: 'openai-responses', label: 'OpenAI Responses' },
                  { value: 'anthropic', label: 'Anthropic Messages' },
                ]}
              />
            </div>
            <TextField
              mono
              label="Base URL（必填）"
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
              label="API Key（必填）"
              value={apiKey}
              configured={endpointHasCredential}
              error={fieldErrors.apiKey}
              disabled={busy}
              description={
                endpointHasCredential
                  ? '已有密钥不会回显；留空继续复用当前分组已存凭证。'
                  : '密钥保存在全局 settings.json 中，与 CLI 共用。'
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
                {fetching ? '获取中…' : '获取模型列表'}
              </Button>
              {probedModels && probedModels.length > 0 ? (
                <Button variant="ghost" size="sm" onClick={() => setManualModel((prev) => !prev)}>
                  {manualModel ? '从列表勾选模型' : '手动填写单个模型'}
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
                label="模型名（必填）"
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
                label="显示名"
                placeholder="留空默认使用模型名"
                value={draft.name}
                disabled={busy}
                onValueChange={(val) => patchDraft('name', val)}
              />
            ) : null}
          </>
        ) : (
          <SecretField
            label="新 API Key"
            value={apiKey}
            configured={Boolean(editingModel?.credential.configured)}
            disabled={busy}
            description="同一服务商组内模型共用凭证；留空保留已存密钥。"
            onValueChange={setApiKey}
          />
        )}

        <details className="kpbl-accordion-form">
          <summary className="kpbl-field-label">高级设置</summary>
          <div className="kpbl-dialog-stack">
            {customMode ? (
              <>
                <TextField
                  type="number"
                  label="上下文窗口"
                  value={draft.contextWindow ?? ''}
                  disabled={busy}
                  description="留空将在保存时自动探测或按 256K 估算。"
                  onValueChange={(val) =>
                    patchDraft('contextWindow', val ? Number(val) : undefined)
                  }
                />
                <fieldset className="kpbl-preset-row">
                  <legend className="kpbl-sr-only">上下文窗口预设</legend>
                  {CONTEXT_WINDOW_PRESETS.map((tokens) => (
                    <Button
                      key={tokens}
                      variant={draft.contextWindow === tokens ? 'solid' : 'outline'}
                      size="xs"
                      disabled={busy}
                      aria-pressed={draft.contextWindow === tokens}
                      onClick={() => patchDraft('contextWindow', tokens)}
                    >
                      {formatTokenPreset(tokens)}
                    </Button>
                  ))}
                </fieldset>
              </>
            ) : null}
            <TextField
              type="number"
              label="最大输出 Token"
              value={draft.maxOutputTokens ?? ''}
              disabled={busy}
              onValueChange={(val) => patchDraft('maxOutputTokens', val ? Number(val) : undefined)}
            />
            <fieldset className="kpbl-preset-row">
              <legend className="kpbl-sr-only">最大输出 Token 预设</legend>
              {OUTPUT_TOKEN_PRESETS.map((tokens) => (
                <Button
                  key={tokens}
                  variant={draft.maxOutputTokens === tokens ? 'solid' : 'outline'}
                  size="xs"
                  disabled={busy}
                  aria-pressed={draft.maxOutputTokens === tokens}
                  onClick={() => patchDraft('maxOutputTokens', tokens)}
                >
                  {formatTokenPreset(tokens)}
                </Button>
              ))}
            </fieldset>
            <Switch
              label="支持思考输出"
              checked={draft.supportsThinking ?? false}
              disabled={busy}
              onCheckedChange={(checked) => patchDraft('supportsThinking', checked)}
            />
          </div>
        </details>
      </div>
    </ModalDialog>
  );
}
