/**
 * @fileoverview 桌面端跨项目引用、文件片段读取与拖拽文件安全解析处理器（从 `collaboration-bridge.ts` 拆出以严守单文件 600 行上限）。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  CrossProjectSessionCatalog,
  SessionReferenceReader,
  computeProjectKey,
  isPathInside,
  isSamePath,
} from '@kiturone/kapibala';
import {
  type HostObservabilityHub,
  sanitizeDisplayText,
  v0116HostApi,
} from '@kiturone/kapibala-host/internal';
import { LIMITS, type Output, type Params } from '../shared/contracts.js';
import type { Workspaces } from './workspaces.js';

const {
  MAX_FILE_REFERENCE_FILE_BYTES,
  createDualProjectRedactor,
  listVerifiedTrustedProjects,
  readTrustedProjectFileSnippet,
  resolveAuthorizedProjectForReference,
  searchTrustedProjectSessions,
} = v0116HostApi;

/** 跨项目引用处理器最小宿主依赖。 */
export interface DesktopReferenceBridgeDeps {
  readonly workspaces: Workspaces;
  readonly observability: HostObservabilityHub;
  readonly captureRedactor: (workspaceId: string) => (text: string) => string;
}

const BINARY_PREFIXES = [
  '89504e47',
  'ffd8ff',
  '25504446',
  '504b0304',
  '7f454c46',
  '0061736d',
  '1f8b',
];

function isLikelyBinaryFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    if (read === 0) return false;
    const head = buf.subarray(0, read);
    const hex = head.subarray(0, 4).toString('hex').toLowerCase();
    if (BINARY_PREFIXES.some((sig) => hex.startsWith(sig))) return true;
    for (let i = 0; i < read; i++) {
      if (head[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function hasGitSegment(relPath: string): boolean {
  return relPath.split(/[\\/]+/).some((seg) => seg.toLowerCase() === '.git');
}

/** 处理 `reference.candidates`（兼容同项目并支持 `scope: 'trusted'` 跨项目候选）。 */
export async function handleDesktopReferenceCandidates(
  deps: DesktopReferenceBridgeDeps,
  p: Params<'reference.candidates'>,
): Promise<Output<'reference.candidates'>> {
  const ws = deps.workspaces.get(p.workspaceId, true);
  const redact = deps.captureRedactor(p.workspaceId);
  if (p.scope === 'trusted' || p.offset !== undefined || p.excludeSessionId) {
    const res = await searchTrustedProjectSessions({
      currentProjectRoot: ws.root,
      homeDir: deps.workspaces.home,
      scope: p.scope ?? 'current',
      ...(p.limit !== undefined ? { limit: p.limit } : {}),
      ...(p.offset !== undefined ? { offset: p.offset } : {}),
      ...(p.excludeSessionId ? { excludeSessionId: p.excludeSessionId } : {}),
    });
    return {
      items: res.items.map((item) => ({
        sessionId: item.sessionId,
        title: sanitizeDisplayText(redact(item.title), 200) ?? '',
        lastActivityAt: item.lastActivityAt,
        messageCount: item.messageCount,
        sourceProjectKey: item.sourceProjectKey,
        projectDisplayName: item.projectDisplayName,
        isCurrentProject: item.isCurrentProject,
        branchId: item.branchId,
        ...(item.latestRecordId ? { latestRecordId: item.latestRecordId } : {}),
      })),
      total: res.total,
      ...(res.nextOffset !== undefined ? { nextOffset: res.nextOffset } : {}),
      ...(res.hasOtherTrustedHits !== undefined
        ? { hasOtherTrustedHits: res.hasOtherTrustedHits }
        : {}),
    };
  }
  const reader = new SessionReferenceReader({
    homeDirectory: deps.workspaces.home,
    maxReadBytes: LIMITS.history,
  });
  const items = await reader.listCandidates({
    projectRoot: ws.root,
    ...(p.limit !== undefined ? { limit: p.limit } : {}),
  });
  const currentKey = computeProjectKey(ws.root);
  return {
    items: items.map((item) => ({
      sessionId: item.sessionId,
      title: sanitizeDisplayText(redact(item.title), 200) ?? '',
      lastActivityAt: item.lastActivityAt,
      messageCount: item.messageCount,
      ...(item.delegation ? { isDelegation: true } : {}),
      sourceProjectKey: currentKey,
      projectDisplayName: ws.name,
      isCurrentProject: true,
    })),
  };
}

/** 处理 `reference.search`（两阶段跨项目检索，跨项目条目严禁预渲染正文 snippet）。 */
export async function handleDesktopReferenceSearch(
  deps: DesktopReferenceBridgeDeps,
  p: Params<'reference.search'>,
): Promise<Output<'reference.search'>> {
  const ws = deps.workspaces.get(p.workspaceId, true);
  const redact = deps.captureRedactor(p.workspaceId);
  if (p.scope === 'trusted') {
    const res = await searchTrustedProjectSessions({
      currentProjectRoot: ws.root,
      homeDir: deps.workspaces.home,
      query: p.query,
      scope: 'trusted',
      ...(p.limit !== undefined ? { limit: p.limit } : {}),
      ...(p.offset !== undefined ? { offset: p.offset } : {}),
      ...(p.excludeSessionId ? { excludeSessionId: p.excludeSessionId } : {}),
    });
    return {
      hits: res.items.map((item) => ({
        sessionId: item.sessionId,
        title: sanitizeDisplayText(redact(item.title), 200) ?? '',
        branchId: item.branchId,
        ...(item.latestRecordId ? { recordId: item.latestRecordId } : {}),
        ...(item.isCurrentProject && item.snippet
          ? { snippet: sanitizeDisplayText(redact(item.snippet), 400) ?? '' }
          : {}),
        timestamp: item.lastActivityAt,
        sourceProjectKey: item.sourceProjectKey,
        projectDisplayName: item.projectDisplayName,
        isCurrentProject: item.isCurrentProject,
        isSubdirectoryOfCurrent: item.isSubdirectoryOfCurrent,
        lastActivityAt: item.lastActivityAt,
        messageCount: item.messageCount,
        ...(item.latestRecordId ? { latestRecordId: item.latestRecordId } : {}),
        matchSource: item.matchSource,
      })),
      total: res.total,
      ...(res.nextOffset !== undefined ? { nextOffset: res.nextOffset } : {}),
      ...(res.hasOtherTrustedHits !== undefined
        ? { hasOtherTrustedHits: res.hasOtherTrustedHits }
        : {}),
      partial: res.partial,
      ...(res.partialReasons ? { partialReasons: [...res.partialReasons] } : {}),
    };
  }
  const sanitizedQuery = p.query.trim().startsWith('re:')
    ? p.query
    : p.query.replace(/\bproject:\S+/gi, '').trim();
  if (!sanitizedQuery) return { hits: [] };
  const catalog = new CrossProjectSessionCatalog({ homeDirectory: deps.workspaces.home });
  const res = await catalog.search(sanitizedQuery, {
    project: ws.root,
    limit: p.limit ?? 20,
  });
  const matchedHits = res.hits.filter((hit) => isSamePath(hit.projectRoot, ws.root));
  if (matchedHits.length === 0) return { hits: [] };
  const reader = new SessionReferenceReader({
    homeDirectory: deps.workspaces.home,
    maxReadBytes: LIMITS.history,
  });
  const uniqueSessionIds = [...new Set(matchedHits.map((hit) => hit.conversationId))];
  const titleBySession = new Map<string, string>();
  await Promise.all(
    uniqueSessionIds.map(async (sessionId) => {
      try {
        const meta = await reader.read({ projectRoot: ws.root, sessionId, limit: 1 });
        const title = meta.title ? sanitizeDisplayText(redact(meta.title), 200) : undefined;
        titleBySession.set(sessionId, title ?? sessionId.slice(0, 8));
      } catch {
        titleBySession.set(sessionId, sessionId.slice(0, 8));
      }
    }),
  );
  const currentKey = computeProjectKey(ws.root);
  return {
    hits: matchedHits.map((hit) => ({
      sessionId: hit.conversationId,
      title: titleBySession.get(hit.conversationId) ?? hit.conversationId.slice(0, 8),
      recordId: hit.recordId,
      branchId: hit.branchId,
      role: hit.role,
      snippet: sanitizeDisplayText(redact(hit.snippet), 400) ?? '',
      timestamp: hit.timestamp,
      sourceProjectKey: currentKey,
      projectDisplayName: ws.name,
      isCurrentProject: true,
      matchSource: 'body',
    })),
  };
}

/** 处理 `reference.read`（支持跨项目 `sourceProjectKey` 复核、双项目联合脱敏与 `untilRecordId` 冻结）。 */
export async function handleDesktopReferenceRead(
  deps: DesktopReferenceBridgeDeps,
  p: Params<'reference.read'>,
): Promise<Output<'reference.read'>> {
  const ws = deps.workspaces.get(p.workspaceId, true);
  const authorized = p.sourceProjectKey
    ? resolveAuthorizedProjectForReference({
        currentProjectRoot: ws.root,
        sourceProjectKey: p.sourceProjectKey,
        homeDir: deps.workspaces.home,
      })
    : undefined;
  const targetRoot = authorized ? authorized.physicalRoot : ws.root;
  const isCrossProject = Boolean(authorized && !authorized.isCurrent);
  const dualRedact = createDualProjectRedactor({
    currentProjectRoot: ws.root,
    sourceProjectRoot: targetRoot,
    homeDir: deps.workspaces.home,
    extraRedact: deps.captureRedactor(p.workspaceId),
  });
  const reader = new SessionReferenceReader({
    homeDirectory: deps.workspaces.home,
    maxReadBytes: LIMITS.history,
  });
  const readResult = await reader.read({
    projectRoot: targetRoot,
    sessionId: p.sessionId,
    ...(p.recordIds ? { recordIds: p.recordIds } : {}),
    ...(p.branchId !== undefined ? { branchId: p.branchId } : {}),
    ...(p.limit !== undefined ? { limit: p.limit } : {}),
    ...(p.untilRecordId ? { untilRecordId: p.untilRecordId } : {}),
  });
  if (isCrossProject && authorized) {
    await deps.observability.logger
      .recordAudit({
        level: 'info',
        domain: 'host.collaboration',
        event: 'reference.cross_project_read',
        sessionId: p.sessionId,
        fields: { sourceProjectKey: authorized.projectKey, count: readResult.records.length },
      })
      .catch(() => {});
  }
  const title = readResult.title
    ? sanitizeDisplayText(dualRedact(readResult.title), 200)
    : undefined;
  return {
    sessionId: readResult.sessionId,
    ...(title ? { title } : {}),
    branchId: readResult.branchId,
    records: readResult.records.map((rec) => ({
      recordId: rec.recordId,
      role: rec.role,
      branchId: rec.branchId,
      timestamp: rec.timestamp,
      text: dualRedact(rec.text),
      truncated: rec.truncated,
    })),
    ...(readResult.partial ? { partial: readResult.partial } : {}),
    ...(authorized
      ? {
          sourceProjectKey: authorized.projectKey,
          projectDisplayName: authorized.displayName,
          isCrossProject,
        }
      : {}),
  };
}

/** 处理 `reference.readFile`（跨项目文件/行段只读读取并联合双项目脱敏）。 */
export async function handleDesktopReferenceReadFile(
  deps: DesktopReferenceBridgeDeps,
  p: Params<'reference.readFile'>,
): Promise<Output<'reference.readFile'>> {
  const ws = deps.workspaces.get(p.workspaceId, true);
  const snippet = readTrustedProjectFileSnippet({
    currentProjectRoot: ws.root,
    homeDir: deps.workspaces.home,
    ...(p.sourceProjectKey ? { sourceProjectKey: p.sourceProjectKey } : {}),
    relativePath: p.relativePath,
    ...(p.startLine !== undefined ? { startLine: p.startLine } : {}),
    ...(p.endLine !== undefined ? { endLine: p.endLine } : {}),
    redact: deps.captureRedactor(p.workspaceId),
  });
  if (snippet.isCrossProject) {
    await deps.observability.logger
      .recordAudit({
        level: 'info',
        domain: 'host.collaboration',
        event: 'reference.cross_project_read',
        sessionId: p.workspaceId,
        fields: { sourceProjectKey: snippet.sourceProjectKey, count: 1 },
      })
      .catch(() => {});
  }
  return snippet;
}

/** 处理 `reference.resolveFiles`：校验拖拽路径归属当前/已信任项目，仅返回不透明 `sourceProjectKey + relativePath`。 */
export function handleDesktopReferenceResolveFiles(
  deps: DesktopReferenceBridgeDeps,
  p: Params<'reference.resolveFiles'>,
): Output<'reference.resolveFiles'> {
  const ws = deps.workspaces.get(p.workspaceId, true);
  const trusted = listVerifiedTrustedProjects({
    currentProjectRoot: ws.root,
    homeDir: deps.workspaces.home,
  });
  const candidates: Array<{ raw: string; isRelative: boolean }> = [
    ...(p.hostPaths ?? []).map((raw) => ({ raw, isRelative: false })),
    ...(p.relativePaths ?? []).map((raw) => ({ raw, isRelative: true })),
  ].slice(0, 16);

  const items: Output<'reference.resolveFiles'>['items'] = [];
  const rejected: Output<'reference.resolveFiles'>['rejected'] = [];

  for (const entry of candidates) {
    const baseName = path.basename(entry.raw) || 'file';
    try {
      const targetAbs = entry.isRelative
        ? path.resolve(ws.root, entry.raw)
        : path.resolve(entry.raw);
      let realFile: string;
      try {
        realFile = fs.realpathSync.native(targetAbs);
      } catch {
        rejected.push({
          name: baseName,
          code: 'REFERENCE_FILE_FORBIDDEN',
          message: '文件位于当前工作区及已信任项目之外或无法访问，已拒绝引用',
        });
        continue;
      }
      const owner = trusted.find((proj) => isPathInside(realFile, proj.physicalRoot));
      if (!owner) {
        rejected.push({
          name: baseName,
          code: 'REFERENCE_FILE_FORBIDDEN',
          message: '文件位于当前工作区及已信任项目之外或无法访问，已拒绝引用',
        });
        continue;
      }
      const rel = path.relative(owner.physicalRoot, realFile).replaceAll('\\', '/');
      if (!rel || rel.startsWith('..') || hasGitSegment(rel)) {
        rejected.push({
          name: baseName,
          code: 'REFERENCE_FILE_FORBIDDEN',
          message: '禁止引用越界路径或 .git 目录内文件',
        });
        continue;
      }
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) {
        rejected.push({
          name: baseName,
          code: 'REFERENCE_FILE_FORBIDDEN',
          message: '仅支持引用普通文本或代码文件，不支持目录',
        });
        continue;
      }
      if (stat.size > MAX_FILE_REFERENCE_FILE_BYTES) {
        rejected.push({
          name: baseName,
          code: 'REFERENCE_FILE_TOO_LARGE',
          message: '文件体积超过 1 MiB 文本引用上限',
        });
        continue;
      }
      if (isLikelyBinaryFile(realFile)) {
        rejected.push({
          name: baseName,
          code: 'REFERENCE_FILE_BINARY',
          message: '暂不支持以文本方式引用二进制文件',
        });
        continue;
      }
      items.push({
        sourceProjectKey: owner.projectKey,
        projectDisplayName: owner.displayName,
        isCrossProject: !owner.isCurrent,
        relativePath: rel,
        fileName: path.basename(rel),
        byteLength: stat.size,
      });
    } catch {
      rejected.push({
        name: baseName,
        code: 'REFERENCE_FILE_FORBIDDEN',
        message: '文件位于当前工作区及已信任项目之外或无法访问，已拒绝引用',
      });
    }
  }
  return { items, rejected };
}
