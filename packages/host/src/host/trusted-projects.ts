/** @fileoverview 双端统一跨项目授权解析器、两阶段会话检索与跨项目文件只读片段读取器。 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CrossProjectSessionCatalog,
  KapibalaError,
  MAIN_BRANCH_ID,
  MAX_REFERENCE_BYTES_PER_RECORD,
  MAX_REFERENCE_CHARS_PER_RECORD,
  type SessionCatalogEntry,
  computeProjectKey,
  isPathInside,
  isSamePath,
  normalizeDriveLetter,
} from '@kiturone/kapibala';
import { collectConfiguredSecrets } from './model-bindings.js';
import { redactText, sanitizeDisplayText } from './redaction.js';
import { getGlobalSettingsPath, loadSettings } from './settings.js';

/** 跨项目文件引用相关硬预算常量。 */
export const MAX_FILE_REFERENCE_FILE_BYTES = 1024 * 1024;
export const DEFAULT_FILE_REFERENCE_MAX_LINES = 200;
export const DEFAULT_FILE_REFERENCE_MAX_CHARS = MAX_REFERENCE_CHARS_PER_RECORD;
export const DEFAULT_FILE_REFERENCE_MAX_BYTES = MAX_REFERENCE_BYTES_PER_RECORD;
/** 面向协议、日志与 UI 的安全项目摘要（彻底剥离物理绝对路径）。 */
export interface PublicTrustedProjectInfo {
  readonly projectKey: string;
  readonly displayName: string;
  readonly isCurrent: boolean;
}
/** 经物理路径复核的可信项目元数据（`physicalRoot` 仅限宿主进程内使用，严禁上 wire）。 */
export interface TrustedProjectEntry extends PublicTrustedProjectInfo {
  readonly physicalRoot: string;
  readonly sessionBucketDir: string;
}
/** 可信项目解析选项；缺省读取当前用户主目录全局配置与会话目录。 */
export interface TrustedProjectsResolveOptions {
  readonly currentProjectRoot?: string;
  readonly homeDir?: string;
  readonly sessionsDir?: string;
}
/** 跨项目会话检索作用域。 */
export type CrossProjectSearchScope = 'current' | 'trusted';
/** 跨项目会话两阶段检索请求。 */
export interface CrossProjectSessionSearchRequest extends TrustedProjectsResolveOptions {
  readonly currentProjectRoot: string;
  readonly query?: string;
  readonly scope?: CrossProjectSearchScope;
  readonly excludeSessionId?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}
/** 跨项目会话检索结果项（严禁含绝对路径；跨项目项严禁携带正文 snippet）。 */
export interface CrossProjectSessionSearchItem {
  readonly sessionId: string;
  readonly sourceProjectKey: string;
  readonly projectDisplayName: string;
  readonly isCurrentProject: boolean;
  readonly isSubdirectoryOfCurrent: boolean;
  readonly title: string;
  readonly lastActivityAt: number;
  readonly messageCount: number;
  readonly branchId: string;
  readonly latestRecordId?: string;
  readonly matchSource: 'recent' | 'title' | 'body';
  readonly snippet?: string;
}
/** 跨项目会话检索分页响应。 */
export interface CrossProjectSessionSearchResult {
  readonly items: readonly CrossProjectSessionSearchItem[];
  readonly total: number;
  readonly nextOffset?: number;
  readonly hasOtherTrustedHits?: boolean;
  readonly partial: boolean;
  readonly partialReasons?: readonly string[];
}
/** 跨项目文件/行段只读读取请求。 */
export interface ReadTrustedProjectFileSnippetRequest extends TrustedProjectsResolveOptions {
  readonly sourceProjectKey?: string;
  readonly relativePath: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly maxChars?: number;
  readonly maxBytes?: number;
  readonly maxFileBytes?: number;
  readonly redact?: (text: string) => string;
  readonly extraSecrets?: readonly string[];
}
/** 跨项目文件/行段只读脱敏片段快照（不含裸绝对路径）。 */
export interface TrustedProjectFileSnippet {
  readonly sourceProjectKey: string;
  readonly projectDisplayName: string;
  readonly isCrossProject: boolean;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly contentDigest: string;
}
/** 双项目联合脱敏器配置。 */
export interface DualProjectRedactorOptions {
  readonly currentProjectRoot?: string;
  readonly sourceProjectRoot?: string;
  readonly homeDir?: string;
  readonly extraSecrets?: readonly string[];
  readonly extraRedact?: (text: string) => string;
}

