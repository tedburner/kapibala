import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  SecretField,
  Select,
  type SelectOption,
  SettingSection,
  TextField,
} from '../../ui/index.js';
import { VisionCatalogSections } from './VisionCatalogSections.js';
import type { SettingsCatalog } from './settings-helpers.js';

type PoolList = Output<'pool.list'>['pools'];
type PoolStrategy = 'priority' | 'least_used' | 'round_robin';
type BalanceResult = Output<'pool.balance'>;

/** 多账号额度池、余额、`models.dev` 目录与视觉桥设置页 Props。 */
export interface PoolVisionPageProps {
  readonly catalog?: SettingsCatalog;
  readonly reloadCatalog?: () => Promise<void> | void;
  readonly hostDown: boolean;
  readonly report?: (message: string) => void;
}

const PROVIDER_GROUP_SUGGESTIONS = ['deepseek', 'openai', 'anthropic', 'openrouter', 'moonshot'];

function formatStrategyLabel(strategy: PoolStrategy, isEn: boolean): string {
  switch (strategy) {
    case 'priority':
      return isEn ? 'Priority' : '优先级';
    case 'least_used':
      return isEn ? 'Least Used' : '最少使用';
    case 'round_robin':
      return isEn ? 'Round Robin' : '轮询';
  }
}

function formatStrategyDescription(strategy: PoolStrategy, isEn: boolean): string {
  switch (strategy) {
    case 'priority':
      return isEn
        ? 'Always prefer the highest-priority healthy slot; fail over on rate-limit or exhaustion.'
        : '优先使用靠前的健康槽位，仅在限流或耗尽时自动切换到备用槽位。';
    case 'least_used':
      return isEn
        ? 'Distribute requests to the healthy slot with the fewest requests so far.'
        : '优先选择当前累计请求次数最少的健康槽位，均衡消耗各账号额度。';
    case 'round_robin':
      return isEn
        ? 'Rotate sequentially across all healthy slots on every request.'
        : '按顺序在所有健康槽位间轮流分配每次请求。';
  }
}

/**
 * 模型弹性池与视觉桥设置页：
 * 整合多账号额度池增删与余额查询，以及独立的 `models.dev` 目录刷新与 Vision Bridge 分区。
 */
