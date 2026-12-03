import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digestLogPath } from '@kiturone/kapibala';
import type { ResourceProvenance } from '@kiturone/kapibala';
import {
  type McpConfigDiagnostic,
  type RawServerConfig,
  validateAndNormalizeServerConfig,
  validateServerName,
} from '@kiturone/kapibala-mcp';
import { TrustDigestsStore, normalizeTrustProjectRoot } from '../resource/trust-digests.js';
import {
  computePluginDigest,
  parseDeclarativePluginBundle,
  resolveContainedPluginPath,
} from './manifest.js';
import {
  type DiscoveredPlugin,
  PLUGIN_LIMITS,
  type PluginDiagnostic,
  type PluginSummary,
  type PluginsSnapshot,
} from './types.js';

interface PluginRootSpec {
  readonly dir: string;
  readonly scope: 'project' | 'global';
  readonly origin: 'kapibala' | 'agents';
  readonly boundary?: string;
}

function isInsideDirectory(rootReal: string, candidateReal: string): boolean {
  const left = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const right = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const rel = path.relative(left, right);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function countImmediateAssetFiles(rootDir: string, mode: 'skills' | 'agents', cap: number): number {
  let count = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > PLUGIN_LIMITS.maxScanDepth) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (mode === 'skills' && entry.isFile() && entry.name === 'SKILL.md') {
        count += 1;
        if (count > cap) return count;
      } else if (
        mode === 'agents' &&
        entry.isFile() &&
        (entry.name.endsWith('.md') || entry.name === 'AGENT.md')
      ) {
        count += 1;
        if (count > cap) return count;
      } else if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
        stack.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return count;
}

/** 构造四层声明式插件发现根：项目自有 → 项目 `.agents` → 全局自有 → 全局 `.agents`。 */
export function buildPluginDiscoveryRoots(options: {
  readonly homeDir?: string;
  readonly projectRoot?: string;
}): readonly PluginRootSpec[] {
  const home = options.homeDir ?? os.homedir();
  const roots: PluginRootSpec[] = [];
  if (options.projectRoot) {
    const canonicalProject = normalizeTrustProjectRoot(options.projectRoot);
    roots.push(
      {
        dir: path.join(canonicalProject, '.kapibala', 'plugins'),
        scope: 'project',
        origin: 'kapibala',
        boundary: canonicalProject,
      },
      {
        dir: path.join(canonicalProject, '.agents', 'plugins'),
        scope: 'project',
        origin: 'agents',
        boundary: canonicalProject,
      },
    );
  }
  roots.push(
    { dir: path.join(home, '.kapibala', 'plugins'), scope: 'global', origin: 'kapibala' },
    { dir: path.join(home, '.agents', 'plugins'), scope: 'global', origin: 'agents' },
  );
  return roots;
}

/** 判定某个 `(scope, pluginId)` 是否在用户禁用列表中（支持 `scope:id` 精确匹配与裸 `id` 兼容匹配）。 */
export function isPluginDisabled(
  disabledList: readonly string[] | undefined,
  scope: 'project' | 'global',
  pluginId: string,
): boolean {
  if (!disabledList || disabledList.length === 0) return false;
  const scopedKey = `${scope}:${pluginId}`;
  return disabledList.includes(scopedKey) || disabledList.includes(pluginId);
}