const SAFE_MSG = {
  REFERENCE_PROJECT_MISMATCH: '目标项目未获信任或路径身份已变更',
  REFERENCE_BUDGET_EXCEEDED: '引用分页或预算参数无效',
  REFERENCE_FILE_FORBIDDEN: '引用路径越界或受安全策略禁止读取',
  REFERENCE_FILE_NOT_FOUND: '被引用的文件不存在或不可访问',
  REFERENCE_FILE_TOO_LARGE: '被引用文件体积超过上限',
  REFERENCE_FILE_BINARY: '暂不支持以文本方式引用二进制文件',
  REFERENCE_INVALID_LINE_RANGE: '引用的文件行号范围无效',
} as const;
const BINARY_HEX = ['89504e47', 'ffd8ff', '25504446', '504b0304', '7f454c46', '0061736d', '1f8b'];
const err = (code: keyof typeof SAFE_MSG, msg: string) =>
  new KapibalaError(msg, { code, safeMessage: SAFE_MSG[code], retryPolicy: 'after_user_action' });
const hasGit = (rel: string) => rel.split(/[\\/]+/).some((s) => s.toLowerCase() === '.git');
const samePath = (a: string, b: string) => {
  try {
    return isSamePath(a, b);
  } catch {
    return false;
  }
};
const posInt = (v: number | undefined, fb: number) => {
  if (v === undefined) return fb;
  if (!Number.isSafeInteger(v) || v < 1) throw err('REFERENCE_BUDGET_EXCEEDED', `Invalid: ${v}`);
  return v;
};

const resolvePaths = (opts: TrustedProjectsResolveOptions) => {
  const homeDir = opts.homeDir ?? os.homedir();
  const sessionsDir = opts.sessionsDir
    ? path.resolve(opts.sessionsDir)
    : path.join(homeDir, '.kapibala', 'sessions');
  return { homeDir, sessionsDir };
};

/** 将内部可信项目项投影为可安全上 wire 的公开摘要（剥离物理绝对路径）。 */
export const toPublicTrustedProjectInfo = (e: TrustedProjectEntry): PublicTrustedProjectInfo => ({
  projectKey: e.projectKey,
  displayName: e.displayName,
  isCurrent: e.isCurrent,
});

/** 列出经 `fs.realpathSync.native` 实时复核的授权项目（当前项目 + 全局 `trustedProjects`，同名自动消歧）。 */
export function listVerifiedTrustedProjects(
  opts: TrustedProjectsResolveOptions = {},
): TrustedProjectEntry[] {
  const { homeDir, sessionsDir } = resolvePaths(opts);
  const byKey = new Map<string, { physicalRoot: string; isCurrent: boolean }>();
  const cur = opts.currentProjectRoot ? verifyDir(opts.currentProjectRoot, false) : undefined;
  if (cur) byKey.set(computeProjectKey(cur), { physicalRoot: cur, isCurrent: true });
  try {
    const file = getGlobalSettingsPath(homeDir);
    const parsed = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
    for (const raw of Array.isArray(parsed?.trustedProjects) ? parsed.trustedProjects : []) {
      const real = typeof raw === 'string' ? verifyDir(raw.trim(), true) : undefined;
      if (real && !byKey.has(computeProjectKey(real)))
        byKey.set(computeProjectKey(real), { physicalRoot: real, isCurrent: false });
    }
  } catch {
    /* 全局配置损坏时 fail-closed。 */
  }
  const raw = Array.from(byKey.entries(), ([projectKey, meta]) => ({ projectKey, ...meta }));
  const names = buildDisplayNames(raw, homeDir);
  return raw.map((e) => ({
    ...e,
    displayName: names.get(e.projectKey) ?? path.basename(e.physicalRoot),
    sessionBucketDir: path.join(sessionsDir, e.projectKey),
  }));
}

/** 通过不透明 `sourceProjectKey` 反向解析已复核物理项目；未授信、撤权或路径替换返回 `undefined`。 */
export const resolveTrustedProjectRoot = (
  sourceProjectKey: string,
  opts: TrustedProjectsResolveOptions = {},
): TrustedProjectEntry | undefined => {
  const key = sourceProjectKey.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(key)
    ? listVerifiedTrustedProjects(opts).find((e) => e.projectKey === key)
    : undefined;
};

