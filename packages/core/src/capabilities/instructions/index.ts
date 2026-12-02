import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInside } from '../../context/workspace.js';

/**
 * 同目录项目指令文件的开放标准探测优先级序列：
 * 1. `AGENTS.override.md`：开发者本机 `.gitignore` 个人覆盖指令；
 * 2. `AGENTS.md`：AAIF 国际通用标准文件名；
 * 3. `AGENT.md`：早期单数命名兼容回退；
 * 4. `CLAUDE.md`：存量 Claude 生态仓库兼容回退。
 *
 * 约束：同一目录命中首个存在的候选后立即停止探测其余回退名，防止镜像副本造成双倍注入。
 */
export const PROJECT_INSTRUCTION_FILENAMES = [
  'AGENTS.override.md',
  'AGENTS.md',
  'AGENT.md',
  'CLAUDE.md',
] as const;

/** 单个通过全部校验的指令文件；`path` 为 canonical 物理路径，`content` 是严格 UTF-8 解码的全文。 */
export interface InstructionSource {
  path: string;
  content: string;
}

/** 一次成功加载的完整结果；`sources` 按「用户层 → 项目根 → 逐级子目录」顺序排列。 */
export interface InstructionSnapshot {
  sources: readonly InstructionSource[];
  /** 全部来源实际字节数之和（以读取结果为准），供调用方审计体积预算。 */
  totalBytes: number;
}

/** 启动与轮次开始时的目录链指令加载选项。 */
export interface InstructionLoadOptions {
  /** 目录链上界；`cwd` 必须位于其内，越界直接失败而不是静默截断链。 */
  projectRoot: string;
  /** 指令收集的终点目录；相对 `projectRoot` 的每一层都会按单胜出优先级读取指令文件。 */
  cwd: string;
  /** 单个显式用户层指令文件路径（兼容旧调用与隔离测试）；优先于默认主目录回退链，次于 `userFiles`。 */
  userFile?: string;
  /** 用户全局指令回退候选列表（取首个存在文件）；缺省且未传 `userFile` 时走 `defaultUserInstructionFiles()`。 */
  userFiles?: readonly string[];
  /** 同目录探测文件名优先级覆盖；缺省使用 `PROJECT_INSTRUCTION_FILENAMES`。 */
  filenames?: readonly string[];
}

/** 运行期子目录按需指令发现中的单条已加载结果。 */
export interface NestedInstructionItem extends InstructionSource {
  /** 相对于 `projectRoot` 的 POSIX 规范化路径（如 `packages/desktop/AGENTS.md`），用于 `<nested-instructions>` 标签头。 */
  readonly relativePath: string;
}

/** 运行期子目录指令因安全或体积约束被跳过时的结构化原因。 */
export type NestedInstructionSkipReason =
  | 'symlink'
  | 'outside_root'
  | 'not_regular_file'
  | 'file_too_large'
  | 'budget_exceeded'
  | 'invalid_utf8'
  | 'read_error';

/** 运行期被跳过的子目录指令诊断记录。 */
export interface NestedInstructionSkippedItem {
  readonly path: string;
  readonly reason: NestedInstructionSkipReason;
}

/** 文件工具访问子目录时的按需指令发现入参。 */
export interface NestedInstructionDiscoveryOptions {
  /** 指令链物理上界目录（与启动时 `instructionProjectRoot` 一致）。 */
  readonly projectRoot: string;
  /** 解析相对目标路径的基准工作区根。 */
  readonly workspaceRoot: string;
  /** 本次工具调用访问的目标路径列表（相对或绝对）。 */
  readonly targetPaths: readonly string[];
  /** 若本次工具本身就是直接全文读取目标文件（如 `read_file`），传入以避免同结果重复拼接自身。 */
  readonly selfReadPaths?: readonly string[];
  /** 已覆盖目录的平台归一化键集合（发现函数会就地登记新扫描过的目录以去重）。 */
  readonly coveredDirectories: Set<string>;
  /** 当前会话已消耗的指令总字节数，用于守护 128 KiB 总预算。 */
  readonly currentTotalBytes?: number;
  /** 同目录探测文件名优先级覆盖；缺省使用 `PROJECT_INSTRUCTION_FILENAMES`。 */
  readonly filenames?: readonly string[];
}

/** 文件工具子目录按需指令发现结果。 */
export interface NestedInstructionDiscoveryResult {
  readonly loaded: readonly NestedInstructionItem[];
  readonly skipped: readonly NestedInstructionSkippedItem[];
  readonly nextTotalBytes: number;
}

