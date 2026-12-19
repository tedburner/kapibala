import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { splitNulStrings } from './git-exec.js';
import type { WorktreeChangedFile } from './types.js';

/** `git status --porcelain` 中表示未解决合并冲突的双字符状态码集合。 */
export const UNMERGED_PORCELAIN_CODES = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);

/** `git status --porcelain=v1 -z` 解析后的单条路径状态记录。 */
export interface PorcelainEntry {
  readonly xy: string;
  readonly path: string;
  readonly origPath?: string;
}

/**
 * 扫描工作树内非 `node_modules` 子树下的 `.env` / `.env.*` 常规文件，
 * 识别在主仓中不存在或内容相对主仓已修改的敏感文件；扫描深度上限为 5 层，跳过符号链接。
 */
export function findAtRiskEnvFiles(projectRoot: string, worktreePath: string): string[] {
  const atRisk: string[] = [];
  const walk = (relDir: string, depth: number) => {
    if (depth > 5) return;
    const currentDir = relDir ? path.join(worktreePath, relDir) : worktreePath;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === '.git' ||
        entry.name === '.kapibala' ||
        entry.name === 'node_modules' ||
        entry.isSymbolicLink()
      ) {
        continue;
      }
      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(relPosix, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/^\.env($|\.)/i.test(entry.name)) {
        continue;
      }
      const wtFile = path.join(worktreePath, relPosix);
      const mainFile = path.join(projectRoot, relPosix);
      try {
        if (!fs.existsSync(mainFile) || !fs.lstatSync(mainFile).isFile()) {
          atRisk.push(relPosix);
          continue;
        }
        const wtHash = createHash('sha256').update(fs.readFileSync(wtFile)).digest('hex');
        const mainHash = createHash('sha256').update(fs.readFileSync(mainFile)).digest('hex');
        if (wtHash !== mainHash) {
          atRisk.push(relPosix);
        }
      } catch {
        atRisk.push(relPosix);
      }
    }
  };
  walk('', 0);
  return atRisk.sort();
}

function normalizeMergeRelKey(relPath: string): string {
  const posix = relPath.replaceAll('\\', '/');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

/**
 * 计算主工作区未提交/未跟踪改动中与工作树待合入路径重叠的路径集合。
 *
 * 兼容边界：
 * - Windows 大小写不敏感文件系统下折叠大小写比对，拦截仅大小写不同的文件碰撞；
 * - 同时检测目录前缀包含关系（`dir/` 目录条目或文件/目录同名互换碰撞），防止 `--ff-only` 阶段才报错。
 */
export function findOverlappingMainDirtyPaths(
  changedFiles: readonly WorktreeChangedFile[],
  mainEntries: readonly PorcelainEntry[],
): string[] {
  if (changedFiles.length === 0 || mainEntries.length === 0) return [];

  const affectedExactKeys = new Set<string>();
  const affectedDirPrefixes = new Set<string>();
  for (const file of changedFiles) {
    for (const raw of file.oldPath ? [file.path, file.oldPath] : [file.path]) {
      const key = normalizeMergeRelKey(raw).replace(/\/+$/, '');
      if (!key) continue;
      affectedExactKeys.add(key);
      const parts = key.split('/');
      for (let i = 1; i < parts.length; i++) {
        affectedDirPrefixes.add(parts.slice(0, i).join('/'));
      }
    }
  }

  const affectedKeyList = [...affectedExactKeys];
  const matched = new Set<string>();

  for (const entry of mainEntries) {
    const candidates = entry.origPath ? [entry.path, entry.origPath] : [entry.path];
    for (const rawCandidate of candidates) {
      const norm = normalizeMergeRelKey(rawCandidate);
      if (!norm) continue;
      if (norm.endsWith('/')) {
        if (affectedKeyList.some((k) => k.startsWith(norm) || `${k}/` === norm)) {
          matched.add(rawCandidate);
        }
        continue;
      }
      if (affectedExactKeys.has(norm) || affectedDirPrefixes.has(norm)) {
        matched.add(rawCandidate);
        continue;
      }
      const parts = norm.split('/');
      for (let i = 1; i < parts.length; i++) {
        if (affectedExactKeys.has(parts.slice(0, i).join('/'))) {
          matched.add(rawCandidate);
          break;
        }
      }
    }
  }

  return [...matched];
}

/**
 * 扫描工作树脏常规文本文件中是否仍残留标准三段式 Git 合并冲突标记（`<<<<<<<` / `=======` / `>>>>>>>`），
 * 防止用户在未清理冲突标记的情况下误触发自动暂存并快进污染主分支。超过 2 MiB 或含 NUL 字节的二进制文件跳过。
 */
export function hasRawGitConflictMarkers(
  worktreePath: string,
  entries: ReadonlyArray<{ readonly xy: string; readonly path: string }>,
): boolean {
  for (const entry of entries) {
    if (entry.xy.endsWith('D')) continue;
    const full = path.join(worktreePath, entry.path);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.size === 0 || stat.size > 2 * 1024 * 1024) continue;
      const buf = fs.readFileSync(full);
      const probeLen = Math.min(buf.length, 8192);
      let binary = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          binary = true;
          break;
        }
      }
      if (binary) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      let stage: 0 | 1 | 2 = 0;
      for (const line of lines) {
        if (stage === 0 && line.startsWith('<<<<<<< ')) {
          stage = 1;
        } else if (stage === 1 && line === '=======') {
          stage = 2;
        } else if (stage === 2 && line.startsWith('>>>>>>> ')) {
          return true;
        }
      }
    } catch {
      /* 文件并发消失或不可读时跳过，由后续 Git 状态校验兜底。 */
    }
  }
  return false;
}