/** 将物理项目根正向映射为不透明项目摘要；未授权或目录缺失返回 `undefined`。 */
export const resolveProjectKeyForRoot = (
  projectRoot: string,
  opts: TrustedProjectsResolveOptions = {},
): PublicTrustedProjectInfo | undefined => {
  const real = verifyDir(projectRoot, false);
  const found = real
    ? listVerifiedTrustedProjects(opts).find((e) => e.projectKey === computeProjectKey(real))
    : undefined;
  return found ? toPublicTrustedProjectInfo(found) : undefined;
};

/** 严格解析引用目标授权项目；未授信、撤权或路径替换抛 `REFERENCE_PROJECT_MISMATCH`（零裸路径）。 */
export function resolveAuthorizedProjectForReference(
  params: TrustedProjectsResolveOptions & { readonly sourceProjectKey?: string },
): TrustedProjectEntry {
  const hit =
    params.sourceProjectKey !== undefined
      ? resolveTrustedProjectRoot(params.sourceProjectKey, params)
      : params.currentProjectRoot
        ? listVerifiedTrustedProjects(params).find((e) => e.isCurrent)
        : undefined;
  if (hit) return hit;
  throw err('REFERENCE_PROJECT_MISMATCH', `Unauthorized project: ${params.sourceProjectKey ?? ''}`);
}

/** 合并「源项目 + 当前项目」双方配置与额度池的已知敏感凭据；单方损坏时降级跳过该方。 */
export function collectDualProjectSecrets(opts: DualProjectRedactorOptions): string[] {
  const merged = new Set<string>();
  const roots = [opts.currentProjectRoot, opts.sourceProjectRoot].filter(
    (r, i, a): r is string => Boolean(r) && (i === 0 || !a[0] || !samePath(a[0], r!)),
  );
  for (const root of roots) {
    try {
      const cfg = loadSettings({ cwd: root, homeDir: opts.homeDir }).settings;
      for (const s of collectConfiguredSecrets(cfg, opts.homeDir)) if (s.length >= 4) merged.add(s);
    } catch {
      /* 单方配置损坏时保留其余可用凭据集。 */
    }
  }
  for (const s of opts.extraSecrets ?? []) if (s.length >= 4) merged.add(s);
  return [...merged];
}

/** 构造合并「源项目 + 当前项目」双方凭据与通用敏感规则的联合脱敏器。 */
export function createDualProjectRedactor(opts: DualProjectRedactorOptions) {
  const secrets = collectDualProjectSecrets(opts);
  return (text: string) => {
    const out = redactText(text, secrets);
    return opts.extraRedact ? opts.extraRedact(out) : out;
  };
}

