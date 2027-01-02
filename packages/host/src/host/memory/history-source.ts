import fs from 'node:fs';
import path from 'node:path';
import { redactCommonSecrets } from '../redaction.js';
import { extractTurnText } from './sqlite-schema.js';

/** 时间戳只用于文件排序，正文、记录 ID 和归档均取自 SessionStore 的信封。保留旧扁平导入格式；带 botMeta 的 Bot 私有会话直接跳过返回 null。 */
export function parseHistory(raw: string, sessionId: string, mtimeMs: number) {
  let title = sessionId;
  let branch = '';
  let createdAt = mtimeMs;
  let updatedAt = mtimeMs;
  let archived = 0;
  const turns: Array<{
    seq: number;
    recordId: string;
    role: string;
    createdAt: number;
    toolNames: string;
    contentText: string;
  }> = [];

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const payload = parsed.payload as Record<string, unknown> | undefined;
    if (payload && typeof payload === 'object') {
      if (parsed.type === 'header') {
        if (payload.conversationId !== sessionId) throw new Error('SESSION_ID_MISMATCH');
        if (payload.botMeta !== undefined || payload.teamMeta !== undefined) return null;
        if (typeof payload.gitBranch === 'string') branch = payload.gitBranch;
        if (typeof payload.createdAt === 'number') createdAt = payload.createdAt;
        continue;
      }
      if (parsed.type === 'title' && typeof payload.title === 'string') title = payload.title;
      if (parsed.type === 'archive_state') archived = payload.archived === true ? 1 : 0;
      if (parsed.type === 'run_started' && typeof payload.gitBranch === 'string')
        branch = payload.gitBranch;
      if (parsed.type !== 'message') continue;
      parsed = { ...parsed, id: parsed.recordId, message: payload };
    }
    if (parsed.type === 'session_meta' || parsed.type === 'metadata') {
      if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim();
      if (typeof parsed.gitBranch === 'string') branch = parsed.gitBranch;
      if (typeof parsed.createdAt === 'number') createdAt = parsed.createdAt;
      continue;
    }
    if (parsed.type === 'archive_state' && typeof parsed.archived === 'boolean') {
      archived = parsed.archived ? 1 : 0;
      continue;
    }
    const msg =
      parsed.message && typeof parsed.message === 'object'
        ? (parsed.message as Record<string, unknown>)
        : parsed;
    const role = typeof msg.role === 'string' ? msg.role : '';
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
    const { text, toolNames } = extractTurnText(msg);
    if (!text && !toolNames) continue;
    const ts =
      typeof msg.createdAt === 'number'
        ? msg.createdAt
        : typeof parsed.timestamp === 'number'
          ? parsed.timestamp
          : mtimeMs;
    if (turns.length === 0 && role === 'user' && title === sessionId && text) {
      title = text.split('\n')[0]!.slice(0, 80);
    }
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;
    turns.push({
      seq: turns.length + 1,
      recordId:
        typeof parsed.id === 'string'
          ? parsed.id
          : typeof msg.id === 'string'
            ? msg.id
            : `${sessionId}#${turns.length + 1}`,
      role,
      createdAt: ts,
      toolNames,
      contentText: text,
    });
  }

  return {
    sessionId,
    title: redactCommonSecrets(title),
    branch: redactCommonSecrets(branch),
    createdAt,
    updatedAt,
    archived,
    turns,
  };
}

/** 无 SQLite 时只扫描本项目常规文件，不跟随链接或在文本模式开放 SQL。 */
export function textHistory(dir: string) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => {
      const file = path.join(dir, f);
      const stat = fs.lstatSync(file);
      const parsed = stat.isFile()
        ? parseHistory(fs.readFileSync(file, 'utf8'), historyId(f), stat.mtimeMs)
        : null;
      return parsed ? [parsed] : [];
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 旧导入文件可没有时间前缀。 */
export function historyId(file: string) {
  return file.replace(/^\d+_/u, '').replace(/\.jsonl$/u, '');
}
