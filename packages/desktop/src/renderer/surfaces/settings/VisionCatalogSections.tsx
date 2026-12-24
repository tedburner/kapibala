import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  Select,
  type SelectOption,
  SettingRow,
  SettingSection,
  Switch,
  TextField,
} from '../../ui/index.js';
import type { SettingsCatalog } from './settings-helpers.js';

type CatalogStatus = Output<'catalog.status'>;
type CatalogSuggestionItem = Output<'catalog.suggestions'>['items'][number];
type VisionConfig = Output<'vision.get'>['config'];

/** `models.dev` 目录与 Vision Bridge 设置分区 Props。 */
export interface VisionCatalogSectionsProps {
  readonly catalog?: SettingsCatalog;
  readonly reloadCatalog?: () => Promise<void> | void;
  readonly hostDown: boolean;
  readonly report?: (message: string) => void;
}

/**
 * 独立管理的 `models.dev` 目录刷新与 Vision Bridge 配置分区：
 * 与多账号额度池状态隔离，操作目录或额度池不会覆盖未保存的视觉桥编辑内容。
 */
export function VisionCatalogSections({
  catalog,
  reloadCatalog,
  hostDown,
  report,
}: VisionCatalogSectionsProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus | null>(null);
  const [suggestions, setSuggestions] = useState<CatalogSuggestionItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [vision, setVision] = useState<VisionConfig>({
    enabled: false,
    modelId: '',
    concurrency: 2,
  });
  const [visionError, setVisionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reloadCatalogData = useCallback(async () => {
    try {
      const [cRes, sRes] = await Promise.all([
        window.kapibala.v0115.catalogStatus(),
        window.kapibala.v0115.catalogSuggestions(),
      ]);
      setCatalogStatus(cRes);
      setSuggestions(sRes.items);
      setSelectedIds(Object.fromEntries(sRes.items.map((item) => [item.profileId, true])));
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  }, [report]);

  const reloadVision = useCallback(async () => {
    try {
      const vRes = await window.kapibala.v0115.getVision();
      setVision(vRes.config);
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  }, [report]);

  useEffect(() => {
    void Promise.all([reloadCatalogData(), reloadVision()]);
  }, [reloadCatalogData, reloadVision]);

  const visionProfiles = useMemo(
    () => (catalog?.profiles ?? []).filter((p) => p.supportsVision && !p.disabled),
    [catalog?.profiles],
  );

  const visionSelectOptions: readonly SelectOption<string>[] = useMemo(
    () =>
      visionProfiles.map((p) => ({
        value: p.id,
        label: p.name ? `${p.name} (${p.id})` : p.id,
      })),
    [visionProfiles],
  );

  const handleRefreshCatalog = async () => {
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.catalogRefresh();
      setCatalogStatus(res);
      await reloadCatalogData();
      report?.(
        isEn
          ? `Refreshed models.dev (${res.modelCount} models).`
          : `已刷新 models.dev 目录（${res.modelCount} 个模型）。`,
      );
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplySuggestions = async () => {
    const chosen = suggestions.filter((s) => selectedIds[s.profileId]).map((s) => s.profileId);
    if (chosen.length === 0) return;
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.applyCatalogSuggestions({ profileIds: chosen });
      await reloadCatalogData();
      await reloadCatalog?.();
      report?.(
        isEn
          ? `Applied non-destructive metadata to ${res.appliedCount} profile(s).`
          : `已安全补全 ${res.appliedCount} 个模型的缺失元数据（未覆盖手填字段）。`,
      );
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveVision = async () => {
    if (vision.enabled && !vision.modelId.trim()) {
      setVisionError(
        isEn
          ? 'Select or enter a vision-capable model ID before enabling Vision Bridge.'
          : '启用视觉桥前请先选择或填写支持视觉的模型 ID。',
      );
      return;
    }
    setVisionError(null);
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.saveVision({
        config: { ...vision, modelId: vision.modelId.trim() },
      });
      setVision(res.config);
      report?.(isEn ? 'Vision Bridge settings saved.' : '视觉桥配置已保存。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingSection
        title={isEn ? 'models.dev Model Catalog' : 'models.dev 模型目录'}
        description={
          isEn
            ? 'Sync context window, pricing, and vision capability metadata without overwriting your manual fields.'
            : '从 models.dev 同步上下文窗口、价格与视觉能力元数据，仅安全补全缺失项，不覆盖手动配置。'
        }
        actions={
          <Button
            size="sm"
            variant="outline"
            disabled={hostDown || busy}
            onClick={() => void handleRefreshCatalog()}
          >
            {isEn ? 'Refresh Now' : '刷新远端目录'}
          </Button>
        }
      >
        <div className="kpbl-setting-body">
          {catalogStatus ? (
            <p className="kpbl-settings-hint">
              {isEn
                ? `Source: ${catalogStatus.source} · ${catalogStatus.providerCount} providers · ${catalogStatus.modelCount} models · ${catalogStatus.suggestionsCount} metadata suggestions`
                : `来源：${catalogStatus.source} · ${catalogStatus.providerCount} 家厂商 · ${catalogStatus.modelCount} 个模型 · ${catalogStatus.suggestionsCount} 条待补全建议`}
            </p>
          ) : (
            <p className="kpbl-settings-hint">
              {isEn ? 'Loading catalog status…' : '正在加载模型目录状态…'}
            </p>
          )}
          {suggestions.length > 0 ? (
            <div className="kpbl-pool-group" data-testid="catalog-suggestions-list">
              {suggestions.map((item) => (
                <label key={item.profileId} className="kpbl-check-row">
                  <input
                    type="checkbox"
                    checked={selectedIds[item.profileId] === true}
                    onChange={(e) =>
                      setSelectedIds((prev) => ({ ...prev, [item.profileId]: e.target.checked }))
                    }
                  />
                  <span>
                    <strong>{item.profileId}</strong> → <code>{item.summary}</code>
                  </span>
                </label>
              ))}
              <div className="kpbl-settings-actions">
                <Button
                  size="sm"
                  variant="solid"
                  disabled={hostDown || busy}
                  onClick={() => void handleApplySuggestions()}
                >
                  {isEn ? 'Apply Selected Suggestions' : '一键应用选定补全'}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </SettingSection>

      <SettingSection
        title={isEn ? 'Vision Bridge' : 'Vision Bridge 视觉桥'}
        description={
          isEn
            ? 'Automatically transcribe images for text-only models using a configured vision model (with SHA-256 LRU cache).'
            : '为不支持视觉的纯文本模型前置转述图片内容（内置 SHA-256 哈希缓存），结果继续受隐私脱敏保护。'
        }
        actions={
          <Badge tone={vision.enabled ? 'success' : 'neutral'}>
            {vision.enabled ? (isEn ? 'Active' : '已启用') : isEn ? 'Off' : '已关闭'}
          </Badge>
        }
      >
        <SettingRow
          title={isEn ? 'Enable Vision Bridge' : '启用视觉桥'}
          description={
            isEn
              ? 'Intercept images sent to text-only models and replace them with structured descriptions.'
              : '当目标模型不支持多模态图片时，自动调用视觉模型生成文字描述。'
          }
          control={
            <Switch
              aria-label={isEn ? 'Enable Vision Bridge' : '启用视觉桥'}
              checked={vision.enabled}
              disabled={hostDown}
              onCheckedChange={(checked) => {
                setVision((v) => ({ ...v, enabled: checked }));
                if (!checked) setVisionError(null);
              }}
            />
          }
        />

        <div className="kpbl-setting-body">
          <div className="kpbl-form-grid-2">
            {visionSelectOptions.length > 0 ? (
              <div className="kpbl-field">
                <span className="kpbl-field-label">{isEn ? 'Vision Model' : '视觉转述模型'}</span>
                <Select
                  aria-label={isEn ? 'Vision Model' : '视觉转述模型'}
                  value={vision.modelId || undefined}
                  disabled={hostDown}
                  options={visionSelectOptions}
                  placeholder={isEn ? 'Select a vision model' : '选择支持视觉的模型'}
                  onValueChange={(next) => {
                    setVision((v) => ({ ...v, modelId: next }));
                    setVisionError(null);
                  }}
                />
                <p className="kpbl-field-hint">
                  {isEn
                    ? 'Only enabled profiles marked with vision capability are listed.'
                    : '仅列出当前已启用且具备视觉能力的模型配置。'}
                </p>
              </div>
            ) : (
              <TextField
                label={isEn ? 'Vision Model Profile ID' : '视觉转述模型 Profile ID'}
                mono
                value={vision.modelId}
                disabled={hostDown}
                onValueChange={(next) => {
                  setVision((v) => ({ ...v, modelId: next }));
                  setVisionError(null);
                }}
                placeholder="claude-sonnet-4-5 / gpt-4.1"
              />
            )}

            <TextField
              label={isEn ? 'Max Concurrency' : '最大并发转述数'}
              type="number"
              min={1}
              max={8}
              value={String(vision.concurrency ?? 2)}
              disabled={hostDown}
              onValueChange={(next) => {
                const parsed = Number.parseInt(next, 10);
                setVision((v) => ({
                  ...v,
                  concurrency: Number.isFinite(parsed) ? Math.min(8, Math.max(1, parsed)) : 2,
                }));
              }}
              description={
                isEn ? 'Between 1 and 8 concurrent images.' : '同时转述的图片上限（1–8）。'
              }
            />
          </div>

          {visionError ? <p className="kpbl-settings-error">{visionError}</p> : null}

          <div className="kpbl-settings-actions">
            <Button
              variant="solid"
              disabled={hostDown || busy}
              onClick={() => void handleSaveVision()}
            >
              {isEn ? 'Save Vision Bridge' : '保存视觉桥配置'}
            </Button>
          </div>
        </div>
      </SettingSection>
    </>
  );
}