/** 跨项目会话两阶段检索：空查询只查当前项目；有关键词时按 `scope` 检索，跨项目严禁暴露 snippet。 */
export async function searchTrustedProjectSessions(
  req: CrossProjectSessionSearchRequest,
): Promise<CrossProjectSessionSearchResult> {
  const { limit = 20, offset = 0 } = req;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw err('REFERENCE_BUDGET_EXCEEDED', `Invalid paging: ${offset}/${limit}`);
  if (req.signal?.aborted) {
    return { items: [], total: 0, partial: true, partialReasons: ['search_aborted'] };
  }
  const { homeDir, sessionsDir } = resolvePaths(req);
  const auth = listVerifiedTrustedProjects({
    currentProjectRoot: req.currentProjectRoot,
    homeDir,
    sessionsDir,
  });
  const cur = auth.find((e) => e.isCurrent);
  if (!cur) return { items: [], total: 0, partial: false };

  const cat = new CrossProjectSessionCatalog({ sessionsDir });
  const query = (req.query ?? '').trim();
  const scope: CrossProjectSearchScope = req.scope ?? 'trusted';
  const scan = async (p: TrustedProjectEntry) =>
    (await cat.scanSessions({ projectKey: p.projectKey, includeArchived: false })).filter(
      (e) =>
        e.conversationId !== req.excludeSessionId &&
        !e.archived &&
        samePath(e.projectRoot, p.physicalRoot),
    );
  const toRow = (
    e: SessionCatalogEntry,
    p: TrustedProjectEntry,
    matchSource: 'recent' | 'title' | 'body',
    title: string,
    snippet?: string,
  ): CrossProjectSessionSearchItem => ({
    sessionId: e.conversationId,
    sourceProjectKey: p.projectKey,
    projectDisplayName: p.displayName,
    isCurrentProject: p.isCurrent,
    isSubdirectoryOfCurrent: !p.isCurrent && isPathInside(cur.physicalRoot, p.physicalRoot),
    title,
    lastActivityAt: e.lastActivityAt,
    messageCount: e.messageCount,
    branchId: e.activeBranchId ?? MAIN_BRANCH_ID,
    ...(e.activeLeafId || e.revision ? { latestRecordId: e.activeLeafId ?? e.revision } : {}),
    matchSource,
    ...(p.isCurrent && snippet ? { snippet } : {}),
  });

  const reasons = new Set<string>();
  let partial = false;
  let hasOther: boolean | undefined;
  const matched: CrossProjectSessionSearchItem[] = [];

  if (!query) {
    const redact = createDualProjectRedactor({ currentProjectRoot: cur.physicalRoot, homeDir });
    for (const e of await scan(cur)) {
      matched.push(toRow(e, cur, 'recent', sanitizeDisplayText(redact(e.title), 120) ?? '新会话'));
    }
  } else {
    const terms = (query.match(/"([^"]+)"|\S+/g) ?? [])
      .map((t) => t.replace(/^"|"$/g, '').trim().toLowerCase())
      .filter(Boolean);
    const bodyQuery = (query.startsWith('re:') ? query.slice(3).trim() : query)
      .replace(/\b(project|branch|tag):/gi, '$1 ')
      .trim();
    const deadline = Date.now() + Math.max(100, req.timeoutMs ?? 5_000);

    const scanOne = async (p: TrustedProjectEntry, probe: boolean) => {
      if (req.signal?.aborted || Date.now() >= deadline) {
        partial = true;
        reasons.add(req.signal?.aborted ? 'search_aborted' : 'search_timeout');
        return false;
      }
      const entries = await scan(p);
      if (!entries.length) return false;
      const redact = createDualProjectRedactor({
        currentProjectRoot: cur.physicalRoot,
        sourceProjectRoot: p.isCurrent ? undefined : p.physicalRoot,
        homeDir,
      });
      const titleOf = (e: SessionCatalogEntry) =>
        sanitizeDisplayText(redact(e.title), 120) ?? '新会话';
      const seen = new Set<string>();
      const byId = new Map(entries.map((e) => [e.conversationId, e]));
      for (const e of entries) {
        const title = titleOf(e);
        if (terms.length && terms.every((t) => title.toLowerCase().includes(t))) {
          if (probe) return true;
          seen.add(e.conversationId);
          matched.push(toRow(e, p, 'title', title));
        }
      }
      const rem = deadline - Date.now();
      if (rem <= 0 || !bodyQuery) return false;
      try {
        const body = await cat.search(bodyQuery, {
          project: p.physicalRoot,
          includeArchived: false,
          limit: probe ? 5 : 100,
          timeoutMs: rem,
          signal: req.signal,
        });
        if (body.isPartial && !probe) {
          partial = true;
          for (const r of body.partialReasons ?? []) reasons.add(r);
        }
        for (const hit of body.hits) {
          const e = seen.has(hit.conversationId) ? undefined : byId.get(hit.conversationId);
          if (!e) continue;
          if (probe) return true;
          seen.add(hit.conversationId);
          const snippet = p.isCurrent ? sanitizeDisplayText(redact(hit.snippet), 160) : undefined;
          matched.push(toRow(e, p, 'body', titleOf(e), snippet));
        }
      } catch {
        if (!probe) {
          partial = true;
          reasons.add('body_search_failed');
        }
      }
      return false;
    };

    for (const p of scope === 'current' ? [cur] : auth) {
      await scanOne(p, false);
      if (req.signal?.aborted || Date.now() >= deadline) break;
    }
    const score = (i: CrossProjectSessionSearchItem) =>
      (i.isCurrentProject ? 0 : i.isSubdirectoryOfCurrent ? 10 : 20) +
      (i.matchSource === 'title' ? 0 : i.matchSource === 'recent' ? 1 : 2);
    matched.sort(
      (a, b) =>
        score(a) - score(b) ||
        b.lastActivityAt - a.lastActivityAt ||
        a.sessionId.localeCompare(b.sessionId),
    );
    if (scope === 'current' && !req.signal?.aborted) {
      hasOther = false;
      for (const p of auth) {
        if (
          !p.isCurrent &&
          !req.signal?.aborted &&
          Date.now() < deadline &&
          (await scanOne(p, true))
        ) {
          hasOther = true;
          break;
        }
      }
    }
  }
  const items = matched.slice(offset, offset + limit);
  return {
    items,
    total: matched.length,
    ...(offset + items.length < matched.length ? { nextOffset: offset + items.length } : {}),
    ...(hasOther !== undefined ? { hasOtherTrustedHits: hasOther } : {}),
    partial,
    ...(reasons.size ? { partialReasons: [...reasons] } : {}),
  };
}

