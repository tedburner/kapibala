import { useMemo } from 'react';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  EmptyState,
  Select,
  type SelectOption,
  SettingRow,
  SettingSection,
} from '../../ui/index.js';
import type { SettingsCatalog } from './settings-helpers.js';
import { useSettingMutation } from './useSettingMutation.js';

const ROUTING_ROLES = [
  {
    role: 'planning',
    labelZh: '规划角色',
    labelEn: 'Planning Role',
    descZh: '用于复杂任务拆解、架构设计与只读计划推演（/plan）。',
    descEn: 'Used for complex task breakdown, architecture design, and read-only planning (/plan).',
  },
  {
    role: 'execution',
    labelZh: '执行角色',
    labelEn: 'Execution Role',
    descZh: '用于多步工具调用、代码编辑与验证闭环。',
    descEn: 'Used for multi-step tool execution, code editing, and verification loops.',
  },
  {
    role: 'fast',
    labelZh: '快速角色',
    labelEn: 'Fast Role',
    descZh: '用于轻量问答、检索筛选与高频短任务响应。',
    descEn: 'Used for quick Q&A, lookup filtering, and high-frequency short tasks.',
  },
  {
    role: 'summary',
    labelZh: '摘要角色',
    labelEn: 'Summary Role',
    descZh: '用于长上下文压缩归并、会话标题生成与分叉摘要。',
    descEn: 'Used for long-context compaction, session titling, and branch summaries.',
  },
] as const;

const FOLLOW_DEFAULT_VALUE = '__default__';

/**
 * `RoutingPage` 入参契约（017 §6.7）：
 * 单层 `SettingSection` + `SettingRow` 管理新建本地会话的全局默认模型与四类场景角色路由。
 */
export interface RoutingPageProps {
  readonly catalog?: SettingsCatalog;
  readonly reload?: () => Promise<void>;
  readonly report?: (message: string) => void;
  readonly hostDown?: boolean;
}

/**
 * 壳内设置中心「默认模型与路由」页面（全双语支持，复用统一保存事务 Hook）。
 */
export function RoutingPage({ catalog, reload, report, hostDown = false }: RoutingPageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const mutation = useSettingMutation({ hostDown, reload, report });

  const availableOptions = useMemo<readonly SelectOption<string>[]>(
    () =>
      (catalog?.profiles ?? [])
        .filter((item) => item.scope === 'global' && item.credential.configured && !item.disabled)
        .map((item) => ({
          value: item.id,
          label: item.name,
          badge: item.providerKey,
        })),
    [catalog],
  );

  const routingOptions = useMemo<readonly SelectOption<string>[]>(
    () => [
      {
        value: FOLLOW_DEFAULT_VALUE,
        label: isEn ? 'Follow default model' : '使用默认模型',
      },
      ...availableOptions,
    ],
    [availableOptions, isEn],
  );

  if (availableOptions.length === 0) {
    return (
      <div className="kpbl-settings-stack">
        <EmptyState
          icon="shuffle"
          title={isEn ? 'No configured models available for routing' : '暂无可参与路由的已配置模型'}
          description={
            isEn
              ? 'Configure an API key and enable at least one model under Providers & Models first.'
              : '请先在「模型与服务商」分组配置至少一个服务商 API Key 并启用模型。'
          }
        />
      </div>
    );
  }

  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title={isEn ? 'Global Default Model' : '全局默认模型'}
        description={
          isEn
            ? 'Applies to newly created or reopened sessions; active sessions keep their current model.'
            : '新建或重新打开会话时生效；已打开的活跃会话保持各自当前所选模型。'
        }
        actions={
          catalog?.projectOverride ? (
            <Badge tone="warning">
              {isEn ? 'Workspace override active' : '当前工作区含项目级覆盖'}
            </Badge>
          ) : undefined
        }
      >
        <SettingRow
          title={isEn ? 'Global Default Model' : '全局默认模型'}
          description={
            catalog?.projectOverride
              ? isEn
                ? 'This workspace has .kapibala/settings.json overrides which take precedence for new sessions.'
                : '当前空间存在 .kapibala/settings.json 项目覆盖，新建会话优先读取空间内配置。'
              : isEn
                ? 'No workspace override detected; new sessions inherit this global default model.'
                : '当前空间无项目覆盖，直接沿用此处选定的全局默认模型。'
          }
          control={
            <Select
              aria-label={isEn ? 'Global Default Model' : '全局默认模型'}
              size="sm"
              value={catalog?.defaultModel}
              options={availableOptions}
              disabled={hostDown || mutation.isBusy('default')}
              onValueChange={(val) =>
                void mutation.run('default', () => window.kapibala!.settings.setDefault(val), {
                  timeout: isEn ? 'Timed out saving default model.' : '写入默认模型超时。',
                  failure: isEn ? 'Failed to update default model.' : '更新默认模型失败。',
                })
              }
            />
          }
        />
      </SettingSection>

      <SettingSection
        title={isEn ? 'Scenario Role Routing' : '场景角色路由'}
        description={
          isEn
            ? 'Bind dedicated models by reasoning role; selecting Follow default inherits the global default.'
            : '按推理职责绑定专用模型；选择「使用默认模型」时自动跟随上方全局默认配置。'
        }
      >
        {ROUTING_ROLES.map((entry) => {
          const label = isEn ? entry.labelEn : entry.labelZh;
          return (
            <SettingRow
              key={entry.role}
              title={label}
              description={isEn ? entry.descEn : entry.descZh}
              control={
                <Select
                  aria-label={label}
                  size="sm"
                  value={catalog?.routing[entry.role] ?? FOLLOW_DEFAULT_VALUE}
                  options={routingOptions}
                  disabled={hostDown || mutation.isBusy(entry.role)}
                  onValueChange={(val) =>
                    void mutation.run(
                      entry.role,
                      () =>
                        window.kapibala!.settings.setRouting({
                          role: entry.role,
                          profileId: val === FOLLOW_DEFAULT_VALUE ? undefined : val,
                        }),
                      {
                        timeout: isEn ? 'Timed out saving role routing.' : '写入角色路由超时。',
                        failure: isEn ? 'Failed to update role routing.' : '更新角色路由失败。',
                      },
                    )
                  }
                />
              }
            />
          );
        })}
      </SettingSection>
    </div>
  );
}
