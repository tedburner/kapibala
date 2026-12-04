import fs from 'node:fs';
import path from 'node:path';
import type { RawServerConfig } from '@kiturone/kapibala-mcp';
import { computeContentSha256 } from '../resource/trust-digests.js';
import { PLUGIN_LIMITS, type PluginDiagnostic } from './types.js';

const SAFE_PLUGIN_ID_RE = /^[a-z0-9._+-]{1,64}$/i;
const EXECUTABLE_MANIFEST_FIELDS = ['hooks', 'native', 'native_extension', 'scripts'] as const;

export interface ParsedPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly author?: string;
  readonly manifestPath?: string;
  readonly skillSubpaths: readonly string[];
  readonly agentSubpaths: readonly string[];
  readonly mcpServers: Readonly<Record<string, RawServerConfig>>;
  readonly strippedExecutableFields: readonly string[];
  readonly diagnostics: readonly PluginDiagnostic[];
  readonly bytesRead: number;
  readonly sourceDigests: readonly string[];
}

/** 校验并规范化插件 ID；非法字符或过长名称返回 `undefined`。 */
export function normalizePluginId(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase().replace(/\s+/g, '-');
  if (!trimmed || trimmed.length > PLUGIN_LIMITS.maxNameLength) return undefined;
  if (!SAFE_PLUGIN_ID_RE.test(trimmed)) return undefined;
  if (trimmed === '.' || trimmed === '..') return undefined;
  return trimmed;
}

/** 校验路径是否严格留在 `bundleRoot` 物理边界内部且不含 `..` 穿越段。 */
export function resolveContainedPluginPath(
  bundleRootReal: string,
  candidateRelative: string,
): string | undefined {
  if (!candidateRelative || typeof candidateRelative !== 'string') return undefined;
  const trimmed = candidateRelative.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return undefined;
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..')) return undefined;
  const joined = path.resolve(bundleRootReal, trimmed);
  let resolved: string;
  try {
    const lstat = fs.lstatSync(joined);
    if (lstat.isSymbolicLink()) return undefined;
    resolved = fs.realpathSync.native(joined);
  } catch {
    return undefined;
  }
  const normRoot = process.platform === 'win32' ? bundleRootReal.toLowerCase() : bundleRootReal;
  const normTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const rel = path.relative(normRoot, normTarget);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    return resolved;
  }
  return undefined;
}

/** 读取插件范围内的常规文件，使用描述符复核类型并限制实际读取字节。 */
export function readBoundedPluginFile(filePath: string, maxBytes: number): Buffer {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('PLUGIN_SYMLINK_REJECTED: 插件文件不能为符号链接或非常规文件');
  }
  if (stat.size > maxBytes) {
    throw new Error(`PLUGIN_FILE_TOO_LARGE: 文件超过 ${maxBytes} 字节上限`);
  }
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino)
      throw new Error('PLUGIN_FILE_CHANGED: 读取时插件文件身份发生变化');
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = fs.readSync(fd, bytes, size, bytes.length - size, size);
      if (read === 0) break;
      size += read;
    }
    if (size !== stat.size) throw new Error('PLUGIN_FILE_CHANGED: 读取时插件文件大小发生变化');
    return bytes.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

function normalizePathSpec(spec: unknown): string[] {
  if (typeof spec === 'string' && spec.trim()) return [spec.trim()];
  if (Array.isArray(spec)) {
    return spec
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
      .slice(0, PLUGIN_LIMITS.maxComponentPaths);
  }
  if (spec && typeof spec === 'object') {
    const obj = spec as { path?: unknown; paths?: unknown };
    const out: string[] = [];
    if (typeof obj.path === 'string' && obj.path.trim()) out.push(obj.path.trim());
    if (Array.isArray(obj.paths)) {
      for (const p of obj.paths) {
        if (typeof p === 'string' && p.trim()) out.push(p.trim());
      }
    }
    return [...new Set(out)].slice(0, PLUGIN_LIMITS.maxComponentPaths);
  }
  return [];
}