/** 只读读取可信项目内文本文件或行段，拒绝 `..`、越界软链、`.git/**`、二进制与超限体积，联合双项目脱敏。 */
export function readTrustedProjectFileSnippet(
  req: ReadTrustedProjectFileSnippetRequest,
): TrustedProjectFileSnippet {
  const project = resolveAuthorizedProjectForReference(req);
  const raw = req.relativePath;
  const segs = typeof raw === 'string' ? raw.split(/[\\/]+/).filter((s) => s && s !== '.') : [];
  if (
    typeof raw !== 'string' ||
    !raw.trim() ||
    /[\0]|^[a-zA-Z]:/.test(raw) ||
    path.isAbsolute(raw) ||
    !segs.length ||
    segs.includes('..') ||
    hasGit(raw)
  )
    throw err('REFERENCE_FILE_FORBIDDEN', 'Invalid or forbidden file path');
  const rel = segs.join('/');
  const candidate = path.resolve(project.physicalRoot, rel);
  if (!isPathInside(project.physicalRoot, candidate))
    throw err('REFERENCE_FILE_FORBIDDEN', 'Path escapes root');

  let realPath: string;
  try {
    const isLink = fs.lstatSync(candidate).isSymbolicLink();
    try {
      realPath = normalizeDriveLetter(fs.realpathSync.native(candidate));
    } catch {
      throw err(isLink ? 'REFERENCE_FILE_FORBIDDEN' : 'REFERENCE_FILE_NOT_FOUND', rel);
    }
  } catch (e) {
    if (e instanceof KapibalaError) throw e;
    throw err('REFERENCE_FILE_NOT_FOUND', rel);
  }
  const maxFileBytes = posInt(req.maxFileBytes, MAX_FILE_REFERENCE_FILE_BYTES);
  let rawBuf: Buffer;
  const fd = fs.openSync(realPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (
      !isPathInside(project.physicalRoot, realPath) ||
      hasGit(path.relative(project.physicalRoot, realPath)) ||
      !stat.isFile()
    )
      throw err('REFERENCE_FILE_FORBIDDEN', 'Symlink escape, .git, or non-regular file');
    if (stat.size > maxFileBytes) throw err('REFERENCE_FILE_TOO_LARGE', 'File exceeds size limit');
    const buf = Buffer.allocUnsafe(maxFileBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxFileBytes) throw err('REFERENCE_FILE_TOO_LARGE', 'File grew beyond limit');
    rawBuf = buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }

  const lines = decodeUtf8Text(rawBuf).replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const { startLine: reqS, endLine: reqE } = req;
  if (
    [reqS, reqE].some((v) => v !== undefined && (!Number.isSafeInteger(v) || v < 1)) ||
    (reqS !== undefined && reqE !== undefined && reqE < reqS)
  )
    throw err('REFERENCE_INVALID_LINE_RANGE', 'Invalid line range');
  const startLine = lines.length ? (reqS ?? 1) : 0;
  if (lines.length && startLine > lines.length)
    throw err('REFERENCE_INVALID_LINE_RANGE', 'startLine out of range');
  const endLine = lines.length
    ? Math.min(reqE ?? reqS ?? DEFAULT_FILE_REFERENCE_MAX_LINES, lines.length)
    : 0;
  const selected = lines.length ? lines.slice(startLine - 1, endLine).join('\n') : '';

  const redactor = createDualProjectRedactor({
    currentProjectRoot: req.currentProjectRoot,
    sourceProjectRoot: project.physicalRoot,
    homeDir: req.homeDir,
    extraSecrets: req.extraSecrets,
    extraRedact: req.redact,
  });
  const clean = redactor(selected).replace(/\p{Cc}/gu, (c) => (c === '\n' || c === '\t' ? c : ' '));
  const maxC = Math.min(
    posInt(req.maxChars, DEFAULT_FILE_REFERENCE_MAX_CHARS),
    DEFAULT_FILE_REFERENCE_MAX_CHARS,
  );
  const maxB = Math.min(
    posInt(req.maxBytes, DEFAULT_FILE_REFERENCE_MAX_BYTES),
    DEFAULT_FILE_REFERENCE_MAX_BYTES,
  );
  const clipped = clipText(clean, maxC, maxB);
  return {
    sourceProjectKey: project.projectKey,
    projectDisplayName: project.displayName,
    isCrossProject: Boolean(
      req.currentProjectRoot && !samePath(req.currentProjectRoot, project.physicalRoot),
    ),
    relativePath: rel,
    startLine,
    endLine,
    totalLines: lines.length,
    text: clipped.text,
    truncated: clipped.truncated || (reqE === undefined && endLine < lines.length),
    contentDigest: createHash('sha256').update(clipped.text, 'utf8').digest('hex').slice(0, 16),
  };
}

