import { useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { Button, Icon, SearchField, Segmented, TextField } from '../../ui/index.js';

type PickerViewFilter = 'all' | 'selected';

/**
 * `ModelChipPicker` 入参契约：
 * 用于自定义端点拉取 `/models` 后的多模型勾选、筛选、全选/全不选与手工补充模型 ID。
 * 取消勾选既有启用模型时仅标记「将停用」，实际停用落盘由外层表单提交 `settings.saveProfiles` 统一执行。
 */
export interface ModelChipPickerProps {
  /** 端点返回的候选模型 ID 列表（可为空；手工补充的模型会自动并入展示）。 */
  readonly availableModels: readonly string[];
  /** 当前已勾选（保存后将新增或保持启用）的模型 ID 列表。 */
  readonly selectedModels: readonly string[];
  /** 同端点下原本已启用（未停用）的模型 ID 集合，用于高亮「将停用」反馈。 */
  readonly previouslyEnabledModels?: ReadonlySet<string>;
  readonly disabled?: boolean;
  readonly error?: string;
  readonly onChangeSelected: (next: readonly string[]) => void;
  /** 手工新增模型 ID 回调（外层将其并入候选列表并默认勾选）。 */
  readonly onAddManualModel: (modelId: string) => void;
}

/**
 * 多模型勾选器：支持「全部 / 仅已选」切换、关键字过滤、全选/全不选及手工追加模型 ID。
 */
export function ModelChipPicker({
  availableModels,
  selectedModels,
  previouslyEnabledModels,
  disabled = false,
  error,
  onChangeSelected,
  onAddManualModel,
}: ModelChipPickerProps) {
  const { t } = useI18n();
  const [filterMode, setFilterMode] = useState<PickerViewFilter>('all');
  const [query, setQuery] = useState('');
  const [manualInput, setManualInput] = useState('');

  const selectedSet = useMemo(() => new Set(selectedModels), [selectedModels]);

  // 合并端点候选、当前已选与同端点原有启用模型，避免已存但暂未出现在 /models 里的模型在界面上凭空消失。
  const allModels = useMemo(() => {
    const merged = new Set<string>(availableModels);
    for (const id of selectedModels) merged.add(id);
    if (previouslyEnabledModels) {
      for (const id of previouslyEnabledModels) merged.add(id);
    }
    return [...merged];
  }, [availableModels, selectedModels, previouslyEnabledModels]);

  const visibleModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allModels.filter((id) => {
      if (filterMode === 'selected' && !selectedSet.has(id)) return false;
      if (q && !id.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allModels, filterMode, query, selectedSet]);

  const willDisableCount = useMemo(() => {
    if (!previouslyEnabledModels) return 0;
    let count = 0;
    for (const id of previouslyEnabledModels) {
      if (!selectedSet.has(id)) count += 1;
    }
    return count;
  }, [previouslyEnabledModels, selectedSet]);

  function toggleModel(modelId: string): void {
    if (disabled) return;
    if (selectedSet.has(modelId)) {
      onChangeSelected(selectedModels.filter((item) => item !== modelId));
    } else {
      onChangeSelected([...selectedModels, modelId]);
    }
  }

  function selectAllVisible(): void {
    if (disabled || visibleModels.length === 0) return;
    const next = new Set(selectedModels);
    for (const id of visibleModels) next.add(id);
    onChangeSelected([...next]);
  }

  function clearAllVisible(): void {
    if (disabled || visibleModels.length === 0) return;
    const visibleSet = new Set(visibleModels);
    onChangeSelected(selectedModels.filter((id) => !visibleSet.has(id)));
  }

  function commitManualModel(): void {
    const trimmed = manualInput.trim();
    if (!trimmed || disabled) return;
    onAddManualModel(trimmed);
    setManualInput('');
  }

  return (
    <fieldset className="kpbl-model-picker">
      <legend className="kpbl-sr-only">{t('providers.picker')}</legend>
      <div className="kpbl-model-picker-bar">
        <Segmented<PickerViewFilter>
          size="sm"
          aria-label={t('providers.filterView')}
          value={filterMode}
          onValueChange={setFilterMode}
          options={[
            { value: 'all', label: t('providers.all', { count: allModels.length }) },
            { value: 'selected', label: t('providers.selected', { count: selectedSet.size }) },
          ]}
        />
        <div className="kpbl-model-picker-actions">
          <Button
            variant="outline"
            size="xs"
            disabled={disabled || visibleModels.length === 0}
            onClick={selectAllVisible}
          >
            {t('providers.selectAll')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={disabled || visibleModels.length === 0 || selectedSet.size === 0}
            onClick={clearAllVisible}
          >
            {t('providers.deselectAll')}
          </Button>
        </div>
      </div>

      {allModels.length > 8 ? (
        <SearchField
          aria-label={t('providers.filter')}
          placeholder={t('providers.filterHint')}
          value={query}
          disabled={disabled}
          onValueChange={setQuery}
        />
      ) : null}

      <div className="kpbl-model-chip-grid">
        {visibleModels.length === 0 ? (
          <span className="kpbl-field-hint">
            {filterMode === 'selected' ? t('providers.noneSelected') : t('providers.noMatch')}
          </span>
        ) : (
          visibleModels.map((modelId) => {
            const isSelected = selectedSet.has(modelId);
            const willDisable = !isSelected && Boolean(previouslyEnabledModels?.has(modelId));
            return (
              <button
                key={modelId}
                type="button"
                className="kpbl-model-chip"
                aria-pressed={isSelected}
                data-selected={isSelected ? 'true' : 'false'}
                data-will-disable={willDisable ? 'true' : undefined}
                disabled={disabled}
                onClick={() => toggleModel(modelId)}
              >
                {isSelected ? <Icon name="check" size={12} /> : null}
                <span className="kpbl-model-chip-label">{modelId}</span>
                {willDisable ? (
                  <span className="kpbl-model-chip-note">{t('providers.willDisable')}</span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      <div className="kpbl-model-picker-manual">
        <TextField
          mono
          aria-label={t('providers.addId')}
          placeholder={t('providers.addIdHint')}
          value={manualInput}
          disabled={disabled}
          containerClassName="kpbl-model-picker-manual-field"
          onValueChange={setManualInput}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commitManualModel();
            }
          }}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || !manualInput.trim()}
          onClick={commitManualModel}
        >
          {t('providers.addModel')}
        </Button>
      </div>

      {error ? (
        <p className="kpbl-field-error" role="alert">
          {error}
        </p>
      ) : (
        <p className="kpbl-field-hint">
          {t('providers.count', { count: selectedSet.size })}
          {willDisableCount > 0
            ? t('providers.disabling', { count: willDisableCount })
            : t('providers.afterSave')}
        </p>
      )}
    </fieldset>
  );
}
