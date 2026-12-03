import { useCallback, useEffect, useState } from 'react';
import {
  Badge,
  Button,
  EmptyState,
  MiddleTruncate,
  SettingRow,
  SettingSection,
  Switch,
} from '../../ui/index.js';
import {
  type PluginSummaryView,
  type PluginsCatalog,
  withSettingsWatchdog,
} from './settings-helpers.js';

/** `PluginsPage` 入参契约：展示 4 层声明式插件包、安全剥离预警、项目 SHA-256 批准与启停控制。 */
export interface PluginsPageProps {
  readonly active?: boolean;
  readonly workspaceId?: string;
  readonly hostDown?: boolean;
  readonly report?: (message: string) => void;
  readonly initialPlugins?: PluginsCatalog;
}

function provenanceOriginLabel(plugin: PluginSummaryView): string {
  return plugin.provenance.origin === 'agents' ? '开放 .agents' : 'Kapibala';
}

function approvalBadge(plugin: PluginSummaryView): {
  readonly label: string;
  readonly tone: 'success' | 'warning' | 'neutral';
} {
  if (!plugin.enabled) return { label: '已停用', tone: 'neutral' };
  if (plugin.provenance.scope === 'global') return { label: '全局生效', tone: 'success' };
  if (plugin.approved) return { label: '已批准', tone: 'success' };
  return { label: '待批准', tone: 'warning' };
}

/** 壳内设置中心「插件包」独立设置页。 */
export function PluginsPage({
  active = true,
  workspaceId,
  hostDown = false,
  report,
  initialPlugins,
}: PluginsPageProps) {
  const [snapshot, setSnapshot] = useState<PluginsCatalog | undefined>(initialPlugins);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadPlugins = useCallback(() => {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    void withSettingsWatchdog(
      window.kapibala.resources.readPlugins(workspaceId),
      '读取插件包清单超时',
    )
      .then(setSnapshot)
      .catch((err: unknown) => report?.(err instanceof Error ? err.message : '读取插件包失败。'));
  }, [hostDown, report, workspaceId]);

  useEffect(() => {
    if (active) loadPlugins();
  }, [active, loadPlugins]);

  function runPluginAction(action: (wsId: string) => Promise<PluginsCatalog>): void {
    if (!workspaceId || busy || hostDown) return;
    setBusy(true);
    setError('');
    void withSettingsWatchdog(action(workspaceId), '插件操作超时')
      .then(setSnapshot)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : '插件操作失败。';
        setError(msg);
        report?.(msg);
      })
      .finally(() => setBusy(false));
  }

  const plugins = snapshot?.summaries ?? [];
  const diagnostics = snapshot?.diagnostics ?? [];

  return (
    <div className="kpbl-settings-stack">
      {!workspaceId ? (
        <EmptyState
          icon="package"
          title="暂无可用工作区上下文"
          description="请先打开默认空间或受信项目工作区以扫描声明式插件包。"
        />
      ) : null}

      {error ? (
        <div role="alert" className="kpbl-settings-banner" data-tone="danger">
          <span>{error}</span>
        </div>
      ) : null}

      <SettingSection
        title="声明式插件包（Plugins）"
        description="按 4 层优先级扫描 `.kapibala/plugins`、`.agents/plugins`、`~/.kapibala/plugins` 与 `~/.agents/plugins`。插件仅可贡献技能、自定义代理与 MCP 声明，原生可执行字段会被自动剥离。"
        beforeRows={
          snapshot && !snapshot.projectTrusted && workspaceId ? (
            <output className="kpbl-settings-banner" data-tone="warning">
              <span>
                当前项目尚未被信任：已自动忽略项目级 `.kapibala/plugins` 与 `.agents/plugins`。
              </span>
            </output>
          ) : null
        }
      >
        {plugins.length === 0 ? (
          <EmptyState
            icon="package"
            title="未发现任何声明式插件包。"
            description="将插件包置于 `~/.kapibala/plugins/<id>/plugin.json`、`~/.agents/plugins/` 或受信项目的 `.kapibala/plugins/` / `.agents/plugins/` 即可自动发现。"
          />
        ) : (
          plugins.map((plugin) => {
            const status = approvalBadge(plugin);
            const scope: 'project' | 'global' =
              plugin.provenance.scope === 'project' ? 'project' : 'global';
            const needProjectApprove = scope === 'project' && !plugin.approved;
            return (
              <SettingRow
                key={`${scope}:${plugin.provenance.origin}:${plugin.id}`}
                title={
                  <span className="kpbl-row-title-line">
                    <span>{plugin.name}</span>
                    {plugin.version ? <Badge outline>{`v${plugin.version}`}</Badge> : null}
                    <Badge outline>{scope === 'project' ? '项目级' : '全局'}</Badge>
                    <Badge tone="info">{provenanceOriginLabel(plugin)}</Badge>
                    <Badge tone={status.tone}>{status.label}</Badge>
                  </span>
                }
                description={
                  <span className="kpbl-row-subline">
                    <span>{plugin.description || plugin.id}</span>
                    <span>
                      {` · Skills ${plugin.skillCount} · Agents ${plugin.agentCount} · MCP ${plugin.mcpCount}`}
                    </span>
                  </span>
                }
                control={
                  <>
                    {needProjectApprove ? (
                      <Button
                        variant="outline"
                        size="xs"
                        aria-label={`批准插件 ${plugin.id}`}
                        disabled={busy || hostDown || !snapshot?.projectTrusted}
                        onClick={() =>
                          runPluginAction((wsId) =>
                            window.kapibala.resources.approveProjectPlugin({
                              workspaceId: wsId,
                              pluginId: plugin.id,
                              expectedSha256: plugin.digest,
                            }),
                          )
                        }
                      >
                        批准摘要
                      </Button>
                    ) : null}
                    <Switch
                      size="sm"
                      checked={plugin.enabled}
                      disabled={busy || hostDown}
                      aria-label={`启用插件 ${plugin.id}`}
                      onCheckedChange={(checked) =>
                        runPluginAction((wsId) =>
                          window.kapibala.resources.togglePlugin({
                            workspaceId: wsId,
                            pluginId: plugin.id,
                            scope,
                            enabled: checked,
                          }),
                        )
                      }
                    />
                  </>
                }
              >
                {plugin.strippedExecutableFields.length > 0 || scope === 'project' ? (
                  <div className="kpbl-dialog-stack">
                    {plugin.strippedExecutableFields.length > 0 ? (
                      <p className="kpbl-field-hint">
                        {`安全隔离：已忽略可执行字段 (${plugin.strippedExecutableFields.join(', ')})`}
                      </p>
                    ) : null}
                    <MiddleTruncate mono maxChars={56} text={`SHA-256: ${plugin.digest}`} />
                  </div>
                ) : null}
              </SettingRow>
            );
          })
        )}

        {diagnostics.map((diag) => (
          <SettingRow
            key={`${diag.code}:${diag.pluginId ?? ''}:${diag.message}`}
            title={`[${diag.code}] ${diag.pluginId ? `${diag.pluginId}: ` : ''}${diag.message}`}
            description={`级别: ${diag.severity}`}
          />
        ))}
      </SettingSection>
    </div>
  );
}
