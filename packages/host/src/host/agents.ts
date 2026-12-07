import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRoot } from '@kiturone/kapibala';
import { discoverPluginsSnapshot } from './plugins/discovery.js';
import { detectProjectRoot } from './project-root.js';
import { type LoadSettingsOptions, type UserSettings, isProjectTrusted } from './settings.js';

/** 宿主装配代理发现环境；项目根与 cwd 分开传递，续答仍使用本次宿主的根与信任。 */
export interface CliAgentOptions extends Pick<LoadSettingsOptions, 'cwd' | 'homeDir'> {
  projectRoot?: string;
}

/**
 * 组装四层声明式代理扫描根与插件贡献根。
 *
 * 优先级（数值越小越优先）：项目 `.kapibala/agents` → 项目 `.agents/agents`
 * → 全局 `.kapibala/agents` → 全局 `.agents/agents` → 插件包。
 * 项目未信任时前两个根仍返回但 `trusted: false`，注册表只把它们标记为不可用，
 * 绝不因未信任而静默删除候选（设置页需要展示可操作诊断）。
 */
export function getCliAgentRoots(
  settings: UserSettings,
  options: CliAgentOptions = {},
): AgentRoot[] {
  // native realpath 与 normalizeProjectPath 保持同一长路径身份，避免 Windows 8.3 短名误判信任。
  const projectRoot = fs.realpathSync.native(
    options.projectRoot ?? detectProjectRoot(options.cwd ?? process.cwd()),
  );
  const homeDir = options.homeDir ?? os.homedir();
  const trusted = isProjectTrusted(settings, projectRoot);
  const pluginSnapshot = discoverPluginsSnapshot({
    homeDir,
    projectRoot,
    projectTrusted: trusted,
    disabledPlugins: settings.disabledPlugins,
  });
  const pluginAgentRoots: AgentRoot[] = [];
  for (const plugin of pluginSnapshot.plugins) {
    if (!plugin.active) continue;
    for (const rootPath of plugin.agentRoots) {
      pluginAgentRoots.push({
        path: rootPath,
        scope: plugin.provenance.scope,
        kind: 'plugin',
        priority: plugin.provenance.scope === 'project' ? 4 : 5,
        provenance: plugin.provenance,
        trusted: plugin.trusted && plugin.approved,
        ...(plugin.provenance.scope === 'project' ? { boundary: plugin.bundleDir } : {}),
      });
    }
  }
  return [
    {
      path: path.join(projectRoot, '.kapibala/agents'),
      scope: 'project',
      kind: 'native',
      provenance: { scope: 'project', origin: 'kapibala' },
      trusted,
      boundary: projectRoot,
    },
    {
      path: path.join(projectRoot, '.agents/agents'),
      scope: 'project',
      kind: 'agents',
      provenance: { scope: 'project', origin: 'agents' },
      trusted,
      boundary: projectRoot,
    },
    {
      path: path.join(homeDir, '.kapibala/agents'),
      scope: 'global',
      kind: 'native',
      provenance: { scope: 'global', origin: 'kapibala' },
      trusted: true,
    },
    {
      path: path.join(homeDir, '.agents/agents'),
      scope: 'global',
      kind: 'agents',
      provenance: { scope: 'global', origin: 'agents' },
      trusted: true,
    },
    ...pluginAgentRoots,
  ];
}
