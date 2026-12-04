import { type EventLogger, digestLogPath } from '@kiturone/kapibala';
import { TrustDigestsStore, normalizeTrustProjectRoot } from '../resource/trust-digests.js';
import { loadSettings, mutateGlobalSettings } from '../settings.js';
import { discoverPluginsSnapshot } from './discovery.js';
import type { PluginsSnapshot } from './types.js';

/** 声明式插件治理服务配置。 */
export interface PluginsServiceOptions {
  readonly homeDir?: string;
  readonly projectRoot?: string;
  readonly projectTrusted?: boolean;
  readonly eventLogger?: EventLogger;
  readonly sessionId?: string;
}

/**
 * 声明式插件治理服务：统一提供插件列表发现、逐插件 SHA-256 摘要批准/撤销与启停切换，
 * 并将可疑可执行字段剥离及所有批准决策实时写入 `host.plugin` 运行与强制审计通道。
 */
export class PluginsService {
  private readonly homeDir?: string;
  private readonly projectRoot?: string;
  private readonly projectTrusted?: boolean;
  private readonly eventLogger?: EventLogger;
  private readonly sessionId: string;

  constructor(options: PluginsServiceOptions = {}) {
    this.homeDir = options.homeDir;
    this.projectRoot = options.projectRoot;
    this.projectTrusted = options.projectTrusted;
    this.eventLogger = options.eventLogger;
    this.sessionId = options.sessionId ?? 'host';
  }

  /** 读取当前工作区四层声明式插件完整快照（含逐插件摘要批准状态与剥离审计）。 */
  getSnapshot(): PluginsSnapshot {
    const loaded = loadSettings({
      homeDir: this.homeDir,
      cwd: this.projectRoot,
      includeProject: this.projectTrusted !== false,
    });
    const canonicalProject = this.projectRoot
      ? normalizeTrustProjectRoot(this.projectRoot)
      : undefined;
    const trusted =
      this.projectTrusted ??
      Boolean(
        canonicalProject &&
          (loaded.settings.trustedProjects ?? []).some(
            (p) => normalizeTrustProjectRoot(p) === canonicalProject,
          ),
      );
    const snapshot = discoverPluginsSnapshot({
      homeDir: this.homeDir,
      projectRoot: canonicalProject,
      projectTrusted: trusted,
      disabledPlugins: loaded.settings.disabledPlugins,
    });

    void this.eventLogger
      ?.record({
        level: 'debug',
        domain: 'host.plugin',
        event: 'plugin.snapshot_loaded',
        sessionId: this.sessionId,
        fields: {
          count: snapshot.plugins.length,
          ...(canonicalProject ? { pathDigest: digestLogPath(canonicalProject) } : {}),
        },
      })
      .catch(() => {});

    for (const plugin of snapshot.plugins) {
      if (plugin.diagnostics.some(({ code }) => code === 'PLUGIN_ASSET_REJECTED')) {
        void this.eventLogger
          ?.recordAudit({
            level: 'warn',
            domain: 'host.plugin',
            event: 'plugin.asset_blocked',
            sessionId: this.sessionId,
            fields: {
              pluginId: plugin.id,
              resourceScope: plugin.provenance.scope,
              resourceOrigin: plugin.provenance.origin,
              resourceId: plugin.id,
            },
          })
          .catch(() => {});
      }
      if (plugin.strippedExecutableFields.length > 0) {
        void this.eventLogger
          ?.recordAudit({
            level: 'warn',
            domain: 'host.plugin',
            event: 'plugin.executable_stripped',
            sessionId: this.sessionId,
            fields: {
              pluginId: plugin.id,
              resourceScope: plugin.provenance.scope,
              resourceOrigin: plugin.provenance.origin,
              resourceId: plugin.id,
              count: plugin.strippedExecutableFields.length,
            },
          })
          .catch(() => {});
      }
    }

    return snapshot;
  }

  /** 逐插件批准当前项目级声明式插件 SHA-256 摘要（必须先信任项目）。 */
  approveProjectPlugin(pluginId: string, expectedSha256?: string): PluginsSnapshot {
    if (!this.projectRoot) {
      throw new Error('PLUGIN_PROJECT_REQUIRED: 缺少工作区根目录');
    }
    const snapshot = this.getSnapshot();
    if (!snapshot.projectTrusted) {
      throw new Error('PLUGIN_PROJECT_UNTRUSTED: 请先永久信任项目后再批准项目插件');
    }
    const target = snapshot.plugins.find(
      (item) => item.provenance.scope === 'project' && item.id === pluginId.toLowerCase(),
    );
    if (!target || !target.digest) {
      throw new Error(`PLUGIN_NOT_FOUND: 未找到可批准的项目插件 '${pluginId}'`);
    }
    if (expectedSha256 && target.digest.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error('PLUGIN_DIGEST_CHANGED: 插件内容已发生变化，请刷新后再确认批准');
    }
    const store = new TrustDigestsStore({ homeDir: this.homeDir });
    store.approve(this.projectRoot, 'plugin', target.digest, target.id);
    void this.eventLogger
      ?.recordAudit({
        level: 'info',
        domain: 'host.plugin',
        event: 'plugin.digest_approved',
        sessionId: this.sessionId,
        fields: {
          pluginId: target.id,
          pluginDigest: target.digest.slice(0, 16),
          resourceScope: 'project',
          resourceOrigin: 'plugin',
          resourceId: target.id,
          decision: 'allow',
        },
      })
      .catch(() => {});
    return this.getSnapshot();
  }

  /** 撤销指定项目级声明式插件的 SHA-256 摘要批准。 */
  revokeProjectPlugin(pluginId: string): PluginsSnapshot {
    if (!this.projectRoot) {
      throw new Error('PLUGIN_PROJECT_REQUIRED: 缺少工作区根目录');
    }
    const normalizedId = pluginId.trim().toLowerCase();
    const store = new TrustDigestsStore({ homeDir: this.homeDir });
    const removed = store.revoke(this.projectRoot, 'plugin', normalizedId);
    if (removed) {
      void this.eventLogger
        ?.recordAudit({
          level: 'info',
          domain: 'host.plugin',
          event: 'plugin.digest_revoked',
          sessionId: this.sessionId,
          fields: {
            pluginId: normalizedId,
            resourceScope: 'project',
            resourceOrigin: 'plugin',
            resourceId: normalizedId,
            decision: 'deny',
          },
        })
        .catch(() => {});
    }
    return this.getSnapshot();
  }

  /** 按 `(scope, pluginId)` 切换声明式插件启用状态并写入全局配置 `disabledPlugins`。 */
  togglePlugin(pluginId: string, scope: 'project' | 'global', enabled: boolean): PluginsSnapshot {
    const normalizedId = pluginId.trim().toLowerCase();
    const scopedKey = `${scope}:${normalizedId}`;
    mutateGlobalSettings(
      (draft) => {
        const set = new Set(draft.disabledPlugins ?? []);
        if (enabled) {
          set.delete(scopedKey);
          set.delete(normalizedId);
        } else {
          set.add(scopedKey);
        }
        draft.disabledPlugins = set.size > 0 ? [...set] : undefined;
      },
      { homeDir: this.homeDir },
    );
    void this.eventLogger
      ?.record({
        level: 'info',
        domain: 'host.plugin',
        event: 'plugin.toggled',
        sessionId: this.sessionId,
        fields: {
          pluginId: normalizedId,
          resourceScope: scope,
          status: enabled ? 'enabled' : 'disabled',
        },
      })
      .catch(() => {});
    return this.getSnapshot();
  }
}