/** 扫描并解析四层声明式插件目录，严格执行项目信任门禁、逐插件摘要确认与越界拦截。 */
export function discoverPluginsSnapshot(options: {
  readonly homeDir?: string;
  readonly projectRoot?: string;
  readonly projectTrusted: boolean;
  readonly disabledPlugins?: readonly string[];
}): PluginsSnapshot {
  const home = options.homeDir ?? os.homedir();
  const canonicalProject = options.projectRoot
    ? normalizeTrustProjectRoot(options.projectRoot)
    : undefined;
  const roots = buildPluginDiscoveryRoots({ homeDir: home, projectRoot: canonicalProject });
  const digestsStore = new TrustDigestsStore({ homeDir: home });
  const plugins: DiscoveredPlugin[] = [];
  const diagnostics: PluginDiagnostic[] = [];
  const seenIds = new Set<string>();

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    let rootLstat: fs.Stats;
    let rootReal: string;
    try {
      rootLstat = fs.lstatSync(root.dir);
      if (root.scope === 'project' && rootLstat.isSymbolicLink()) {
        diagnostics.push({
          severity: 'warn',
          code: 'PLUGIN_SYMLINK_REJECTED',
          message: '已拒绝项目插件根符号链接',
          pathDigest: digestLogPath(root.dir),
        });
        continue;
      }
      if (!rootLstat.isDirectory()) continue;
      rootReal = fs.realpathSync.native(root.dir);
      if (root.boundary && !isInsideDirectory(root.boundary, rootReal)) {
        diagnostics.push({
          severity: 'warn',
          code: 'PLUGIN_PATH_OUTSIDE_ROOT',
          message: '插件目录物理路径越出项目边界，已跳过',
          pathDigest: digestLogPath(root.dir),
        });
        continue;
      }
    } catch {
      continue;
    }

    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(rootReal, { withFileTypes: true });
    } catch {
      continue;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirEntries) {
      if (entry.name.startsWith('.')) continue;
      const bundleCandidate = path.join(rootReal, entry.name);
      let bundleStat: fs.Stats;
      let bundleReal: string;
      try {
        bundleStat = fs.lstatSync(bundleCandidate);
        if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
          if (bundleStat.isSymbolicLink()) {
            diagnostics.push({
              severity: 'warn',
              code: 'PLUGIN_SYMLINK_REJECTED',
              message: `插件包 '${entry.name}' 为符号链接，已拒绝加载`,
              pathDigest: digestLogPath(bundleCandidate),
            });
          }
          continue;
        }
        bundleReal = fs.realpathSync.native(bundleCandidate);
        if (!isInsideDirectory(rootReal, bundleReal)) continue;
      } catch {
        continue;
      }

      if (root.scope === 'project' && !options.projectTrusted) {
        const pluginId = entry.name.toLowerCase();
        const provenance: ResourceProvenance = {
          scope: 'project',
          origin: root.origin,
          resourceId: pluginId,
          sourcePath: `.${root.origin === 'agents' ? 'agents' : 'kapibala'}/plugins/${entry.name}`,
        };
        const untrustedDiag: PluginDiagnostic = {
          severity: 'info',
          code: 'PLUGIN_PROJECT_UNTRUSTED',
          pluginId,
          message: `项目尚未被永久信任：项目插件 '${entry.name}' 已发现但未激活`,
        };
        diagnostics.push(untrustedDiag);
        plugins.push({
          id: pluginId,
          name: entry.name,
          provenance,
          bundleDir: bundleReal,
          digest: '',
          enabled: !isPluginDisabled(options.disabledPlugins, 'project', pluginId),
          trusted: false,
          approved: false,
          active: false,
          skillRoots: [],
          agentRoots: [],
          mcpServers: {},
          strippedExecutableFields: [],
          diagnostics: [untrustedDiag],
          mcpDiagnostics: [],
        });
        continue;
      }

      let parsed: ReturnType<typeof parseDeclarativePluginBundle>;
      try {
        parsed = parseDeclarativePluginBundle(bundleReal, entry.name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        diagnostics.push({
          severity: 'warn',
          code: 'PLUGIN_PARSE_FAILED',
          pluginId: entry.name.toLowerCase(),
          message: `解析插件 '${entry.name}' 失败: ${message}`,
          pathDigest: digestLogPath(bundleReal),
        });
        continue;
      }
      if (!parsed) continue;
      if (parsed.bytesRead > PLUGIN_LIMITS.maxTotalBytes) {
        diagnostics.push({
          severity: 'warn',
          code: 'PLUGIN_SIZE_LIMIT',
          pluginId: parsed.id,
          message: `插件 '${parsed.id}' 清单体积超过 ${PLUGIN_LIMITS.maxTotalBytes} 字节上限`,
        });
        continue;
      }

      const pluginDiags: PluginDiagnostic[] = [...parsed.diagnostics];
      const skillRoots: string[] = [];
      let totalSkills = 0;
      for (const rel of parsed.skillSubpaths) {
        const resolved = resolveContainedPluginPath(bundleReal, rel);
        if (!resolved || !fs.statSync(resolved).isDirectory()) {
          pluginDiags.push({
            severity: 'warn',
            code: 'PLUGIN_PATH_REJECTED',
            pluginId: parsed.id,
            message: `技能子目录 '${rel}' 不存在、越界或为符号链接，已跳过`,
          });
          continue;
        }
        totalSkills += countImmediateAssetFiles(resolved, 'skills', PLUGIN_LIMITS.maxSkills);
        if (totalSkills > PLUGIN_LIMITS.maxSkills) {
          pluginDiags.push({
            severity: 'warn',
            code: 'PLUGIN_SKILLS_LIMIT',
            pluginId: parsed.id,
            message: `插件 '${parsed.id}' 技能数量超过上限 ${PLUGIN_LIMITS.maxSkills}`,
          });
          break;
        }
        skillRoots.push(resolved);
      }

      const agentRoots: string[] = [];
      let totalAgents = 0;
      for (const rel of parsed.agentSubpaths) {
        const resolved = resolveContainedPluginPath(bundleReal, rel);
        if (!resolved || !fs.statSync(resolved).isDirectory()) {
          pluginDiags.push({
            severity: 'warn',
            code: 'PLUGIN_PATH_REJECTED',
            pluginId: parsed.id,
            message: `代理子目录 '${rel}' 不存在、越界或为符号链接，已跳过`,
          });
          continue;
        }
        totalAgents += countImmediateAssetFiles(resolved, 'agents', PLUGIN_LIMITS.maxAgents);
        if (totalAgents > PLUGIN_LIMITS.maxAgents) {
          pluginDiags.push({
            severity: 'warn',
            code: 'PLUGIN_AGENTS_LIMIT',
            pluginId: parsed.id,
            message: `插件 '${parsed.id}' 自定义代理数量超过上限 ${PLUGIN_LIMITS.maxAgents}`,
          });
          break;
        }
        agentRoots.push(resolved);
      }

      const validMcpServers: Record<string, RawServerConfig> = {};
      const mcpDiagnostics: McpConfigDiagnostic[] = [];
      for (const [serverName, rawCfg] of Object.entries(parsed.mcpServers)) {
        if (Object.keys(validMcpServers).length >= PLUGIN_LIMITS.maxMcpServers) {
          mcpDiagnostics.push({
            severity: 'warning',
            code: 'PLUGIN_MCP_LIMIT',
            serverName,
            message: `插件 '${parsed.id}' MCP 服务数量超过上限 ${PLUGIN_LIMITS.maxMcpServers}`,
          });
          break;
        }
        const nameCheck = validateServerName(serverName);
        if (!nameCheck.valid) {
          mcpDiagnostics.push({
            severity: 'error',
            code: 'MCP_SERVER_NAME_INVALID',
            serverName,
            message: nameCheck.reason ?? '服务器名非法',
          });
          continue;
        }
        const check = validateAndNormalizeServerConfig(serverName, rawCfg);
        mcpDiagnostics.push(...check.diagnostics);
        if (check.config) validMcpServers[serverName] = rawCfg;
      }

      const shadowKey = `${root.scope}:${parsed.id}`;
      const shadowed = seenIds.has(shadowKey);
      if (shadowed) {
        pluginDiags.push({
          severity: 'warn',
          code: 'PLUGIN_SHADOWED',
          pluginId: parsed.id,
          message: `插件 '${parsed.id}' 已被更高优先级来源覆盖`,
        });
      }
      seenIds.add(shadowKey);

      const digest = computePluginDigest({
        id: parsed.id,
        scope: root.scope,
        origin: root.origin,
        skillRoots,
        agentRoots,
        mcpServers: validMcpServers,
        strippedExecutableFields: parsed.strippedExecutableFields,
      });

      const trusted = root.scope === 'global' || options.projectTrusted;
      const approved =
        root.scope === 'global'
          ? true
          : Boolean(
              canonicalProject &&
                digestsStore.isApproved(canonicalProject, 'plugin', digest, parsed.id),
            );
      const enabled = !isPluginDisabled(options.disabledPlugins, root.scope, parsed.id);
      const active = !shadowed && enabled && trusted && approved;
      if (root.scope === 'project' && trusted && !approved) {
        pluginDiags.push({
          severity: 'info',
          code: 'PLUGIN_APPROVAL_REQUIRED',
          pluginId: parsed.id,
          message: `项目插件 '${parsed.id}' 需要逐插件 SHA-256 摘要批准后方能激活`,
        });
      }

      const provenance: ResourceProvenance = {
        scope: root.scope,
        origin: 'plugin',
        resourceId: parsed.id,
        sourcePath: `${root.scope}:${root.origin}:plugins/${entry.name}`,
      };
      diagnostics.push(...pluginDiags);
      plugins.push({
        id: parsed.id,
        name: parsed.name,
        version: parsed.version,
        description: parsed.description,
        author: parsed.author,
        provenance,
        bundleDir: bundleReal,
        manifestPath: parsed.manifestPath,
        digest,
        enabled,
        trusted,
        approved,
        active,
        skillRoots,
        agentRoots,
        mcpServers: validMcpServers,
        strippedExecutableFields: parsed.strippedExecutableFields,
        diagnostics: pluginDiags,
        mcpDiagnostics,
      });
    }
  }

  const summaries: PluginSummary[] = plugins.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(plugin.description ? { description: plugin.description } : {}),
    ...(plugin.author ? { author: plugin.author } : {}),
    provenance: plugin.provenance,
    digest: plugin.digest,
    enabled: plugin.enabled,
    trusted: plugin.trusted,
    approved: plugin.approved,
    active: plugin.active,
    skillCount: plugin.skillRoots.length,
    agentCount: plugin.agentRoots.length,
    mcpCount: Object.keys(plugin.mcpServers).length,
    strippedExecutableFields: plugin.strippedExecutableFields,
    diagnostics: plugin.diagnostics,
  }));

  return {
    projectTrusted: options.projectTrusted,
    plugins,
    summaries,
    diagnostics,
  };
}
