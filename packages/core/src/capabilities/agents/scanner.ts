import fs from 'node:fs/promises';
import path from 'node:path';
import {
  compareSkillPaths,
  isWithinSkillRoot,
  readBoundedSkillText,
  skillDigest,
} from '../skills/scanner.js';
import { parseAgentDocument } from './frontmatter.js';
import { AGENT_LIMITS, type AgentMetadata, type AgentRoot, type AgentScanResult } from './types.js';

/** 单根扫描的候选文件描述；只接受 `<name>.md` 与 `<name>/AGENT.md` 两种布局。 */
interface AgentCandidate {
  lexicalPath: string;
  expectedName: string;
}

/**
 * 在授权边界内发现声明式代理；项目根默认不可信，实体仍返回但标记不可用供设置页诊断。
 *
 * 约束：
 * - 只扫描根目录一层，不递归厂商私有目录，避免隐式扩大发现面；
 * - 文件与目录链接必须解析到授权边界内，逃逸只记诊断；
 * - 单文件坏格式不抛出，转换为 `AGENT_INVALID` 诊断并继续其他候选。
 */
export async function scanAgentRoot(
  root: AgentRoot,
  signal?: AbortSignal,
): Promise<AgentScanResult> {
  const result: AgentScanResult = { agents: [], diagnostics: [] };
  const diagnose = (code: string, target: string, message: string) =>
    result.diagnostics.push({ code, level: 'warn', path: target, message });

  let realRoot: string;
  let boundary: string;
  try {
    realRoot = await fs.realpath(root.path);
    boundary = root.boundary ? await fs.realpath(root.boundary) : realRoot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      diagnose('AGENT_SCAN_FAILED', root.path, '无法解析代理扫描根');
    return result;
  }
  if (!isWithinSkillRoot(boundary, realRoot)) {
    diagnose('AGENT_PATH_DENIED', root.path, '代理扫描根位于授权边界外');
    return result;
  }

  const trusted = root.trusted ?? root.scope !== 'project';
  const priority =
    root.priority ??
    (root.kind === 'plugin'
      ? root.scope === 'project'
        ? 4
        : 5
      : root.scope === 'project'
        ? root.kind === 'agents'
          ? 1
          : 0
        : root.kind === 'agents'
          ? 3
          : 2);
  const provenance =
    root.provenance ??
    (root.scope === 'project' || root.scope === 'global'
      ? {
          scope: root.scope,
          origin:
            root.kind === 'plugin' ? 'plugin' : root.kind === 'agents' ? 'agents' : 'kapibala',
        }
      : undefined);

  let entries: string[];
  try {
    entries = (await fs.readdir(realRoot)).sort(compareSkillPaths);
  } catch {
    diagnose('AGENT_SCAN_FAILED', root.path, '代理目录无法读取');
    return result;
  }
  if (entries.length > AGENT_LIMITS.entries) {
    diagnose('AGENT_SCAN_LIMIT', root.path, '代理目录条目超过上限');
    entries = entries.slice(0, AGENT_LIMITS.entries);
  }

  const candidates: AgentCandidate[] = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.startsWith('.') || entry === 'node_modules') continue;
    const lexical = path.join(realRoot, entry);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(lexical);
    } catch {
      diagnose('AGENT_SCAN_FAILED', lexical, '代理条目无法读取');
      continue;
    }
    if (stat.isFile()) {
      if (!entry.toLowerCase().endsWith('.md')) continue;
      candidates.push({ lexicalPath: lexical, expectedName: entry.replace(/\.md$/i, '') });
    } else if (stat.isDirectory() || stat.isSymbolicLink()) {
      const lexicalFile = path.join(lexical, 'AGENT.md');
      try {
        const inner = await fs.lstat(lexicalFile);
        if (!inner.isFile() && !inner.isSymbolicLink()) continue;
        candidates.push({ lexicalPath: lexicalFile, expectedName: entry });
      } catch {
        // 目录内没有 AGENT.md 视为普通目录，不产生诊断。
      }
    }
  }

  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (result.agents.length >= AGENT_LIMITS.maxAgents) {
      diagnose('AGENT_SCAN_LIMIT', root.path, '代理数量超过上限');
      break;
    }
    try {
      const actual = await fs.realpath(candidate.lexicalPath);
      if (!isWithinSkillRoot(boundary, actual)) {
        diagnose('AGENT_PATH_DENIED', candidate.lexicalPath, '代理文件链接位于授权边界外');
        continue;
      }
      const raw = await readBoundedSkillText(actual, AGENT_LIMITS.fileBytes, signal);
      const parsed = parseAgentDocument(raw, actual, root.scope);
      result.diagnostics.push(...parsed.diagnostics);
      if (!trusted) diagnose('AGENT_UNTRUSTED', candidate.lexicalPath, '项目代理尚未获得宿主信任');
      const metadata: AgentMetadata = {
        ...parsed.declaration,
        scope: root.scope,
        ...(provenance ? { provenance } : {}),
        sourceRoot: realRoot,
        filePath: actual,
        baseDir: path.dirname(actual),
        contentDigest: skillDigest(raw),
        discoveryRoot: path.resolve(root.path),
        discoveryPath: path.resolve(candidate.lexicalPath),
        priority,
        available: parsed.available && trusted,
        ...(!trusted
          ? { unavailableReason: '项目代理尚未信任' }
          : parsed.unavailableReason
            ? { unavailableReason: parsed.unavailableReason }
            : {}),
      };
      result.agents.push(metadata);
    } catch (error) {
      if (signal?.aborted) throw error;
      diagnose(
        'AGENT_INVALID',
        candidate.lexicalPath,
        error instanceof Error ? error.message : '代理文件格式或读取校验失败',
      );
    }
  }
  return result;
}