const MAX_FILE_BYTES = 32 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024;
// 目录链层级上限；判定计数含项目根自身，故比较时用 segments.length + 1
const MAX_LEVELS = 16;

const NESTED_TAG_PATTERN = /<nested-instructions\s+path="([^"\r\n]+)">/g;

/**
 * 构造用户全局指令的标准回退候选链：
 * `~/.kapibala/AGENTS.override.md → ~/.kapibala/AGENTS.md → ~/.agents/AGENTS.md`。
 *
 * 前置约束：宿主在持有显式 `homeDirectory` 时必须传入该目录，确保隔离测试绝不触碰宿主机真实 `os.homedir()`。
 */
export function defaultUserInstructionFiles(homeDir = os.homedir()): string[] {
  return [
    path.join(homeDir, '.kapibala', 'AGENTS.override.md'),
    path.join(homeDir, '.kapibala', 'AGENTS.md'),
    path.join(homeDir, '.agents', 'AGENTS.md'),
  ];
}

/** 按平台文件系统大小写语义生成路径去重键（Windows 小写归一，POSIX 精确保持）。 */
export function normalizeInstructionPathKey(resolvedPath: string): string {
  const normalized = path.resolve(resolvedPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 存在且非符号链接的文件解析为 native 真实路径；符号链接或不存在项保留词法绝对路径交给下游 `lstatSync` 精确裁决。 */
function canonicalizeCandidateFile(file: string): string {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      return path.resolve(file);
    }
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/** 在同一目录内按优先级挑出首个非 `ENOENT` 的指令候选文件；全部不存在时返回 `undefined`。 */
function pickDirectoryInstructionCandidate(
  directory: string,
  filenames: readonly string[],
): string | undefined {
  for (const name of filenames) {
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      continue;
    }
    const candidate = path.join(directory, name);
    try {
      fs.lstatSync(candidate);
      return canonicalizeCandidateFile(candidate);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      // 权限或 I/O 异常交给读取循环统一抛出明确错误，不静默降级到低优先级文件。
      return path.resolve(candidate);
    }
  }
  return undefined;
}

/** 从用户全局候选列表中挑出首个非 `ENOENT` 的候选文件。 */
function pickUserInstructionCandidate(candidates: readonly string[]): string | undefined {
  for (const file of candidates) {
    try {
      fs.lstatSync(file);
      return canonicalizeCandidateFile(file);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return path.resolve(file);
    }
  }
  return undefined;
}

/**
 * 按用户全局回退链与 `projectRoot → cwd` 目录链读取指令，全部通过校验后返回快照。
 *
 * 设计取舍与失败边界：
 * - 所有目录统一使用 `fs.realpathSync.native` 解析，消除 Windows 8.3 短路径（如 `RUNNER~1`）失配；
 * - 每个目录按 `AGENTS.override.md → AGENTS.md → AGENT.md → CLAUDE.md` 取单个最高优先级胜出者；
 * - 拒绝符号链接、非普通文件、单文件 `> 32 KiB`、总计 `> 128 KiB` 或非法 UTF-8，确保启动基线确定可信。
 */
export function loadInstructions(options: InstructionLoadOptions): InstructionSnapshot {
  const root = fs.realpathSync.native(options.projectRoot);
  const cwd = fs.realpathSync.native(options.cwd);
  const filenames = options.filenames ?? PROJECT_INSTRUCTION_FILENAMES;
  const userCandidates =
    options.userFiles ??
    (options.userFile !== undefined ? [options.userFile] : defaultUserInstructionFiles());

  const relative = path.relative(root, cwd);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Instruction cwd is outside project root');
  }
  const segments = relative ? relative.split(path.sep) : [];
  if (segments.length + 1 > MAX_LEVELS) {
    throw new Error(`Instruction directory chain exceeds ${MAX_LEVELS} levels`);
  }

  const candidates: string[] = [];
  const selectedUserFile = pickUserInstructionCandidate(userCandidates);
  if (selectedUserFile) {
    candidates.push(selectedUserFile);
  }

  let directory = root;
  const rootSelected = pickDirectoryInstructionCandidate(directory, filenames);
  if (rootSelected) candidates.push(rootSelected);
  for (const segment of segments) {
    directory = path.join(directory, segment);
    const dirSelected = pickDirectoryInstructionCandidate(directory, filenames);
    if (dirSelected) candidates.push(dirSelected);
  }

  // 用户层与项目层可能指向同一物理文件，按平台大小写规则去重
  const seenPaths = new Set<string>();
  const uniqueCandidates: string[] = [];
  for (const file of candidates) {
    const key = normalizeInstructionPathKey(file);
    if (!seenPaths.has(key)) {
      seenPaths.add(key);
      uniqueCandidates.push(file);
    }
  }

  const sources: InstructionSource[] = [];
  let totalBytes = 0;
  for (const file of uniqueCandidates) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(`Cannot inspect instructions at ${file}`, { cause: error });
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Instruction symbolic link is not accepted: ${file}`);
    }
    if (!stat.isFile()) throw new Error(`Instruction source is not a regular file: ${file}`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`Instruction ${file} exceeds 32 KiB`);
    totalBytes += stat.size;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('Instructions exceed 128 KiB total');
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(file);
    } catch (error: unknown) {
      throw new Error(`Cannot read instructions at ${file}`, { cause: error });
    }
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error(`Instruction ${file} exceeds 32 KiB`);
    // stat 与读取之间文件可能被替换或增长：用实际字节数校正预算，超限同样失败
    totalBytes += bytes.byteLength - stat.size;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('Instructions exceed 128 KiB total');
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error: unknown) {
      throw new Error(`Instruction ${file} is not valid UTF-8`, { cause: error });
    }
    sources.push({ path: file, content });
  }
  return { sources, totalBytes };
}

/** 解析目标文件路径对应的最近真实存在父目录（展开 native realpath 以识破目录符号链接越界）。 */
function resolveTargetExistingDirectory(
  rawTarget: string,
  workspaceRoot: string,
): string | undefined {
  const resolved = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(workspaceRoot, rawTarget);
  let cursor = resolved;
  try {
    const stat = fs.statSync(cursor);
    if (!stat.isDirectory()) {
      cursor = path.dirname(cursor);
    }
  } catch {
    cursor = path.dirname(cursor);
  }
  for (;;) {
    try {
      const stat = fs.statSync(cursor);
      if (stat.isDirectory()) {
        return fs.realpathSync.native(cursor);
      }
    } catch {
      /* 向上回溯最近存在目录 */
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

/**
 * 在文件工具访问工作区子目录时，按需增量发现尚未覆盖的子目录指令文件。
 *
 * 前置约束与容错边界：
 * - 仅扫描严格位于 `projectRoot` 内部且深度不超过 `MAX_LEVELS`（16 层）的子目录；
 * - 同一目录在 `coveredDirectories` 中只扫描一次；若命中文件恰在 `selfReadPaths` 中，仅登记已覆盖而不重复输出正文；
 * - 运行中途遇到符号链接、超限文件或非法 UTF-8 时记入 `skipped` 列表而不抛错，绝不阻断宿主文件读写工具。
 */
export function discoverNestedInstructions(
  options: NestedInstructionDiscoveryOptions,
): NestedInstructionDiscoveryResult {
  let root: string;
  let workspaceRoot: string;
  try {
    root = fs.realpathSync.native(options.projectRoot);
    workspaceRoot = fs.realpathSync.native(options.workspaceRoot);
  } catch {
    return {
      loaded: [],
      skipped: [],
      nextTotalBytes: options.currentTotalBytes ?? 0,
    };
  }

  const filenames = options.filenames ?? PROJECT_INSTRUCTION_FILENAMES;
  const selfReadKeys = new Set<string>();
  for (const selfPath of options.selfReadPaths ?? []) {
    const abs = path.isAbsolute(selfPath)
      ? path.resolve(selfPath)
      : path.resolve(workspaceRoot, selfPath);
    selfReadKeys.add(normalizeInstructionPathKey(canonicalizeCandidateFile(abs)));
  }

  // 对调用方传入的 coveredDirectories 统一走 native realpath 归一，消除 Windows 8.3 短名或 macOS /var 符号链失配
  const normalizedCovered = new Set<string>();
  for (const entry of options.coveredDirectories) {
    let canonicalEntry = entry;
    try {
      canonicalEntry = fs.realpathSync.native(entry);
    } catch {
      canonicalEntry = path.resolve(entry);
    }
    normalizedCovered.add(normalizeInstructionPathKey(canonicalEntry));
  }

  const loaded: NestedInstructionItem[] = [];
  const skipped: NestedInstructionSkippedItem[] = [];
  let totalBytes = options.currentTotalBytes ?? 0;

  for (const target of options.targetPaths) {
    if (!target || typeof target !== 'string') continue;
    const targetDir = resolveTargetExistingDirectory(target, workspaceRoot);
    if (!targetDir || !isPathInside(root, targetDir)) continue;

    const relative = path.relative(root, targetDir);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      continue;
    }
    const allSegments = relative.split(path.sep).filter(Boolean);
    // 超过 MAX_LEVELS 层时截断扫描前 MAX_LEVELS - 1 层浅层祖先目录，不丢弃浅层包规则
    const segments =
      allSegments.length + 1 > MAX_LEVELS ? allSegments.slice(0, MAX_LEVELS - 1) : allSegments;

    let currentDir = root;
    for (const segment of segments) {
      currentDir = path.join(currentDir, segment);
      let realDir: string;
      try {
        realDir = fs.realpathSync.native(currentDir);
      } catch {
        break;
      }
      if (!isPathInside(root, realDir)) {
        skipped.push({ path: currentDir, reason: 'outside_root' });
        break;
      }
      const dirKey = normalizeInstructionPathKey(realDir);
      if (normalizedCovered.has(dirKey)) continue;
      normalizedCovered.add(dirKey);
      options.coveredDirectories.add(dirKey);

      const candidate = pickDirectoryInstructionCandidate(realDir, filenames);
      if (!candidate) continue;

      if (selfReadKeys.has(normalizeInstructionPathKey(candidate))) {
        // 工具本身直接读取了该指令文件，已进入本条 tool_result，无需再次包装拼接。
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(candidate);
      } catch {
        skipped.push({ path: candidate, reason: 'read_error' });
        continue;
      }
      if (stat.isSymbolicLink()) {
        skipped.push({ path: candidate, reason: 'symlink' });
        continue;
      }
      if (!stat.isFile()) {
        skipped.push({ path: candidate, reason: 'not_regular_file' });
        continue;
      }
      let realFile: string;
      try {
        realFile = fs.realpathSync.native(candidate);
      } catch {
        skipped.push({ path: candidate, reason: 'read_error' });
        continue;
      }
      if (!isPathInside(root, realFile)) {
        skipped.push({ path: candidate, reason: 'outside_root' });
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) {
        skipped.push({ path: realFile, reason: 'file_too_large' });
        continue;
      }
      if (totalBytes + stat.size > MAX_TOTAL_BYTES) {
        skipped.push({ path: realFile, reason: 'budget_exceeded' });
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(realFile);
      } catch {
        skipped.push({ path: realFile, reason: 'read_error' });
        continue;
      }
      if (bytes.byteLength > MAX_FILE_BYTES) {
        skipped.push({ path: realFile, reason: 'file_too_large' });
        continue;
      }
      if (totalBytes + bytes.byteLength > MAX_TOTAL_BYTES) {
        skipped.push({ path: realFile, reason: 'budget_exceeded' });
        continue;
      }

      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        skipped.push({ path: realFile, reason: 'invalid_utf8' });
        continue;
      }
      if (!content.trim()) continue;

      totalBytes += bytes.byteLength;
      const relativePosix = path.relative(root, realFile).split(path.sep).join('/');
      loaded.push({
        path: realFile,
        relativePath: relativePosix,
        content,
      });
    }
  }

  return {
    loaded,
    skipped,
    nextTotalBytes: totalBytes,
  };
}

/** 将按需发现的子目录指令格式化为可追加至 `ToolResultBlock` 尾部的结构化提示块。 */
export function formatNestedInstructionsBlock(items: readonly NestedInstructionItem[]): string {
  return items
    .map(
      (item) =>
        `<nested-instructions path="${item.relativePath}">\n${item.content.trimEnd()}\n</nested-instructions>`,
    )
    .join('\n\n');
}

/** 从工具结果文本中提取已注入的 `<nested-instructions path="...">` 相对路径列表，供会话恢复与压缩后去重。 */
export function extractNestedInstructionPaths(text: string): string[] {
  if (!text || !text.includes('<nested-instructions')) return [];
  const results: string[] = [];
  NESTED_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = NESTED_TAG_PATTERN.exec(text);
  while (match !== null) {
    const rel = match[1]?.trim();
    if (rel) results.push(rel);
    match = NESTED_TAG_PATTERN.exec(text);
  }
  return results;
}