function findManifestFile(bundleDirReal: string): string | undefined {
  for (const rel of [
    'plugin.json',
    path.join('.agents-plugin', 'plugin.json'),
    path.join('.claude-plugin', 'plugin.json'),
  ]) {
    const contained = resolveContainedPluginPath(bundleDirReal, rel);
    if (contained && fs.statSync(contained).isFile()) {
      return contained;
    }
  }
  return undefined;
}

/**
 * 解析单个声明式插件包清单或隐式目录包。
 *
 * 约束：
 * - 绝不执行包内任何脚本或钩子代码；
 * - 遇 `hooks` / `native` / `scripts` 等可执行声明字段一律剥离并产出诊断；
 * - 严格限制读取字节与路径穿越，防符号链接逃逸。
 */
export function parseDeclarativePluginBundle(
  bundleDirReal: string,
  dirName: string,
): ParsedPluginManifest | undefined {
  const diagnostics: PluginDiagnostic[] = [];
  const manifestPath = findManifestFile(bundleDirReal);
  let bytesRead = 0;
  const sourceDigests: string[] = [];
  const readSource = (file: string): string => {
    const bytes = readBoundedPluginFile(file, PLUGIN_LIMITS.maxManifestBytes);
    bytesRead += bytes.length;
    sourceDigests.push(computeContentSha256(bytes));
    return bytes.toString('utf8');
  };

  if (!manifestPath) {
    const hasSkills = Boolean(resolveContainedPluginPath(bundleDirReal, 'skills'));
    const hasAgents = Boolean(resolveContainedPluginPath(bundleDirReal, 'agents'));
    const mcpFile =
      resolveContainedPluginPath(bundleDirReal, 'mcp.json') ??
      resolveContainedPluginPath(bundleDirReal, '.mcp.json');
    if (!hasSkills && !hasAgents && !mcpFile) {
      return undefined;
    }
    const id = normalizePluginId(dirName);
    if (!id) return undefined;
    let mcpServers: Record<string, RawServerConfig> = {};
    if (mcpFile && fs.statSync(mcpFile).isFile()) {
      const parsed = JSON.parse(readSource(mcpFile)) as { mcpServers?: unknown };
      if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
        mcpServers = parsed.mcpServers as Record<string, RawServerConfig>;
      }
    }
    diagnostics.push({
      severity: 'info',
      code: 'PLUGIN_IMPLICIT_BUNDLE',
      pluginId: id,
      message: `插件 '${id}' 未提供 plugin.json，已按标准子目录结构识别为隐式声明包`,
    });
    return {
      id,
      name: dirName,
      skillSubpaths: hasSkills ? ['skills'] : [],
      agentSubpaths: hasAgents ? ['agents'] : [],
      mcpServers,
      strippedExecutableFields: [],
      diagnostics,
      bytesRead,
      sourceDigests,
    };
  }

  const rawObj = JSON.parse(readSource(manifestPath)) as Record<string, unknown>;
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new Error('PLUGIN_MANIFEST_INVALID: plugin.json 根节点必须为 JSON 对象');
  }
  const meta =
    rawObj.plugin && typeof rawObj.plugin === 'object' && !Array.isArray(rawObj.plugin)
      ? (rawObj.plugin as Record<string, unknown>)
      : rawObj;

  const rawName = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : dirName;
  const id = normalizePluginId(rawName);
  if (!id) {
    throw new Error(`PLUGIN_ID_INVALID: 插件名 '${rawName}' 非法`);
  }

  const strippedExecutableFields: string[] = [];
  for (const field of EXECUTABLE_MANIFEST_FIELDS) {
    if (rawObj[field] !== undefined || meta[field] !== undefined) {
      strippedExecutableFields.push(field);
    }
  }
  if (strippedExecutableFields.length > 0) {
    diagnostics.push({
      severity: 'warn',
      code: 'PLUGIN_UNSUPPORTED_EXECUTABLE_STRIPPED',
      pluginId: id,
      message: `插件 '${id}' 声明了不支持的自动执行字段 (${strippedExecutableFields.join(', ')})，已剥离并禁止执行`,
    });
  }

  const skillSubpaths = normalizePathSpec(rawObj.skills);
  if (skillSubpaths.length === 0 && resolveContainedPluginPath(bundleDirReal, 'skills')) {
    skillSubpaths.push('skills');
  }
  const agentSubpaths = normalizePathSpec(rawObj.agents);
  if (agentSubpaths.length === 0 && resolveContainedPluginPath(bundleDirReal, 'agents')) {
    agentSubpaths.push('agents');
  }

  let mcpServers: Record<string, RawServerConfig> = {};
  const rawMcp = rawObj.mcpServers ?? rawObj.mcp;
  if (typeof rawMcp === 'string') {
    const mcpPath = resolveContainedPluginPath(bundleDirReal, rawMcp);
    if (mcpPath && fs.statSync(mcpPath).isFile()) {
      const parsedMcp = JSON.parse(readSource(mcpPath)) as { mcpServers?: unknown };
      if (parsedMcp?.mcpServers && typeof parsedMcp.mcpServers === 'object') {
        mcpServers = parsedMcp.mcpServers as Record<string, RawServerConfig>;
      }
    }
  } else if (rawMcp && typeof rawMcp === 'object' && !Array.isArray(rawMcp)) {
    mcpServers = rawMcp as Record<string, RawServerConfig>;
  } else {
    const defaultMcp =
      resolveContainedPluginPath(bundleDirReal, '.mcp.json') ??
      resolveContainedPluginPath(bundleDirReal, 'mcp.json');
    if (defaultMcp && fs.statSync(defaultMcp).isFile()) {
      const parsedMcp = JSON.parse(readSource(defaultMcp)) as { mcpServers?: unknown };
      if (parsedMcp?.mcpServers && typeof parsedMcp.mcpServers === 'object') {
        mcpServers = parsedMcp.mcpServers as Record<string, RawServerConfig>;
      }
    }
  }

  return {
    id,
    name: rawName,
    version: typeof meta.version === 'string' ? meta.version.trim() || undefined : undefined,
    description:
      typeof meta.description === 'string' ? meta.description.trim() || undefined : undefined,
    author: typeof meta.author === 'string' ? meta.author.trim() || undefined : undefined,
    manifestPath,
    skillSubpaths,
    agentSubpaths,
    mcpServers,
    strippedExecutableFields,
    diagnostics,
    bytesRead,
    sourceDigests,
  };
}

/** 计算插件包声明内容与来源归属的稳定 SHA-256 摘要（来源变化或配置变化均触发重审）。 */
export function computePluginDigest(input: {
  readonly id: string;
  readonly scope: 'project' | 'global';
  readonly origin: 'kapibala' | 'agents';
  readonly skillRoots: readonly string[];
  readonly agentRoots: readonly string[];
  readonly mcpServers: Readonly<Record<string, RawServerConfig>>;
  readonly strippedExecutableFields: readonly string[];
  readonly sourceDigests: readonly string[];
  readonly assetDigests: Readonly<Record<string, string>>;
}): string {
  const canonical = JSON.stringify({
    id: input.id,
    scope: input.scope,
    origin: input.origin,
    skills: [...input.skillRoots].sort(),
    agents: [...input.agentRoots].sort(),
    sources: input.sourceDigests,
    assets: Object.keys(input.assetDigests)
      .sort()
      .map((key) => [key, input.assetDigests[key]]),
    mcpServers: Object.keys(input.mcpServers)
      .sort()
      .map((k) => [k, input.mcpServers[k]]),
    stripped: [...input.strippedExecutableFields].sort(),
  });
  return computeContentSha256(canonical);
}