export function PoolVisionPage({ catalog, reloadCatalog, hostDown, report }: PoolVisionPageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [pools, setPools] = useState<PoolList>([]);
  const [group, setGroup] = useState('deepseek');
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [strategy, setStrategy] = useState<PoolStrategy>('priority');
  const [strategyTouched, setStrategyTouched] = useState(false);
  const [balance, setBalance] = useState<BalanceResult | null>(null);
  const [busy, setBusy] = useState(false);

  const reloadPools = useCallback(async () => {
    try {
      const pRes = await window.kapibala.v0115.listPools();
      setPools(pRes.pools);
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  }, [report]);

  useEffect(() => {
    void reloadPools();
  }, [reloadPools]);

  const normalizedGroup = group.trim() || 'deepseek';
  const existingPoolForGroup = useMemo(
    () => pools.find((item) => item.providerGroup === normalizedGroup),
    [pools, normalizedGroup],
  );

  useEffect(() => {
    if (existingPoolForGroup && !strategyTouched) {
      setStrategy(existingPoolForGroup.strategy);
    }
  }, [existingPoolForGroup, strategyTouched]);

  const strategyOptions: readonly SelectOption<PoolStrategy>[] = useMemo(
    () => [
      { value: 'priority', label: formatStrategyLabel('priority', isEn) },
      { value: 'least_used', label: formatStrategyLabel('least_used', isEn) },
      { value: 'round_robin', label: formatStrategyLabel('round_robin', isEn) },
    ],
    [isEn],
  );

  const handleAddAccount = async () => {
    if (!apiKey.trim()) return;
    setBusy(true);
    try {
      // 已有池且用户未主动修改策略时省略 strategy，防止把已有轮询/最少使用策略意外重置为 priority。
      const shouldSendStrategy = !existingPoolForGroup || strategyTouched;
      await window.kapibala.v0115.addPoolAccount({
        providerGroup: normalizedGroup,
        label: label.trim() || 'Backup Key',
        apiKey: apiKey.trim(),
        ...(shouldSendStrategy ? { strategy } : {}),
      });
      setLabel('');
      setApiKey('');
      setStrategyTouched(false);
      await reloadPools();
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

  return (
    <div className="kpbl-settings-stack" data-testid="settings-pool-vision-page">
      <SettingSection
        title={isEn ? 'Multi-Account Credential Pools' : '多账号额度池与自动故障转移'}
        description={
          isEn
            ? 'Configure multiple API keys per provider group for automatic failover and quota balancing.'
            : '为同一厂商配置多个 API Key 槽位，支持限流自动切换、冷却恢复与多账号额度均衡。'
        }
        actions={
          <Button
            size="sm"
            variant="outline"
            disabled={hostDown || busy}
            onClick={() => void handleQueryBalance(true)}
          >
            {isEn ? 'Check Balance' : '查询当前厂商余额'}
          </Button>
        }
      >
        {balance ? (
          <div className="kpbl-setting-body">
            <p className="kpbl-settings-hint">
              {balance.supported && balance.availableBalance !== undefined
                ? `${balance.providerFamily}: ${balance.currency ?? 'USD'} ${balance.availableBalance.toFixed(4)}${balance.cached ? (isEn ? ' (cached)' : '（缓存）') : ''}`
                : (balance.message ?? `${balance.providerFamily}: unsupported`)}
            </p>
          </div>
        ) : null}

        <div className="kpbl-setting-body">
          <div className="kpbl-form-grid-2">
            <TextField
              label={isEn ? 'Provider Group' : '厂商分组'}
              mono
              list="kpbl-pool-group-options"
              value={group}
              disabled={hostDown || busy}
              onValueChange={(next) => {
                setGroup(next);
                setStrategyTouched(false);
              }}
              placeholder="deepseek / openai / anthropic"
            />
            <datalist id="kpbl-pool-group-options">
              {PROVIDER_GROUP_SUGGESTIONS.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>

            <TextField
              label={isEn ? 'Slot Label' : '槽位备注名'}
              value={label}
              disabled={hostDown || busy}
              onValueChange={setLabel}
              placeholder={isEn ? 'e.g. Backup Key' : '例如：主账号 / 备用 Key'}
            />

            <SecretField
              label={isEn ? 'API Key' : '账号 API Key'}
              value={apiKey}
              disabled={hostDown || busy}
              onValueChange={setApiKey}
              placeholder="sk-..."
            />

            <div className="kpbl-field">
              <span className="kpbl-field-label">{isEn ? 'Routing Strategy' : '调度策略'}</span>
              <Select
                aria-label={isEn ? 'Routing Strategy' : '调度策略'}
                value={strategy}
                disabled={hostDown || busy}
                options={strategyOptions}
                onValueChange={(next) => {
                  setStrategy(next);
                  setStrategyTouched(true);
                }}
              />
              <p className="kpbl-field-hint">{formatStrategyDescription(strategy, isEn)}</p>
            </div>
          </div>

          <div className="kpbl-settings-actions">
            <Button
              variant="solid"
              disabled={hostDown || busy || !apiKey.trim()}
              onClick={() => void handleAddAccount()}
            >
              {isEn ? 'Add Slot' : '添加账号槽位'}
            </Button>
          </div>
        </div>

        <div className="kpbl-setting-body">
          {pools.length === 0 ? (
            <p className="kpbl-settings-hint">
              {isEn
                ? 'No multi-account pools configured; using single profile keys.'
                : '尚未配置多账号池，当前使用单 Key 直通模式。'}
            </p>
          ) : (
            pools.map((pool) => (
              <div key={pool.providerGroup} className="kpbl-pool-group">
                <div className="kpbl-pool-group-head">
                  <strong>{pool.providerGroup}</strong>
                  <Badge tone="neutral">{formatStrategyLabel(pool.strategy, isEn)}</Badge>
                </div>
                {pool.accounts.map((acc) => (
                  <div key={acc.id} className="kpbl-pool-row">
                    <div className="kpbl-pool-row-main">
                      <strong>{acc.label}</strong>
                      <code>{acc.maskedKey}</code>
                      <span className="kpbl-settings-hint">
                        {isEn ? `${acc.requestCount} reqs` : `已请求 ${acc.requestCount} 次`}
                      </span>
                    </div>
                    <div className="kpbl-pool-row-actions">
                      <Badge tone={acc.status === 'active' ? 'success' : 'warning'}>
                        {acc.status}
                      </Badge>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={hostDown || busy}
                        onClick={() => {
                          setBusy(true);
                          void window.kapibala.v0115
                            .resetPoolAccount({
                              providerGroup: pool.providerGroup,
                              accountId: acc.id,
                            })
                            .then(() => reloadPools())
                            .catch((err) =>
                              report?.(err instanceof Error ? err.message : String(err)),
                            )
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
                            .removePoolAccount({
                              providerGroup: pool.providerGroup,
                              accountId: acc.id,
                            })
                            .then(() => reloadPools())
                            .catch((err) =>
                              report?.(err instanceof Error ? err.message : String(err)),
                            )
                            .finally(() => setBusy(false));
                        }}
                      >
                        {isEn ? 'Remove' : '移除'}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      </SettingSection>

      <VisionCatalogSections
        catalog={catalog}
        reloadCatalog={reloadCatalog}
        hostDown={hostDown}
        report={report}
      />
    </div>
  );
}
