import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  type EventLogger,
  KapibalaError,
  type PinnedHttpGetOptions,
  type PinnedHttpGetResult,
  SKILL_LIMITS,
  parseSkillDocument,
  pinnedHttpGet,
  readBoundedSkillText,
} from '@kiturone/kapibala';
import { withFileLock } from './file-lock.js';

/**
 * 远程技能安全安装（K4）。
 *
 * 安全边界：
 * - 只接受 `github:<owner>/<repo>[@ref][/subpath]` 或 `https://codeload.github.com/...`；
 * - 下载走连接级 IP 固定链路，最多 5 跳重定向，正文 50 MiB 上限；
 * - 归档扫描与技能提取预算分离，拒绝绝对路径、`..`、符号链接与保留元数据；
 * - 先写同卷临时目录，校验后原子替换；`.imported-from.json` v2 记录来源摘要。
 */

export const REMOTE_SKILL_LIMITS = Object.freeze({
  downloadBytes: 50 * 1024 * 1024,
  archiveBytes: 64 * 1024 * 1024,
  archiveEntries: 10_000,
  extractFiles: 256,
  extractFileBytes: 512 * 1024,
  extractTotalBytes: 5 * 1024 * 1024,
});

const PROVENANCE_FILE = '.imported-from.json';
const RESERVED_SKILL_FILES = new Set([PROVENANCE_FILE, '.trusted']);
const DOWNLOAD_TIMEOUT_MS = 30_000;

export interface RemoteSkillProvenance {
  version: 2;
  source: {
    kind: 'github' | 'url';
    locator: string;
    resolvedUrl: string;
    ref?: string;
    /** GitHub 仓库内子路径；限定技能扫描与挑选范围，缺省时扫描整棵归档。 */
    subpath?: string;
  };
  installedAt: string;
  archiveDigest: string;
  /** 服务端返回的 ETag（如存在），后续更新携带 `If-None-Match` 短路 304。 */
  etag?: string;
  skillName: string;
  fileCount: number;
  totalBytes: number;
}

export interface RemoteSkillInstallOptions {
  homeDir: string;
  projectRoot: string;
  projectTrusted: boolean;
  scope: 'global' | 'project';
  source: string;
  skill?: string;
  overwrite?: boolean;
  signal?: AbortSignal;
  /** 安装成功与信任边界拦截通过审计通道落盘；不记录远程地址或本机路径。 */
  eventLogger?: EventLogger;
  sessionId?: string;
  /**
   * 离线安装与测试注入端口：替换实际网络下载。
   * 生产调用必须忽略此字段并走 `pinnedHttpGet` 的固定 IP 链路，不得借此绕过 SSRF 校验。
   */
  download?: (url: string, options: PinnedHttpGetOptions) => Promise<PinnedHttpGetResult>;
}

export interface RemoteSkillInstallResult {
  status: 'installed' | 'unchanged' | 'skipped-conflict';
  skillName: string;
  targetPath: string;
  fileCount: number;
  provenance: RemoteSkillProvenance;
  message?: string;
}

interface TarEntry {
  path: string;
  type: 'file' | 'directory' | 'link' | 'unsupported';
  data?: Buffer;
  rawType?: string;
}

