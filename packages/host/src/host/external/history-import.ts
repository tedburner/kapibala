import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalMessage, EventLogger, SessionManager } from '@kiturone/kapibala';

/** 支持只读发现与一次性导入的外部 CLI 来源类型。 */
export type ExternalCliHistorySource = 'claude-code' | 'codex';

/** 扫描得到的单个可导入外部 CLI 会话候选元数据（不含完整正文）。 */
export interface ExternalCliHistoryCandidate {
  readonly source: ExternalCliHistorySource;
  readonly externalId: string;
  readonly filePath: string;
  readonly projectRoot?: string;
  readonly title: string;
  readonly messageCount: number;
  readonly updatedAt: number;
  readonly fileSizeBytes: number;
}

/** 扫描外部 CLI 历史的结果（含受控诊断信息）。 */
export interface ExternalCliHistoryScanResult {
  readonly candidates: ExternalCliHistoryCandidate[];
  readonly diagnostics: string[];
}

/** 扫描外部 CLI 历史的可选参数。 */
export interface ScanExternalCliHistoriesOptions {
  readonly homeDir?: string;
  readonly sources?: readonly ExternalCliHistorySource[];
  readonly maxFileBytes?: number;
  readonly maxSessions?: number;
}

/** 导入外部 CLI 历史为 Kapibala 原生会话的结果。 */
export interface ImportExternalCliHistoryResult {
  readonly conversationId: string;
  readonly source: ExternalCliHistorySource;
  readonly externalId: string;
  readonly importedMessages: number;
  readonly skippedLines: number;
  readonly title: string;
}

const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB
const DEFAULT_MAX_TOTAL_SCAN_BYTES = 64 * 1024 * 1024; // 单次扫描总读取上限 64 MiB，防内存峰值过大
const DEFAULT_MAX_SESSIONS = 200;
const MAX_SCAN_DEPTH = 12;

function getAllowedSourceRoot(source: ExternalCliHistorySource, homeDir: string): string {
  return source === 'claude-code'
    ? path.join(homeDir, '.claude', 'projects')
    : path.join(homeDir, '.codex', 'sessions');
}

function isPathInsideRoot(rootReal: string, targetReal: string): boolean {
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const normTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normTarget.startsWith(prefix);
}

/** 递归收集目录下所有 `.jsonl` 文件，按修改时间倒序截断；跳过符号链接根与超深目录。 */
function collectJsonlFiles(rootDir: string, limit: number): string[] {
  if (!fs.existsSync(rootDir)) return [];
  try {
    const rootStat = fs.lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  } catch {
    return [];
  }
  const found: Array<{ filePath: string; mtimeMs: number }> = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    if (depth > MAX_SCAN_DEPTH) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, depth: depth + 1 });
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.lstatSync(fullPath);
          if (stat.isFile() && !stat.isSymbolicLink()) {
            found.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
          }
        } catch {
          // 跳过扫描间隙被删除或无权限的文件
        }
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit).map((item) => item.filePath);
}

/** 从异构消息内容（字符串或内容块数组）中提取安全可见文本，丢弃签名与二进制块。 */
function extractSafeText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (
      (record.type === 'text' || record.type === 'input_text' || record.type === 'output_text') &&
      typeof record.text === 'string' &&
      record.text.trim()
    ) {
      parts.push(record.text.trim());
    } else if (record.type === 'tool_use' && typeof record.name === 'string') {
      parts.push(`[工具调用: ${record.name}]`);
    }
  }
  return parts.join('\n').trim();
}

/** 解析单条 JSONL 行为统一的 user/assistant 文本消息与可选元数据。 */
function parseExternalRecord(
  source: ExternalCliHistorySource,
  raw: Record<string, unknown>,
): {
  role?: 'user' | 'assistant';
  text?: string;
  timestamp?: number;
  cwd?: string;
  sessionId?: string;
  recordKind?: 'response_item' | 'event_msg';
} {
  const rawTs = raw.timestamp;
  const timestamp =
    typeof rawTs === 'number'
      ? rawTs
      : typeof rawTs === 'string' && !Number.isNaN(Date.parse(rawTs))
        ? Date.parse(rawTs)
        : undefined;

  if (source === 'claude-code') {
    const cwd = typeof raw.cwd === 'string' ? raw.cwd : undefined;
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : undefined;
    if (raw.type === 'user' || raw.type === 'assistant') {
      const msg = (
        raw.message && typeof raw.message === 'object'
          ? (raw.message as Record<string, unknown>)
          : raw
      ) as Record<string, unknown>;
      const text = extractSafeText(msg.content);
      return { role: raw.type, text: text || undefined, timestamp, cwd, sessionId };
    }
    return { cwd, sessionId, timestamp };
  }

  // Codex CLI JSONL: session_meta + response_item / event_msg
  if (raw.type === 'session_meta' && raw.payload && typeof raw.payload === 'object') {
    const payload = raw.payload as Record<string, unknown>;
    return {
      cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
      sessionId: typeof payload.id === 'string' ? payload.id : undefined,
      timestamp,
    };
  }
  if (raw.type === 'response_item' && raw.payload && typeof raw.payload === 'object') {
    const payload = raw.payload as Record<string, unknown>;
    const role = payload.role === 'user' || payload.role === 'assistant' ? payload.role : undefined;
    if (role) {
      const text = extractSafeText(payload.content);
      return { role, text: text || undefined, timestamp, recordKind: 'response_item' };
    }
  }
  if (raw.type === 'event_msg' && raw.payload && typeof raw.payload === 'object') {
    const payload = raw.payload as Record<string, unknown>;
    if (payload.type === 'user_message' && typeof payload.message === 'string') {
      return {
        role: 'user',
        text: payload.message.trim() || undefined,
        timestamp,
        recordKind: 'event_msg',
      };
    }
    if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      return {
        role: 'assistant',
        text: payload.message.trim() || undefined,
        timestamp,
        recordKind: 'event_msg',
      };
    }
  }
  return { timestamp };
}

