import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AGENT_LIMITS,
  type AgentDeclaration,
  type AgentDiagnostic,
  isAgentName,
  parseAgentDocument,
  readBoundedSkillText,
  skillDigest,
} from '@kiturone/kapibala';

/**
 * 跨 Harness 声明式代理导入。
 *
 * 边界：
 * - 外部目录只作一次性显式导入来源，不进入运行期发现链；
 * - 只读取 Markdown 与 Codex TOML，剥离 `hooks` / `mcpServers` / `permissionMode` 等可执行字段；
 * - 目标只写自有 `.kapibala/agents`，项目作用域要求项目已信任；
 * - 先写同卷临时目录，校验后原子替换，绝不执行来源内任何脚本。
 */

/** 可导入的外部 Harness 名单；只承诺这三种可验证格式。 */
export const AGENT_IMPORT_HARNESS_NAMES = ['claude-code', 'codex', 'opencode'] as const;
export type AgentImportHarness = (typeof AGENT_IMPORT_HARNESS_NAMES)[number];
export type AgentImportScope = 'global' | 'project';
export type AgentImportStatus =
  | 'imported'
  | 'unchanged'
  | 'skipped-conflict'
  | 'skipped-limit'
  | 'failed';
export type AgentImportConflict = 'none' | 'exists';

/** 溯源文件固定名；与技能导入保持同一语义，但存放在代理目录内部。 */
export const AGENT_PROVENANCE_FILE = '.imported-from.json';
export const AGENT_IMPORT_LIMITS = Object.freeze({ candidates: 256 });

export interface ImportedAgentProvenance {
  version: 1;
  harness: string;
  sourceRef: string;
  installedAt: string;
  installedDigest: string;
  strippedFields: string[];
  convertedFrom?: 'toml';
}

export interface AgentImportCandidate {
  harness: AgentImportHarness;
  name: string;
  description: string;
  mode: string;
  sourceRef: string;
  origin: AgentImportScope;
  files: number;
  bytes: number;
  strippedFields: string[];
  conflict: AgentImportConflict;
  unpublished?: string;
}

export interface AgentImportScan {
  candidates: AgentImportCandidate[];
  diagnostics: AgentDiagnostic[];
  partial: boolean;
}

export interface AgentImportSelection {
  harness: string;
  name: string;
  expectedSourceRef: string;
}

export interface AgentImportOptions {
  homeDir: string;
  projectRoot: string;
  projectTrusted: boolean;
  scope: AgentImportScope;
  items: readonly AgentImportSelection[];
  overwrite?: boolean;
  signal?: AbortSignal;
}

export interface AgentImportOutcome {
  harness: string;
  name: string;
  status: AgentImportStatus;
  sourceRef?: string;
  targetPath?: string;
  message?: string;
  strippedFields?: string[];
}

export interface AgentImportResult {
  scope: AgentImportScope;
  items: AgentImportOutcome[];
  imported: number;
  unchanged: number;
  skippedConflict: number;
  skippedLimit: number;
  failed: number;
  diagnostics: AgentDiagnostic[];
}

/** 来源登记；项目目录仅在项目受信任时扫描。 */
const AGENT_SOURCES: ReadonlyArray<{
  harness: AgentImportHarness;
  globalDirs: readonly string[];
  projectDirs: readonly string[];
}> = [
  {
    harness: 'claude-code',
    globalDirs: ['.claude/agents'],
    projectDirs: ['.claude/agents'],
  },
  {
    harness: 'codex',
    globalDirs: ['.codex/agents'],
    projectDirs: ['.codex/agents'],
  },
  {
    harness: 'opencode',
    globalDirs: ['.config/opencode/agents'],
    projectDirs: ['.opencode/agents'],
  },
];

