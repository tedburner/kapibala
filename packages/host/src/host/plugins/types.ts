import type { ResourceProvenance } from '@kiturone/kapibala';
import type { McpConfigDiagnostic, RawServerConfig } from '@kiturone/kapibala-mcp';

/** 声明式插件包扫描与安全解析的硬上限，防恶意包目录炸弹或符号链接越界。 */
export const PLUGIN_LIMITS = Object.freeze({
  maxManifestBytes: 1_048_576,
  maxTotalBytes: 4 * 1024 * 1024,
  maxSkills: 128,
  maxAgents: 64,
  maxMcpServers: 32,
  maxComponentPaths: 16,
  maxScanDepth: 4,
  maxAssetEntries: 4096,
  maxNameLength: 64,
});

/** 插件扫描或校验过程中产生的结构化诊断条目（不包含任何正文或凭据原文）。 */
export interface PluginDiagnostic {
  readonly severity: 'info' | 'warn' | 'error';
  readonly code: string;
  readonly pluginId?: string;
  readonly message: string;
  readonly pathDigest?: string;
}

/** 单个声明式插件包的解析事实与可用性状态。 */
export interface DiscoveredPlugin {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly author?: string;
  readonly provenance: ResourceProvenance;
  readonly bundleDir: string;
  readonly manifestPath?: string;
  readonly digest: string;
  readonly enabled: boolean;
  readonly trusted: boolean;
  readonly approved: boolean;
  readonly active: boolean;
  readonly skillRoots: readonly string[];
  readonly agentRoots: readonly string[];
  /** 包内相对路径与原字节摘要；只供宿主绑定运行期资产，禁止下发至摘要视图。 */
  readonly assetDigests: Readonly<Record<string, string>>;
  readonly skillCount: number;
  readonly agentCount: number;
  readonly mcpServers: Readonly<Record<string, RawServerConfig>>;
  readonly strippedExecutableFields: readonly string[];
  readonly diagnostics: readonly PluginDiagnostic[];
  readonly mcpDiagnostics: readonly McpConfigDiagnostic[];
}

/** 面向 CLI / 桌面设置页与 Wire 协议的脱敏插件摘要投影。 */
export interface PluginSummary {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly author?: string;
  readonly provenance: ResourceProvenance;
  readonly digest: string;
  readonly enabled: boolean;
  readonly trusted: boolean;
  readonly approved: boolean;
  readonly active: boolean;
  readonly skillCount: number;
  readonly agentCount: number;
  readonly mcpCount: number;
  readonly strippedExecutableFields: readonly string[];
  readonly diagnostics: readonly PluginDiagnostic[];
}

/** 插件目录总快照：全量发现清单、摘要视图与诊断汇总。 */
export interface PluginsSnapshot {
  readonly projectTrusted: boolean;
  readonly plugins: readonly DiscoveredPlugin[];
  readonly summaries: readonly PluginSummary[];
  readonly diagnostics: readonly PluginDiagnostic[];
}