/** 远程来源解析结果；`ref` / `subpath` 用于 GitHub 展示、筛选与溯源。 */
export function resolveRemoteSkillSource(input: string): {
  kind: 'github' | 'url';
  url: string;
  locator: string;
  ref?: string;
  subpath?: string;
} {
  const source = input.trim();
  if (source.startsWith('github:')) {
    const match =
      /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.-]+))?(?:\/(.+))?$/.exec(
        source,
      );
    if (!match) throw new Error('GitHub 来源格式应为 github:<owner>/<repo>[@ref][/subpath]');
    const [, owner, repo, ref, rawSubpath] = match;
    const resolvedRef = ref ?? 'HEAD';
    const subpath = normalizeGitHubSubpath(rawSubpath);
    return {
      kind: 'github',
      url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${resolvedRef}`,
      locator: source,
      ref: resolvedRef,
      ...(subpath ? { subpath } : {}),
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(source);
  } catch {
    throw new Error('仅支持 github: 或 codeload.github.com 的 HTTPS tar.gz 来源');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'codeload.github.com')
    throw new Error('远程技能只允许 codeload.github.com 的 HTTPS 地址');
  return { kind: 'url', url: parsed.toString(), locator: source };
}

/** 规范化 GitHub 仓库内子路径；拒绝空段与 `..`，空值视为未限定。 */
function normalizeGitHubSubpath(raw?: string): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return undefined;
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..'))
    throw new Error('GitHub 子路径不合法：不允许空段、`.` 或 `..`');
  return normalized;
}

/**
 * 判断候选技能目录是否落在 GitHub 子路径内。
 * codeload 归档顶层固定带 `repo-ref/` 目录，因此同时接受“去掉归档根后的相对路径”与
 * “完整归档路径”两种匹配，兼容测试或自定义归档不带根目录的场景。
 */
function matchesGitHubSubpath(prefix: string, subpath: string): boolean {
  const withoutArchiveRoot = prefix.includes('/') ? prefix.slice(prefix.indexOf('/') + 1) : '';
  return (
    prefix === subpath ||
    prefix.startsWith(`${subpath}/`) ||
    withoutArchiveRoot === subpath ||
    withoutArchiveRoot.startsWith(`${subpath}/`)
  );
}

/** 安装远程技能；同名已存在时先比对归档摘要，再决定短路、冲突或覆盖。 */
export async function installRemoteSkill(
  options: RemoteSkillInstallOptions,
): Promise<RemoteSkillInstallResult> {
  try {
    const result = await prepareRemoteSkillInstall(options);
    if (result.status === 'installed') {
      await options.eventLogger
        ?.recordAudit({
          level: 'info',
          domain: 'core.skill',
          event: 'skill.remote_installed',
          sessionId: options.sessionId ?? 'skills',
          fields: {
            skillName: result.skillName,
            resourceScope: options.scope,
            skillInstallSource: result.provenance.source.kind,
            skillInstallOutcome: result.status,
          },
        })
        .catch(() => {});
    }
    return result;
  } catch (error) {
    if (error instanceof KapibalaError && error.code === 'PINNED_HTTP_BLOCKED') {
      await options.eventLogger
        ?.recordAudit({
          level: 'warn',
          domain: 'core.skill',
          event: 'skill.remote_blocked_ssrf',
          sessionId: options.sessionId ?? 'skills',
          fields: { resourceScope: options.scope, skillInstallOutcome: 'blocked' },
        })
        .catch(() => {});
    }
    throw error;
  }
}

/** 网络与归档解析完成后才接触安装目录；下载超时或解压无效都不触碰旧技能。 */
async function prepareRemoteSkillInstall(
  options: RemoteSkillInstallOptions,
): Promise<RemoteSkillInstallResult> {
  if (options.scope === 'project' && !options.projectTrusted)
    throw new Error('项目尚未信任，不能写入项目级技能目录');
  const scopeRoot = realpathSync.native(
    options.scope === 'global' ? options.homeDir : options.projectRoot,
  );
  const kapibalaRoot = path.join(scopeRoot, '.kapibala');
  const targetRoot = path.join(kapibalaRoot, 'skills');
  const existingForEtag = options.skill
    ? await readProvenance(path.join(targetRoot, options.skill, PROVENANCE_FILE))
    : undefined;
  const resolved = resolveRemoteSkillSource(options.source);
  const download = options.download ?? pinnedHttpGet;
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const requestHeaders: Record<string, string> = { accept: 'application/gzip' };
  if (existingForEtag?.etag) {
    requestHeaders['if-none-match'] = existingForEtag.etag;
  }
  const response = await download(resolved.url, {
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    maxBytes: REMOTE_SKILL_LIMITS.downloadBytes,
    headers: requestHeaders,
  });
  if (response.status === 304 && existingForEtag && options.skill) {
    return {
      status: 'unchanged',
      skillName: existingForEtag.skillName,
      targetPath: path.join(targetRoot, options.skill),
      fileCount: existingForEtag.fileCount,
      provenance: existingForEtag,
      message: '远程 ETag 未变化（304），已短路跳过重复安装',
    };
  }
  if (response.status !== 200) throw new Error(`远程技能下载失败：HTTP ${response.status}`);
  const archiveDigest = createHash('sha256').update(response.body).digest('hex');
  const entries = parseTarArchive(gunzipBounded(response.body), { deferNonFileCheck: true });
  const selected = selectSkillDirectory(entries, options.skill, resolved.subpath);
  if (options.skill && selected.name !== options.skill)
    throw new Error(`技能名称不匹配：期望 ${options.skill}，实际 ${selected.name}`);

  const targetDir = path.join(targetRoot, selected.name);
  const responseEtag = response.headers.etag?.trim();
  const provenance: RemoteSkillProvenance = {
    version: 2,
    source: {
      kind: resolved.kind,
      locator: resolved.locator,
      resolvedUrl: response.url,
      ...(resolved.ref ? { ref: resolved.ref } : {}),
      ...(resolved.subpath ? { subpath: resolved.subpath } : {}),
    },
    installedAt: new Date().toISOString(),
    archiveDigest,
    ...(responseEtag ? { etag: responseEtag } : {}),
    skillName: selected.name,
    fileCount: selected.files.length,
    totalBytes: selected.files.reduce((total, file) => total + file.data.byteLength, 0),
  };
  await managedDirectory(kapibalaRoot, true);
  await managedDirectory(targetRoot, true);
  return withFileLock(targetDir, async () => {
    options.signal?.throwIfAborted();
    await managedDirectory(kapibalaRoot, false);
    await managedDirectory(targetRoot, false);
    return commitRemoteSkill(kapibalaRoot, targetDir, selected, provenance, options.overwrite);
  });
}

/** 持有技能目标锁后再判断冲突；重复请求复用已提交结果，覆盖失败时还原旧目录。 */
async function commitRemoteSkill(
  kapibalaRoot: string,
  targetDir: string,
  selected: ReturnType<typeof selectSkillDirectory>,
  provenance: RemoteSkillProvenance,
  overwrite: boolean | undefined,
): Promise<RemoteSkillInstallResult> {
  const targetExists = await managedDirectory(targetDir, false);
  const existing = targetExists
    ? await readProvenance(path.join(targetDir, PROVENANCE_FILE))
    : undefined;
  if (existing?.archiveDigest === provenance.archiveDigest) {
    return {
      status: 'unchanged',
      skillName: selected.name,
      targetPath: targetDir,
      fileCount: existing.fileCount,
      provenance: existing,
      message: '归档摘要一致，已短路跳过重复安装',
    };
  }
  if (targetExists && overwrite !== true) {
    return {
      status: 'skipped-conflict',
      skillName: selected.name,
      targetPath: targetDir,
      fileCount: 0,
      provenance,
      message: '目标技能已存在；如需替换请显式覆盖',
    };
  }

  const tempRoot = path.join(kapibalaRoot, '.import-tmp');
  const backupRoot = path.join(kapibalaRoot, '.skill-backups');
  await managedDirectory(tempRoot, true);
  const tempDir = await fs.mkdtemp(path.join(tempRoot, `${selected.name}-`));
  try {
    for (const file of selected.files) {
      const relative = path.posix.relative(selected.prefix, file.path);
      const target = path.join(tempDir, relative);
      if (!isInside(tempDir, target)) throw new Error('提取路径越界');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.data, { mode: 0o600, flag: 'wx' });
    }
    await fs.writeFile(
      path.join(tempDir, PROVENANCE_FILE),
      `${JSON.stringify(provenance, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' },
    );
    if (targetExists) {
      await managedDirectory(backupRoot, true);
      const backup = path.join(backupRoot, `${selected.name}-${randomUUID()}`);
      await fs.rename(targetDir, backup);
      try {
        await fs.rename(tempDir, targetDir);
      } catch (error) {
        try {
          await fs.rename(backup, targetDir);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], '技能安装失败；旧版保留在备份目录');
        }
        throw error;
      }
    } else {
      await fs.rename(tempDir, targetDir);
    }
    return {
      status: 'installed',
      skillName: selected.name,
      targetPath: targetDir,
      fileCount: provenance.fileCount,
      provenance,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 只卸载有合法远程溯源的自有技能；在同一目标锁下核对来源并删除，手工技能保持原样。 */
export async function uninstallLocalSkill(options: {
  homeDir: string;
  projectRoot: string;
  projectTrusted: boolean;
  scope: 'global' | 'project';
  name: string;
  eventLogger?: EventLogger;
  sessionId?: string;
}): Promise<{ removed: boolean; targetPath: string }> {
  if (options.scope === 'project' && !options.projectTrusted)
    throw new Error('项目尚未信任，不能修改项目级技能目录');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.name)) throw new Error('技能名称不合法');
  const scopeRoot = realpathSync.native(
    options.scope === 'global' ? options.homeDir : options.projectRoot,
  );
  const kapibalaRoot = path.join(scopeRoot, '.kapibala');
  const skillRoot = path.join(kapibalaRoot, 'skills');
  const target = path.join(skillRoot, options.name);
  if (!(await managedDirectory(kapibalaRoot, false)) || !(await managedDirectory(skillRoot, false)))
    return { removed: false, targetPath: target };
  const result = await withFileLock(target, async () => {
    const available =
      (await managedDirectory(kapibalaRoot, false)) && (await managedDirectory(skillRoot, false));
    const exists = available && (await managedDirectory(target, false));
    if (exists) {
      if (!(await readProvenance(path.join(target, PROVENANCE_FILE))))
        throw new Error('该技能不是远程安装，无法通过远程卸载入口删除');
      await fs.rm(target, { recursive: true, force: true });
    }
    return { removed: exists, targetPath: target };
  });
  if (result.removed) {
    await options.eventLogger
      ?.recordAudit({
        level: 'info',
        domain: 'core.skill',
        event: 'skill.remote_uninstalled',
        sessionId: options.sessionId ?? 'skills',
        fields: { skillName: options.name, resourceScope: options.scope },
      })
      .catch(() => {});
  }
  return result;
}