/** 解析外部 JSONL 文件为规范消息列表与元数据；使用句柄级 fstat + O_NOFOLLOW 消除 TOCTOU 与符号链接越界。 */
function parseExternalHistoryFile(
  source: ExternalCliHistorySource,
  filePath: string,
  maxFileBytes: number,
  allowedRootDir?: string,
): {
  messages: CanonicalMessage[];
  skippedLines: number;
  projectRoot?: string;
  externalId: string;
  title: string;
  updatedAt: number;
  fileSizeBytes: number;
} {
  let openTarget = filePath;
  if (allowedRootDir) {
    const rootReal = fs.realpathSync.native(allowedRootDir);
    const fileReal = fs.realpathSync.native(filePath);
    if (!isPathInsideRoot(rootReal, fileReal)) {
      throw new Error('外部历史文件路径越出允许目录范围，已拒绝读取');
    }
    openTarget = fileReal;
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(openTarget, openFlags);
  let stat: fs.Stats;
  let content: string;
  try {
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('目标路径不是常规文件，已拒绝读取');
    }
    if (stat.size > maxFileBytes) {
      throw new Error(`文件超出单文件导入上限（${Math.round(maxFileBytes / 1024 / 1024)} MiB）`);
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const bytesRead = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    content = buf.subarray(0, offset).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const lines = content.split(/\r?\n/);
  const messages: CanonicalMessage[] = [];
  // Codex JSONL 常对同一轮消息同时写入 response_item 与 event_msg；按相邻异源镜像配对去重，
  // 既避免双倍导入，又不误伤单源格式或多轮中内容相同的合法消息。
  const codexMeta: Array<{
    role: 'user' | 'assistant';
    text: string;
    recordKind?: 'response_item' | 'event_msg';
    paired: boolean;
  }> = [];
  let skippedLines = 0;
  let projectRoot: string | undefined;
  let externalId = path.basename(filePath, '.jsonl');
  let latestTs = stat.mtimeMs;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skippedLines++;
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      skippedLines++;
      continue;
    }
    const item = parseExternalRecord(source, parsed as Record<string, unknown>);
    if (item.cwd && !projectRoot) projectRoot = item.cwd;
    if (item.sessionId) externalId = item.sessionId;
    if (item.timestamp && item.timestamp > latestTs) latestTs = item.timestamp;
    if (item.role && item.text) {
      if (source === 'codex' && item.recordKind) {
        const prev = codexMeta.at(-1);
        if (
          prev &&
          !prev.paired &&
          prev.role === item.role &&
          prev.text === item.text &&
          prev.recordKind !== undefined &&
          prev.recordKind !== item.recordKind
        ) {
          prev.paired = true;
          continue;
        }
        codexMeta.push({
          role: item.role,
          text: item.text,
          recordKind: item.recordKind,
          paired: false,
        });
      }
      messages.push({
        role: item.role,
        content: [{ type: 'text', text: item.text }],
        timestamp: item.timestamp ?? latestTs,
      });
    }
  }

  const firstUser = messages.find((message) => message.role === 'user');
  const firstText =
    firstUser?.content[0]?.type === 'text' ? firstUser.content[0].text : `${source} 导入会话`;
  const title = firstText.replace(/\s+/g, ' ').trim().slice(0, 60) || `${source} 导入会话`;

  return {
    messages,
    skippedLines,
    projectRoot,
    externalId,
    title,
    updatedAt: latestTs,
    fileSizeBytes: stat.size,
  };
}

/**
 * 按需只读扫描本机 Claude Code（`~/.claude/projects`）与 Codex（`~/.codex/sessions`）历史会话。
 *
 * 约束：仅在用户显式触发导入时扫描，不预热、不修改任何源文件，超预算文件计入诊断后跳过。
 */
