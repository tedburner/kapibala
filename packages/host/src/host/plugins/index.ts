export {
  buildPluginDiscoveryRoots,
  discoverPluginsSnapshot,
  isPluginDisabled,
} from './discovery.js';
export {
  computePluginDigest,
  normalizePluginId,
  parseDeclarativePluginBundle,
  resolveContainedPluginPath,
} from './manifest.js';
export { PluginsService } from './service.js';
export type { PluginsServiceOptions } from './service.js';
export {
  PLUGIN_LIMITS,
  type DiscoveredPlugin,
  type PluginDiagnostic,
  type PluginSummary,
  type PluginsSnapshot,
} from './types.js';