// ── 内部辅助 ─────────────────────────────────────────────────────────────────

function verifyDir(rawPath: string, strictIdentity: boolean): string | undefined {
  if (!rawPath || !path.isAbsolute(rawPath)) return undefined;
  const norm = normalizeDriveLetter(path.normalize(rawPath));
  try {
    if (strictIdentity && fs.lstatSync(norm).isSymbolicLink()) return undefined;
    const real = normalizeDriveLetter(fs.realpathSync.native(norm));
    if (!fs.statSync(real).isDirectory()) return undefined;
    return strictIdentity && computeProjectKey(real) !== computeProjectKey(norm) ? undefined : real;
  } catch {
    return undefined;
  }
}

function buildDisplayNames(
  entries: readonly { projectKey: string; physicalRoot: string }[],
  homeDir: string,
): Map<string, string> {
  const homeBase = path.basename(path.resolve(homeDir)).toLowerCase();
  const baseOf = (e: { projectKey: string; physicalRoot: string }) =>
    path.basename(e.physicalRoot) || e.projectKey.slice(0, 8);
  const labels = entries.map((e) => {
    const base = baseOf(e);
    if (entries.filter((x) => baseOf(x).toLowerCase() === base.toLowerCase()).length === 1)
      return { key: e.projectKey, label: base };
    const segs = e.physicalRoot
      .slice(path.parse(e.physicalRoot).root.length)
      .split(/[\\/]+/)
      .filter((s) => s && s.toLowerCase() !== homeBase);
    return { key: e.projectKey, label: segs.length >= 2 ? `${segs.at(-2)}/${segs.at(-1)}` : base };
  });
  return new Map(
    labels.map((item) => {
      const dup = labels.filter((x) => x.label.toLowerCase() === item.label.toLowerCase()).length;
      return [item.key, dup > 1 ? `${item.label} #${item.key.slice(0, 6)}` : item.label];
    }),
  );
}

function decodeUtf8Text(buf: Buffer): string {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  const head = sample.subarray(0, 4).toString('hex');
  let ctrl = 0;
  for (const b of sample) if (b < 0x09 || (b >= 0x0e && b <= 0x1f)) ctrl++;
  if (
    BINARY_HEX.some((s) => head.startsWith(s)) ||
    sample.includes(0) ||
    (sample.length && ctrl / sample.length > 0.1)
  )
    throw err('REFERENCE_FILE_BINARY', 'Binary content');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw err('REFERENCE_FILE_BINARY', 'Invalid UTF-8');
  }
}

function clipText(text: string, maxChars: number, maxBytes: number) {
  const pts = Array.from(text);
  if (pts.length <= maxChars && Buffer.byteLength(text, 'utf8') <= maxBytes)
    return { text, truncated: false };
  const marker = `…（文件内容已裁剪，原文共 ${pts.length} 字符）…`;
  const maxC = Math.max(0, maxChars - Array.from(marker).length - 1);
  const maxB = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8') - 1);
  let body = '';
  for (let i = 0, b = 0; i < pts.length && i < maxC; i++) {
    b += Buffer.byteLength(pts[i]!, 'utf8');
    if (b > maxB) break;
    body += pts[i]!;
  }
  return { text: body ? `${body}\n${marker}` : marker, truncated: true };
}