function normalizeSourceIdentity(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 单来源候选发现结果；`normalized` 只在导入时重新生成，不常驻预览结构。 */
interface ScannedAgent {
  candidate: AgentImportCandidate;
  sourceFile: string;
  normalized: string;
  declaration: AgentDeclaration;
  body: string;
}

/**
 * 扫描外部 Harness 的声明式代理；不写入、不执行来源代码。
 *
 * 项目来源在未信任时整目录跳过；坏文件只产生诊断，不影响其他候选。
 */
export async function scanImportableAgents(options: {
  homeDir: string;
  projectRoot: string;
  projectTrusted: boolean;
  scope?: AgentImportScope;
  signal?: AbortSignal;
}): Promise<AgentImportScan & { scanned: ScannedAgent[] }> {
  const diagnostics: AgentDiagnostic[] = [];
  const candidates: AgentImportCandidate[] = [];
  const scanned: ScannedAgent[] = [];
  const targetRoot = path.join(
    options.scope === 'project' ? options.projectRoot : options.homeDir,
    '.kapibala',
    'agents',
  );
  const seen = new Set<string>();
  let partial = false;

  for (const source of AGENT_SOURCES) {
    for (const [origin, dirs] of [
      ['global', source.globalDirs],
      ['project', source.projectDirs],
    ] as const) {
      if (origin === 'project' && !options.projectTrusted) continue;
      for (const dir of dirs) {
        options.signal?.throwIfAborted();
        const rootPath =
          origin === 'global'
            ? path.join(options.homeDir, dir)
            : path.join(options.projectRoot, dir);
        const entries = await listSourceEntries(
          rootPath,
          source.harness,
          diagnostics,
          options.signal,
        );
        for (const entry of entries) {
          options.signal?.throwIfAborted();
          if (candidates.length >= AGENT_IMPORT_LIMITS.candidates) {
            partial = true;
            continue;
          }
          const key = `${source.harness}:${entry.nameHint}`;
          if (seen.has(key)) {
            diagnostics.push({
              code: 'AGENT_IMPORT_DUPLICATE',
              level: 'warn',
              path: entry.file,
              message: `同一来源存在同名代理，已忽略后出现的副本：${entry.nameHint}`,
            });
            continue;
          }
          try {
            const actual = await fs.realpath(entry.file);
            if (!isInside(await fs.realpath(rootPath), actual)) {
              diagnostics.push({
                code: 'AGENT_IMPORT_PATH_DENIED',
                level: 'warn',
                path: entry.file,
                message: '代理来源链接越出导入根，已跳过',
              });
              continue;
            }
            const raw = await readBoundedSkillText(actual, AGENT_LIMITS.fileBytes, options.signal);
            const converted =
              entry.format === 'toml'
                ? convertCodexToml(raw, entry.nameHint)
                : { content: raw, convertedFrom: undefined as 'toml' | undefined };
            const parsed = parseAgentDocument(converted.content, actual, 'global');
            if (!isAgentName(parsed.declaration.name)) throw new Error('代理名称不符合安全语法');
            const stripped = parsed.diagnostics
              .filter((diagnostic) => diagnostic.code === 'AGENT_EXECUTABLE_STRIPPED')
              .flatMap((diagnostic) =>
                diagnostic.message
                  .replace('已剥离可执行声明：', '')
                  .split(',')
                  .map((field) => field.trim())
                  .filter(Boolean),
              );
            seen.add(key);
            const targetDir = path.join(targetRoot, parsed.declaration.name);
            const conflict = (await pathExists(targetDir)) ? 'exists' : 'none';
            const candidate: AgentImportCandidate = {
              harness: source.harness,
              name: parsed.declaration.name,
              description: parsed.declaration.description,
              mode: parsed.declaration.mode,
              sourceRef: normalizeSourceIdentity(actual),
              origin,
              files: 1,
              bytes: Buffer.byteLength(raw, 'utf8'),
              strippedFields: [...new Set(stripped)],
              conflict,
              ...(converted.convertedFrom ? { convertedFrom: 'toml' } : {}),
              ...(parsed.available ? {} : { unpublished: parsed.unavailableReason }),
            } as AgentImportCandidate & { convertedFrom?: 'toml' };
            candidates.push(candidate);
            scanned.push({
              candidate,
              sourceFile: actual,
              normalized: serializeAgentDocument(parsed.declaration, parsed.body),
              declaration: parsed.declaration,
              body: parsed.body,
            });
            diagnostics.push(...parsed.diagnostics);
          } catch (error) {
            if (options.signal?.aborted) throw error;
            diagnostics.push({
              code: 'AGENT_IMPORT_INVALID',
              level: 'warn',
              path: entry.file,
              message: errorMessage(error),
            });
          }
        }
      }
    }
  }
  return { candidates, diagnostics, partial, scanned };
}

/** 执行导入：重新扫描并校验来源身份，再隔离写入与原子替换。 */
export async function importAgents(options: AgentImportOptions): Promise<AgentImportResult> {
  if (options.scope === 'project' && !options.projectTrusted)
    throw new Error('项目尚未信任，不能写入项目级代理目录');
  const scan = await scanImportableAgents(options);
  const diagnostics = [...scan.diagnostics];
  const items: AgentImportOutcome[] = [];
  const kapibalaRoot =
    options.scope === 'global'
      ? path.join(options.homeDir, '.kapibala')
      : path.join(options.projectRoot, '.kapibala');
  const targetRoot = path.join(kapibalaRoot, 'agents');
  const tempRoot = path.join(kapibalaRoot, '.import-tmp');
  const backupRoot = path.join(kapibalaRoot, '.agent-backups');
  await fs.mkdir(targetRoot, { recursive: true });
  const selected: Array<AgentImportSelection> = options.items.length
    ? [...options.items]
    : scan.candidates.map((candidate) => ({
        harness: candidate.harness,
        name: candidate.name,
        expectedSourceRef: candidate.sourceRef,
      }));
  for (const selection of selected) {
    options.signal?.throwIfAborted();
    const found = scan.scanned.find(
      (entry) =>
        entry.candidate.harness === selection.harness && entry.candidate.name === selection.name,
    );
    if (!found) {
      items.push({
        harness: selection.harness,
        name: selection.name,
        status: scan.partial ? 'skipped-limit' : 'failed',
        message: scan.partial
          ? '来源候选超过扫描上限，请缩小来源目录后重试'
          : '来源扫描中未找到该候选，请重新扫描',
      });
      continue;
    }
    if (found.candidate.sourceRef !== selection.expectedSourceRef) {
      items.push({
        harness: found.candidate.harness,
        name: found.candidate.name,
        status: 'failed',
        sourceRef: found.candidate.sourceRef,
        message: '来源在预览后发生变化，请重新扫描后再导入',
      });
      continue;
    }
    items.push(
      await importOneAgent({
        found,
        targetRoot,
        tempRoot,
        backupRoot,
        overwrite: options.overwrite === true,
        signal: options.signal,
      }),
    );
  }
  return {
    scope: options.scope,
    items,
    imported: items.filter((item) => item.status === 'imported').length,
    unchanged: items.filter((item) => item.status === 'unchanged').length,
    skippedConflict: items.filter((item) => item.status === 'skipped-conflict').length,
    skippedLimit: items.filter((item) => item.status === 'skipped-limit').length,
    failed: items.filter((item) => item.status === 'failed').length,
    diagnostics,
  };
}

async function importOneAgent(context: {
  found: ScannedAgent;
  targetRoot: string;
  tempRoot: string;
  backupRoot: string;
  overwrite: boolean;
  signal?: AbortSignal;
}): Promise<AgentImportOutcome> {
  const { found, targetRoot, tempRoot, backupRoot, signal } = context;
  const targetDir = path.join(targetRoot, found.candidate.name);
  const base = {
    harness: found.candidate.harness,
    name: found.candidate.name,
    sourceRef: found.candidate.sourceRef,
  };
  const tempDir = path.join(tempRoot, `${found.candidate.name}-${randomUUID()}`);
  try {
    await fs.mkdir(tempDir, { recursive: true });
    const agentPath = path.join(tempDir, 'AGENT.md');
    await fs.writeFile(agentPath, found.normalized, 'utf8');
    const installedDigest = `sha256:${skillDigest(found.normalized)}`;
    const targetExists = await pathExists(targetDir);
    if (targetExists) {
      const existing = await fs
        .readFile(path.join(targetDir, 'AGENT.md'), 'utf8')
        .catch(() => undefined);
      if (existing !== undefined && `sha256:${skillDigest(existing)}` === installedDigest)
        return { ...base, status: 'unchanged', targetPath: targetDir };
      if (!context.overwrite)
        return {
          ...base,
          status: 'skipped-conflict',
          targetPath: targetDir,
          message: '目标已存在同名代理；如需替换请显式选择覆盖',
        };
    }
    const provenance: ImportedAgentProvenance = {
      version: 1,
      harness: found.candidate.harness,
      sourceRef: found.candidate.sourceRef,
      installedAt: new Date().toISOString(),
      installedDigest,
      strippedFields: [...found.candidate.strippedFields],
    };
    await fs.writeFile(
      path.join(tempDir, AGENT_PROVENANCE_FILE),
      `${JSON.stringify(provenance, null, 2)}\n`,
      'utf8',
    );
    signal?.throwIfAborted();
    await replaceTargetDirectory({
      targetDir,
      tempDir,
      backupRoot,
      name: found.candidate.name,
      overwrite: context.overwrite && targetExists,
    });
    return {
      ...base,
      status: 'imported',
      targetPath: targetDir,
      ...(found.candidate.strippedFields.length
        ? { strippedFields: [...found.candidate.strippedFields] }
        : {}),
    };
  } catch (error) {
    return { ...base, status: 'failed', targetPath: targetDir, message: errorMessage(error) };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function replaceTargetDirectory(options: {
  targetDir: string;
  tempDir: string;
  backupRoot: string;
  name: string;
  overwrite: boolean;
}): Promise<void> {
  if (!options.overwrite) {
    await fs.rename(options.tempDir, options.targetDir);
    return;
  }
  await fs.mkdir(options.backupRoot, { recursive: true });
  const backupPath = path.join(
    options.backupRoot,
    `${options.name}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  );
  await fs.rename(options.targetDir, backupPath);
  try {
    await fs.rename(options.tempDir, options.targetDir);
  } catch (error) {
    await fs.rename(backupPath, options.targetDir).catch(() => undefined);
    throw error;
  }
}

interface SourceEntry {
  file: string;
  nameHint: string;
  format: 'markdown' | 'toml';
}

/** 有界列出来源代理条目；只认 `.md`、`.toml` 与含 `AGENT.md` 的子目录。 */
async function listSourceEntries(
  root: string,
  harness: string,
  diagnostics: AgentDiagnostic[],
  signal?: AbortSignal,
): Promise<SourceEntry[]> {
  const entries: SourceEntry[] = [];
  let names: string[];
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return entries;
    names = (await fs.readdir(root)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      diagnostics.push({
        code: 'AGENT_IMPORT_SOURCE_UNREADABLE',
        level: 'warn',
        path: root,
        message: errorMessage(error),
      });
    return entries;
  }
  for (const name of names.slice(0, AGENT_IMPORT_LIMITS.candidates)) {
    signal?.throwIfAborted();
    if (name.startsWith('.')) continue;
    const target = path.join(root, name);
    try {
      const stat = await fs.stat(target);
      if (stat.isFile()) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.md'))
          entries.push({ file: target, nameHint: name.replace(/\.md$/i, ''), format: 'markdown' });
        else if (lower.endsWith('.toml') && harness === 'codex')
          entries.push({ file: target, nameHint: name.replace(/\.toml$/i, ''), format: 'toml' });
      } else if (stat.isDirectory()) {
        const agentFile = path.join(target, 'AGENT.md');
        if (await pathExists(agentFile))
          entries.push({ file: agentFile, nameHint: name, format: 'markdown' });
      }
    } catch (error) {
      diagnostics.push({
        code: 'AGENT_IMPORT_SOURCE_UNREADABLE',
        level: 'warn',
        path: target,
        message: errorMessage(error),
      });
    }
  }
  return entries;
}

/**
 * 将 Codex TOML 代理转换为 Kapibala Markdown。
 *
 * 只支持常用标量/字符串数组与三引号正文；未知字段一律丢弃并交给解析器诊断，
 * 绝不猜测未知结构的执行语义。
 */
export function convertCodexToml(
  raw: string,
  fallbackName: string,
): {
  content: string;
  convertedFrom: 'toml';
} {
  const values: Record<string, string | string[]> = Object.create(null);
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const triple = /^([a-zA-Z0-9_-]+)\s*=\s*"""(.*)$/.exec(line);
    if (triple) {
      const key = triple[1]!;
      const chunks = [triple[2]!];
      while (i + 1 < lines.length && !lines[i + 1]!.includes('"""')) chunks.push(lines[++i]!);
      if (i + 1 < lines.length) {
        const tail = lines[++i]!;
        chunks.push(tail.slice(0, tail.indexOf('"""')));
      }
      values[key] = chunks.join('\n');
      continue;
    }
    const match = /^([a-zA-Z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const value = match[2]!.trim();
    if (value.startsWith('[')) {
      const inner = value.slice(1, value.endsWith(']') ? -1 : undefined);
      values[key] = inner
        .split(',')
        .map((part) => unquote(part.trim()))
        .filter(Boolean);
    } else {
      values[key] = unquote(value);
    }
  }
  const declaration: AgentDeclaration = {
    name: typeof values.name === 'string' && values.name ? values.name : fallbackName,
    description:
      typeof values.description === 'string' && values.description
        ? values.description
        : `Imported Codex agent ${fallbackName}`,
    mode: 'subagent',
    role: 'explore',
    ...(Array.isArray(values.tools) ? { tools: values.tools } : {}),
    ...(typeof values.model === 'string' && values.model ? { model: values.model } : {}),
    omitProjectInstructions: true,
  };
  const body =
    (typeof values.developer_instructions === 'string' && values.developer_instructions.trim()) ||
    (typeof values.instructions === 'string' && values.instructions.trim()) ||
    `You are the ${declaration.name} subagent. ${declaration.description}`;
  return { content: serializeAgentDocument(declaration, body), convertedFrom: 'toml' };
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return value;
}

/** 将已校验声明序列化为规范 Markdown；导入统一写这一份，避免透传未知/可执行字段。 */
export function serializeAgentDocument(declaration: AgentDeclaration, body: string): string {
  const header: string[] = [
    `name: ${declaration.name}`,
    `description: ${quoteScalar(declaration.description)}`,
    `mode: ${declaration.mode}`,
    `role: ${declaration.role}`,
  ];
  if (declaration.tools?.length) header.push(`tools: [${declaration.tools.join(', ')}]`);
  if (declaration.disallowedTools?.length)
    header.push(`disallowedTools: [${declaration.disallowedTools.join(', ')}]`);
  if (declaration.model) header.push(`model: ${quoteScalar(declaration.model)}`);
  if (declaration.effort) header.push(`effort: ${declaration.effort}`);
  if (declaration.skills?.length) header.push(`skills: [${declaration.skills.join(', ')}]`);
  if (declaration.isolation && declaration.isolation !== 'inherit')
    header.push(`isolation: ${declaration.isolation}`);
  if (declaration.maxSteps) header.push(`maxSteps: ${declaration.maxSteps}`);
  header.push(`omitProjectInstructions: ${declaration.omitProjectInstructions === true}`);
  return `---\n${header.join('\n')}\n---\n${body.trim()}\n`;
}

function quoteScalar(value: string): string {
  const needsQuote =
    value === '' ||
    /^\s|\s$/.test(value) ||
    /[:#[\]{},&*!|>'"%@`\r\n\t]/.test(value) ||
    /^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/.test(value);
  return needsQuote ? JSON.stringify(value) : value;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}