export function scanExternalCliHistories(
  options: ScanExternalCliHistoriesOptions = {},
): ExternalCliHistoryScanResult {
  const homeDir = options.homeDir ?? os.homedir();
  const sources = options.sources ?? (['claude-code', 'codex'] as const);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const candidates: ExternalCliHistoryCandidate[] = [];
  const diagnostics: string[] = [];

  let totalReadBytes = 0;
  for (const source of sources) {
    const rootDir = getAllowedSourceRoot(source, homeDir);
    const files = collectJsonlFiles(rootDir, maxSessions);
    for (const filePath of files) {
      if (totalReadBytes >= DEFAULT_MAX_TOTAL_SCAN_BYTES) {
        diagnostics.push(
          `已达单次扫描总字节上限（${Math.round(DEFAULT_MAX_TOTAL_SCAN_BYTES / 1024 / 1024)} MiB），其余历史文件已跳过`,
        );
        break;
      }
      try {
        const remainingBudget = DEFAULT_MAX_TOTAL_SCAN_BYTES - totalReadBytes;
        const parsed = parseExternalHistoryFile(
          source,
          filePath,
          Math.min(maxFileBytes, remainingBudget),
          rootDir,
        );
        totalReadBytes += parsed.fileSizeBytes;
        if (parsed.messages.length === 0) continue;
        candidates.push({
          source,
          externalId: parsed.externalId,
          filePath,
          projectRoot: parsed.projectRoot,
          title: parsed.title,
          messageCount: parsed.messages.length,
          updatedAt: parsed.updatedAt,
          fileSizeBytes: parsed.fileSizeBytes,
        });
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        const safeMsg = rawMsg
          .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
          .replace(/(?<![:\w])\/(?:[^\s'"/]+\/)+[^\s'"]*/g, '<path>');
        diagnostics.push(`跳过 ${source} 历史文件（${path.basename(filePath)}）：${safeMsg}`);
      }
    }
  }

  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    candidates: candidates.slice(0, maxSessions),
    diagnostics,
  };
}

/**
 * 将选定的外部 CLI 历史会话一次性导入为全新的 Kapibala 原生会话副本。
 *
 * 前置约束：
 * - 不修改原 CLI JSONL 文件，不建立双向同步；
 * - 写入首条溯源注释块标识来源（`claude-code` / `codex`）与原始 ID 摘要，并通过 `SessionManager` 原子持久化。
 */
export async function importExternalCliHistory(options: {
  readonly candidate: ExternalCliHistoryCandidate;
  readonly manager: SessionManager;
  readonly homeDir?: string;
  readonly maxFileBytes?: number;
  readonly logger?: EventLogger;
  readonly sessionId?: string;
}): Promise<ImportExternalCliHistoryResult> {
  const allowedRoot = getAllowedSourceRoot(
    options.candidate.source,
    options.homeDir ?? os.homedir(),
  );
  const parsed = parseExternalHistoryFile(
    options.candidate.source,
    options.candidate.filePath,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    allowedRoot,
  );
  if (parsed.messages.length === 0) {
    throw new Error('选定的外部历史不包含可导入的对话消息。');
  }

  const managed = await options.manager.create();
  const title = `[导入 · ${options.candidate.source === 'claude-code' ? 'Claude Code' : 'Codex'}] ${parsed.title}`;
  let committed = false;
  try {
    try {
      const digest = createHash('sha256')
        .update(`${options.candidate.source}:${parsed.externalId}`)
        .digest('hex')
        .slice(0, 12);
      const provenanceMessage: CanonicalMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `<imported-history source="${options.candidate.source}" idDigest="${digest}" messageCount="${parsed.messages.length}">\n以下对话一次性导入自本机 ${options.candidate.source} 历史副本（只读快照，不与源 CLI 同步）。\n</imported-history>`,
          },
        ],
        timestamp: parsed.messages[0]!.timestamp,
      };
      const toPersist = [provenanceMessage, ...parsed.messages];
      for (const message of toPersist) {
        await managed.store.append(message);
      }
    } finally {
      await managed.release();
    }
    await options.manager.renameSession(managed.conversationId, title);
    committed = true;
  } catch (error) {
    if (!committed) {
      await options.manager.deleteSession(managed.conversationId).catch(() => {});
    }
    throw error;
  }

  if (options.logger) {
    await options.logger.recordAudit({
      level: 'info',
      event: 'external.history_imported',
      domain: 'host.collaboration',
      sessionId: options.sessionId ?? managed.conversationId,
      fields: {
        sourceCli: options.candidate.source,
        importedCount: parsed.messages.length,
        skippedCount: parsed.skippedLines,
      },
    });
  }

  return {
    conversationId: managed.conversationId,
    source: options.candidate.source,
    externalId: parsed.externalId,
    importedMessages: parsed.messages.length,
    skippedLines: parsed.skippedLines,
    title,
  };
}