/** 读取 `.imported-from.json` v2；旧版或损坏文件返回 undefined，不阻断重新安装。 */
export async function readProvenance(filePath: string): Promise<RemoteSkillProvenance | undefined> {
  try {
    const metadata = await fs.lstat(filePath);
    if (!metadata.isFile() || metadata.size > 64 * 1024) return undefined;
    const parsed = JSON.parse(
      await readBoundedSkillText(filePath, 64 * 1024),
    ) as RemoteSkillProvenance;
    if (
      parsed?.version !== 2 ||
      !/^[\da-f]{64}$/u.test(parsed.archiveDigest) ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(parsed.skillName) ||
      parsed.skillName !== path.basename(path.dirname(filePath)) ||
      typeof parsed.source?.locator !== 'string' ||
      resolveRemoteSkillSource(parsed.source.locator).kind !== parsed.source.kind ||
      !Number.isSafeInteger(parsed.fileCount) ||
      parsed.fileCount <= 0 ||
      parsed.fileCount > REMOTE_SKILL_LIMITS.extractFiles
    )
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function gunzipBounded(buffer: Buffer): Buffer {
  try {
    return zlib.gunzipSync(buffer, {
      maxOutputLength: REMOTE_SKILL_LIMITS.archiveBytes,
    });
  } catch (error) {
    throw new Error(
      `归档解压失败或超过 ${REMOTE_SKILL_LIMITS.archiveBytes} 字节上限：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 零依赖 USTAR 解析；只接受普通文件与目录，拒绝链接、设备与保留元数据。 */
/**
 * 零依赖解析 USTAR tar 归档并执行条目数与解压总量预算控制。
 * 默认立即拒绝符号链接、硬链接与非常规条目；传入 `deferNonFileCheck: true` 时记录并在技能子树选定后拦截，
 * 以便从含无关软链的大型多技能仓库中安全提取目标子目录。
 */
export function parseTarArchive(
  buffer: Buffer,
  options: { deferNonFileCheck?: boolean } = {},
): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let pendingPath: string | undefined;
  let scanned = 0;
  let total = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    if (++scanned > REMOTE_SKILL_LIMITS.archiveEntries) throw new Error('归档条目超过扫描上限');
    const rawName = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = parseOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const linkName = readString(header, 157, 100);
    offset += 512;
    const data = buffer.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (offset > buffer.length) throw new Error('归档条目越界');
    total += size;
    if (total > REMOTE_SKILL_LIMITS.archiveBytes) throw new Error('归档解压总量超过上限');
    if (type === 'x') {
      pendingPath = parsePaxPath(data) ?? pendingPath;
      continue;
    }
    if (type === 'L') {
      pendingPath = readString(data, 0, data.length);
      continue;
    }
    if (type === 'g' || type === 'K') continue;
    const rawPath = pendingPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pendingPath = undefined;
    if (!rawPath) continue;
    if (linkName || type === '1' || type === '2') {
      if (!options.deferNonFileCheck) throw new Error('拒绝包含链接的远程技能归档');
      const normalizedLink = normalizeArchivePath(rawPath.replace(/\/+$/, '') || rawPath);
      entries.push({ path: normalizedLink, type: 'link' });
      continue;
    }
    if (type === '5') {
      // 目录条目按 USTAR 约定以尾斜杠结尾；先剥离再走同一套穿越校验，
      // 否则 GitHub codeload 归档的首个目录条目就会触发空路径段拒绝。
      const directoryPath = rawPath.replace(/\/+$/, '');
      if (!directoryPath) throw new Error(`拒绝不安全归档路径：${rawPath}`);
      if (directoryPath === '.') continue;
      entries.push({ path: normalizeArchivePath(directoryPath), type: 'directory' });
      continue;
    }
    const normalized = normalizeArchivePath(rawPath);
    if (type !== '0' && type !== '\0') {
      if (!options.deferNonFileCheck) throw new Error(`不支持的归档条目类型：${type}`);
      entries.push({ path: normalized, type: 'unsupported', rawType: type });
      continue;
    }
    entries.push({ path: normalized, type: 'file', data });
  }
  return entries;
}

function selectSkillDirectory(
  entries: readonly TarEntry[],
  requested?: string,
  subpath?: string,
): { name: string; prefix: string; files: Array<{ path: string; data: Buffer }> } {
  const scoped = entries
    .filter((entry) => entry.type === 'file' && path.posix.basename(entry.path) === 'SKILL.md')
    .map((entry) => ({ entry, prefix: entry.path.slice(0, -'/SKILL.md'.length) }))
    .filter(({ prefix }) => !subpath || matchesGitHubSubpath(prefix, subpath))
    .flatMap(({ entry, prefix }) => {
      try {
        if (entry.data!.byteLength > SKILL_LIMITS.fileBytes) return [];
        const document = parseSkillDocument(entry.data!.toString('utf8'), entry.path);
        return document.available ? [{ name: document.name, prefix }] : [];
      } catch {
        return [];
      }
    });
  if (!scoped.length)
    throw new Error(
      subpath ? `子路径 ${subpath} 下未找到可发布的 SKILL.md` : '归档中未找到可发布的 SKILL.md',
    );
  let chosen: (typeof scoped)[number] | undefined;
  if (requested) {
    chosen = scoped.find((candidate) => candidate.name === requested);
    if (!chosen)
      throw new Error(
        `未找到技能 ${requested}；可用：${scoped.map((candidate) => candidate.name).join(', ')}`,
      );
  } else {
    chosen = scoped.find((candidate) => candidate.prefix === '');
    if (!chosen) {
      if (scoped.length > 1)
        throw new Error(
          `归档包含多个技能，请用 skill 参数指定：${scoped.map((candidate) => candidate.name).join(', ')}`,
        );
      chosen = scoped[0];
    }
  }
  if (!chosen) throw new Error('归档中未找到可发布的 SKILL.md');
  const prefix = chosen.prefix;
  for (const entry of entries) {
    const inSelected = prefix ? entry.path === prefix || entry.path.startsWith(`${prefix}/`) : true;
    if (!inSelected) continue;
    if (entry.type === 'link') throw new Error('拒绝包含链接的远程技能归档');
    if (entry.type === 'unsupported')
      throw new Error(`不支持的归档条目类型：${entry.rawType ?? 'unknown'}`);
  }
  const files = entries
    .filter((entry) => {
      if (entry.type !== 'file') return false;
      return prefix ? entry.path.startsWith(`${prefix}/`) : true;
    })
    .map((entry) => ({ path: entry.path, data: entry.data! }));
  if (files.length > REMOTE_SKILL_LIMITS.extractFiles)
    throw new Error(`技能文件数超过 ${REMOTE_SKILL_LIMITS.extractFiles} 上限`);
  let totalBytes = 0;
  for (const file of files) {
    const relative = path.posix.relative(prefix, file.path);
    if (relative.split('/').some((part) => RESERVED_SKILL_FILES.has(part.toLowerCase())))
      throw new Error('归档包含保留的技能元数据');
    if (file.data.byteLength > REMOTE_SKILL_LIMITS.extractFileBytes)
      throw new Error(`技能单文件超过 ${REMOTE_SKILL_LIMITS.extractFileBytes} 字节上限`);
    totalBytes += file.data.byteLength;
    if (totalBytes > REMOTE_SKILL_LIMITS.extractTotalBytes)
      throw new Error('技能文件总量超过提取上限');
  }
  return { name: chosen.name, prefix, files };
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString('utf8');
  for (const line of text.split('\n')) {
    const match = /^\d+ path=(.*)$/.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

function readString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice
    .subarray(0, end < 0 ? slice.length : end)
    .toString('utf8')
    .trim();
}

function parseOctal(buffer: Buffer, start: number, length: number): number {
  const value = buffer.subarray(start, start + length).toString('latin1');
  if (!/^ *[0-7]+[ \0]*$/u.test(value)) throw new Error('归档条目大小格式无效');
  return Number.parseInt(value, 8);
}

function normalizeArchivePath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized
      .split('/')
      .some(
        (part) =>
          part === '.' ||
          part === '..' ||
          part === '' ||
          /:|[ .]$/u.test(part) ||
          [...part].some((character) => character < ' ' || character === '\u007f'),
      )
  )
    throw new Error(`拒绝不安全归档路径：${value}`);
  return normalized;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** 受管根逐层验证，拒绝符号链接与非目录；创建时只允许在已校验的父目录下新增一层。 */
async function managedDirectory(target: string, create: boolean): Promise<boolean> {
  if (create) {
    try {
      await fs.mkdir(target, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    const stat = await fs.lstat(target);
    if (!stat.isDirectory()) throw new Error('技能目录必须是实际目录，不能是链接或其他文件');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || create) throw error;
    return false;
  }
}