/**
 * 对 `git status --porcelain` 中的未提交/未跟踪条目计算内容摘要，确保二次修改同一脏文件后 `previewToken` 立即失效。
 * 超过 16 MiB 的大文件降级为 `size + mtimeMs` 元数据摘要，避免读盘爆内存。
 */
export function computePorcelainContentDigest(
  repoRoot: string,
  entries: readonly PorcelainEntry[],
): string {
  if (entries.length === 0) return '';
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(`${entry.xy}:${entry.path}:${entry.origPath ?? ''}\0`);
    const full = path.join(repoRoot, entry.path);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        hash.update(`symlink:${fs.readlinkSync(full)}\0`);
      } else if (stat.isFile()) {
        if (stat.size <= 16 * 1024 * 1024) {
          hash.update(fs.readFileSync(full));
          hash.update('\0');
        } else {
          hash.update(`large:${stat.size}:${stat.mtimeMs}\0`);
        }
      } else {
        hash.update(`other:${stat.mode}\0`);
      }
    } catch {
      hash.update('absent\0');
    }
  }
  return hash.digest('hex');
}

/**
 * 解析 `git status --porcelain=v1 -z` 的 NUL 分隔输出为结构化条目，供状态检查与合并快照共用。
 * 重命名/复制条目（`R` / `C`）会顺带消费下一条 token 作为 `origPath`。
 */
export function parsePorcelainZ(stdout: Buffer): PorcelainEntry[] {
  const tokens = splitNulStrings(stdout);
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const entryPath = token.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const origPath = tokens[++i];
      entries.push({ xy, path: entryPath, origPath });
    } else {
      entries.push({ xy, path: entryPath });
    }
  }
  return entries;
}

const DIFF_GIT_PREFIX = Buffer.from('diff --git ', 'utf8');
const DIFF_GIT_NL_PREFIX = Buffer.from('\ndiff --git ', 'utf8');

function unquoteGitDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * 从单个 `diff --git` 段落头部提取目标文件路径（优先 `rename to` / `+++ b/` / `--- a/`，兜底 `diff --git` 首行）。
 */
