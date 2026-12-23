import { useCallback, useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button } from '../../ui/index.js';
import type { SettingsCatalog } from './settings-helpers.js';

type PoolList = Output<'pool.list'>['pools'];
type CatalogStatus = Output<'catalog.status'>;
type CatalogSuggestionItem = Output<'catalog.suggestions'>['items'][number];
type VisionConfig = Output<'vision.get'>['config'];
type BalanceResult = Output<'pool.balance'>;

/** 多账号额度池、余额、`models.dev` 目录与视觉桥设置页 Props。 */
export interface PoolVisionPageProps {
  readonly catalog?: SettingsCatalog;
  readonly reloadCatalog?: () => Promise<void> | void;
  readonly hostDown: boolean;
  readonly report?: (message: string) => void;
}

/**
 * 模型弹性池与视觉桥设置页：
 * 1. 同 Provider 多账号/多订阅额度池增删与冷却重置；
 * 2. 一键查询当前默认模型厂商余额；
 * 3. `models.dev` 目录状态查看与手动刷新；
 * 4. 纯文本模型前置 Vision Bridge 开关与视觉模型绑定。
 */
export function PoolVisionPage({ catalog, reloadCatalog, hostDown, report }: PoolVisionPageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [pools, setPools] = useState<PoolList>([]);
  const [group, setGroup] = useState('deepseek');
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [strategy, setStrategy] = useState<'priority' | 'least_used' | 'round_robin'>('priority');
  const [balance, setBalance] = useState<BalanceResult | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus | null>(null);
  const [suggestions, setSuggestions] = useState<CatalogSuggestionItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [vision, setVision] = useState<VisionConfig>({
    enabled: false,
    modelId: '',
    concurrency: 2,
  });
  const [busy, setBusy] = useState(false);

  const reloadAll = useCallback(async () => {
    try {
      const [pRes, cRes, sRes, vRes] = await Promise.all([
        window.kapibala.v0115.listPools(),
        window.kapibala.v0115.catalogStatus(),
        window.kapibala.v0115.catalogSuggestions(),
        window.kapibala.v0115.getVision(),
      ]);
      setPools(pRes.pools);
      setCatalogStatus(cRes);
      setSuggestions(sRes.items);
      setSelectedIds(Object.fromEntries(sRes.items.map((item) => [item.profileId, true])));
      setVision(vRes.config);
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  }, [report]);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  const handleAddAccount = async () => {
    if (!apiKey.trim()) return;
    setBusy(true);
    try {
      await window.kapibala.v0115.addPoolAccount({
        providerGroup: group.trim() || 'deepseek',
        label: label.trim() || 'Backup Key',
        apiKey: apiKey.trim(),
        strategy,
      });
      setLabel('');
      setApiKey('');
      await reloadAll();
      report?.(isEn ? 'Account added to credential pool.' : '已添加账号槽位至多账号额度池。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleQueryBalance = async (forceRefresh: boolean) => {
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.queryBalance({ forceRefresh });
      setBalance(res);
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshCatalog = async () => {
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.catalogRefresh();
      setCatalogStatus(res);
      await reloadAll();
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
      await reloadAll();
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
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.saveVision({ config: vision });
      setVision(res.config);
      report?.(isEn ? 'Vision Bridge settings saved.' : '视觉桥配置已保存。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const visionProfiles = (catalog?.profiles ?? []).filter((p) => p.supportsVision);

  return (
    <div className="kpbl-settings-stack" data-testid="settings-pool-vision-page">
      <section className="kpbl-settings-section">
        <div className="kpbl-settings-section-head">
          <h3>
            {isEn ? 'Multi-Account Credential Pools & Failover' : '多账号额度池与自动故障转移'}
          </h3>
          <Button
            size="sm"
            variant="outline"
            disabled={hostDown || busy}
            onClick={() => void handleQueryBalance(true)}
          >
            {isEn ? 'Check Balance' : '查询当前厂商余额'}
          </Button>
        </div>
        {balance ? (
          <p className="kpbl-settings-hint">
            {balance.supported && balance.availableBalance !== undefined
              ? `${balance.providerFamily}: ${balance.currency ?? 'USD'} ${balance.availableBalance.toFixed(4)}${balance.cached ? ' (cached)' : ''}`
              : (balance.message ?? `${balance.providerFamily}: unsupported`)}
          </p>
        ) : null}

        <div className="kpbl-inline-form">
          <input
            className="kpbl-input"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            placeholder="deepseek / openai / anthropic"
          />
          <input
            className="kpbl-input"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={isEn ? 'Label' : '槽位备注名'}
          />
          <input
            className="kpbl-input"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="API Key"
          />
          <select
            className="kpbl-select"
            value={strategy}
            onChange={(e) => setStrategy(e.target.value as typeof strategy)}
          >
            <option value="priority">priority</option>
            <option value="least_used">least_used</option>
            <option value="round_robin">round_robin</option>
          </select>
          <Button
            variant="solid"
            disabled={hostDown || busy || !apiKey.trim()}
            onClick={() => void handleAddAccount()}
          >
            {isEn ? 'Add Slot' : '添加槽位'}
          </Button>
        </div>

        {pools.length === 0 ? (
          <p className="kpbl-settings-hint">
            {isEn
              ? 'No multi-account pools configured; using single profile keys.'
              : '尚未配置多账号池，当前使用单 Key 直通模式。'}
          </p>
        ) : (
          pools.map((pool) => (
            <div key={pool.providerGroup} className="kpbl-pool-group">
              <strong>
                {pool.providerGroup} ({pool.strategy})
              </strong>
              {pool.accounts.map((acc) => (
                <div key={acc.id} className="kpbl-pool-row">
                  <span>
                    {acc.label} · <code>{acc.maskedKey}</code> · #{acc.requestCount}
                  </span>
                  <Badge tone={acc.status === 'active' ? 'success' : 'warning'}>{acc.status}</Badge>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={hostDown || busy}
                    onClick={() => {
                      setBusy(true);
                      void window.kapibala.v0115
                        .resetPoolAccount({ providerGroup: pool.providerGroup, accountId: acc.id })
                        .then(() => reloadAll())
                        .catch((err) => report?.(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(false));
                    }}
                  >
                    {isEn ? 'Reset' : '重置状态'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={hostDown || busy}
                    onClick={() => {
                      setBusy(true);
                      void window.kapibala.v0115
                        .removePoolAccount({ providerGroup: pool.providerGroup, accountId: acc.id })
                        .then(() => reloadAll())
                        .catch((err) => report?.(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(false));
                    }}
                  >
                    {isEn ? 'Remove' : '移除'}
                  </Button>
                </div>
              ))}
            </div>
          ))
        )}
      </section>

      <section className="kpbl-settings-section">
        <div className="kpbl-settings-section-head">
          <h3>{isEn ? 'models.dev Model Catalog' : 'models.dev 模型目录刷新'}</h3>
          <Button
            size="sm"
            variant="outline"
            disabled={hostDown || busy}
            onClick={() => void handleRefreshCatalog()}
          >
            {isEn ? 'Refresh Now' : '刷新远端目录'}
          </Button>
        </div>
        {catalogStatus ? (
          <p className="kpbl-settings-hint">
            {isEn
              ? `Source: ${catalogStatus.source} · ${catalogStatus.providerCount} providers · ${catalogStatus.modelCount} models · ${catalogStatus.suggestionsCount} metadata suggestions`
              : `来源：${catalogStatus.source} · ${catalogStatus.providerCount} 家厂商 · ${catalogStatus.modelCount} 个模型 · ${catalogStatus.suggestionsCount} 条非覆盖元数据建议`}
          </p>
        ) : null}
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
      </section>

      <section className="kpbl-settings-section">
        <div className="kpbl-settings-section-head">
          <h3>
            {isEn ? 'Vision Bridge (Text-Only Models)' : 'Vision Bridge 纯文本模型前置视觉桥'}
          </h3>
          <Badge tone={vision.enabled ? 'success' : 'neutral'}>
            {vision.enabled ? (isEn ? 'Active' : '已启用') : isEn ? 'Off' : '已关闭'}
          </Badge>
        </div>
        <label className="kpbl-check-row">
          <input
            type="checkbox"
            checked={vision.enabled}
            disabled={hostDown}
            onChange={(e) => setVision((v) => ({ ...v, enabled: e.target.checked }))}
          />
          <span>
            {isEn
              ? 'Automatically describe images for text-only models'
              : '自动为不支持视觉的模型转述图片（带 SHA-256 LRU 缓存）'}
          </span>
        </label>
        <label className="kpbl-field">
          <span>{isEn ? 'Vision Model Profile ID' : '视觉转述模型 Profile ID'}</span>
          <input
            className="kpbl-input"
            list="kpbl-vision-model-options"
            value={vision.modelId}
            disabled={hostDown}
            onChange={(e) => setVision((v) => ({ ...v, modelId: e.target.value }))}
            placeholder={visionProfiles[0]?.id ?? 'claude-sonnet-4-5 / gpt-4.1'}
          />
          <datalist id="kpbl-vision-model-options">
            {visionProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </datalist>
        </label>
        <div className="kpbl-settings-actions">
          <Button
            variant="solid"
            disabled={hostDown || busy}
            onClick={() => void handleSaveVision()}
          >
            {isEn ? 'Save Vision Bridge' : '保存视觉桥配置'}
          </Button>
        </div>
      </section>
    </div>
  );
}