export function extractPathFromDiffSection(section: Buffer): string | undefined {
  const headerSlice = section.subarray(0, Math.min(section.length, 4096)).toString('utf8');
  const lines = headerSlice.split('\n');
  let plusPath: string | undefined;
  let minusPath: string | undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('rename to ')) {
      return unquoteGitDiffPath(line.slice('rename to '.length));
    }
    if (line.startsWith('+++ ')) {
      const rest = unquoteGitDiffPath(line.slice(4));
      if (rest !== '/dev/null' && rest.startsWith('b/')) {
        plusPath = rest.slice(2);
      }
    } else if (line.startsWith('--- ')) {
      const rest = unquoteGitDiffPath(line.slice(4));
      if (rest !== '/dev/null' && rest.startsWith('a/')) {
        minusPath = rest.slice(2);
      }
    }
  }
  if (plusPath) return plusPath;
  if (minusPath) return minusPath;

  const firstLine = lines[0] ?? '';
  if (!firstLine.startsWith('diff --git ')) return undefined;
  const rest = firstLine.slice('diff --git '.length);
  const sepIdx = rest.lastIndexOf(' b/');
  if (sepIdx >= 0) {
    return unquoteGitDiffPath(rest.slice(sepIdx + 3));
  }
  return undefined;
}

/**
 * 将单次 `git diff` 整包输出按 `^diff --git ` 切分为 `path -> Buffer` 映射。
 * 若整包输出因达到总上限被截断，则丢弃最后一个可能不完整的段落，交由调用方回退定向单文件 `git diff`。
 */
export function splitUnifiedDiffByFile(
  stdout: Buffer,
  stdoutTruncated: boolean,
): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  if (stdout.length === 0) return result;

  const offsets: number[] = [];
  let cursor = 0;
  if (stdout.subarray(0, DIFF_GIT_PREFIX.length).equals(DIFF_GIT_PREFIX)) {
    offsets.push(0);
    cursor = DIFF_GIT_PREFIX.length;
  }
  while (cursor < stdout.length) {
    const idx = stdout.indexOf(DIFF_GIT_NL_PREFIX, cursor);
    if (idx < 0) break;
    offsets.push(idx + 1);
    cursor = idx + DIFF_GIT_NL_PREFIX.length;
  }

  const endCount = stdoutTruncated ? Math.max(0, offsets.length - 1) : offsets.length;
  for (let i = 0; i < endCount; i++) {
    const start = offsets[i]!;
    const end = i + 1 < offsets.length ? offsets[i + 1]! : stdout.length;
    const section = stdout.subarray(start, end);
    const filePath = extractPathFromDiffSection(section);
    if (filePath) {
      result.set(filePath, section);
    }
  }
  return result;
}

/**
 * 同一次 Git 比较的 raw 与 numstat 记录共享路径。只接受 --raw --numstat -z 的摘要段；
 * 先解析状态，随后按目标路径补行数。重命名和复制各消费两个路径，名称中的制表符原样保留。
 */
export function parseDiffStats(buffer: Buffer) {
  const tokens = splitNulStrings(buffer);
  const files = new Map<
    string,
    { code: string; oldPath?: string; additions: number; deletions: number; binary: boolean }
  >();
  let i = 0;
  while (tokens[i]?.startsWith(':')) {
    const raw = tokens[i++]!;
    const code = raw[raw.lastIndexOf(' ') + 1]!;
    const oldPath = code === 'R' || code === 'C' ? tokens[i++] : undefined;
    const path = tokens[i++];
    if (!path) throw new Error('Incomplete git diff --raw record');
    files.set(path, {
      code,
      ...(oldPath ? { oldPath } : {}),
      additions: 0,
      deletions: 0,
      binary: false,
    });
  }
  for (; i < tokens.length; i++) {
    const token = tokens[i]!;
    const first = token.indexOf('\t');
    const second = token.indexOf('\t', first + 1);
    if (first < 0 || second < 0) continue;
    // 重命名的行数后没有内联路径，跳过旧路径后读新路径。
    let path = token.slice(second + 1);
    if (!path) {
      i += 2;
      path = tokens[i] ?? '';
    }
    const file = path && files.get(path);
    if (!file) continue;
    const add = token.slice(0, first);
    const del = token.slice(first + 1, second);
    file.binary = add === '-' || del === '-';
    file.additions = file.binary ? 0 : Number.parseInt(add, 10) || 0;
    file.deletions = file.binary ? 0 : Number.parseInt(del, 10) || 0;
  }
  return files;
}
