import fs from 'node:fs';
import path from 'node:path';
import type { LogChannel, LogDomain, LogEvent, LogField, LogLevel, LogProcess } from './index.js';

/**
 * 结构化日志多维倒序检索条件。
 *
 * 约束：`limit` 硬限幅在 `1..200`（缺省 `100`），避免大体积分片查询阻塞宿主事件循环或冲垮 IPC 载荷。
 */
export interface LogQueryFilter {
  /** 目标通道；缺省 `'all'` 同时归并 `logs/` 与 `audit/` 分片。 */
  channel?: 'all' | LogChannel;
  /** 最低严重度阈值（含）；按 `trace < debug < info < warn < error` 单调比较。 */
  minLevel?: LogLevel;
  /** 子系统域前缀（如 `'host.'` 或 `'host.mcp'`）；匹配 `event.domain.startsWith(domain)`。 */
  domain?: string;
  /** 会话过滤；同时匹配运行时 `sessionId` 或持久化 `conversationId`。 */
  sessionId?: string;
  /** 大小写不敏感子串检索，匹配 `event`、`domain`、`process`、关联 ID 及序列化 `fields`。 */
  keyword?: string;
  /** 返回条数上限，自动限幅至 `[1, 200]`，默认 `100`。 */
  limit?: number;
}

/**
 * `.kapibala` 日志与审计分片存储及当日异常概况统计。
 *
 * 失败边界：目录不存在或包含崩溃截断残行时安全跳过并返回已确认计数，绝不向诊断界面抛错。
 */
export interface LogStorageStats {
  logsBytes: number;
  auditBytes: number;
  logsFileCount: number;
  auditFileCount: number;
  todayWarnCount: number;
  todayErrorCount: number;
  auditEventCount: number;
}

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
};

const DEFAULT_QUERY_LIMIT = 100;
const MAX_QUERY_LIMIT = 200;

/** 将任意外部传入的条数参数收敛到 `[1, 200]` 安全整数区间。 */
export function clampLogQueryLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_QUERY_LIMIT;
  return Math.min(MAX_QUERY_LIMIT, Math.max(1, Math.trunc(limit)));
}

function listOwnedShardsDescending(directory: string, prefix: 'operation' | 'audit'): string[] {
  if (!fs.existsSync(directory)) return [];
  const pattern = new RegExp(`^${prefix}-\\d{4}-\\d{2}-\\d{2}-\\d{3}\\.jsonl$`);
  try {
    return fs
      .readdirSync(directory)
      .filter((name) => pattern.test(name))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/**
 * 解析并校验单行 JSONL 日志记录；兼容旧版缺省 `domain` / `process` / `schemaVersion` 的历史分片，
 * 遇到进程崩溃遗留的截断末行或损坏 JSON 时返回 `undefined`。
 */
function parseLogLine(line: string, fallbackChannel: LogChannel): LogEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.timestamp !== 'string' || typeof raw.event !== 'string') return undefined;
  const level =
    typeof raw.level === 'string' && raw.level in LEVEL_RANK ? (raw.level as LogLevel) : 'info';
  const channel: LogChannel =
    raw.channel === 'audit' || raw.channel === 'operation' ? raw.channel : fallbackChannel;
  const fields: Record<string, LogField> = {};
  if (raw.fields && typeof raw.fields === 'object' && !Array.isArray(raw.fields)) {
    for (const [key, value] of Object.entries(raw.fields as Record<string, unknown>)) {
      if (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
      ) {
        fields[key] = value;
      }
    }
  }
  return {
    schemaVersion: 1,
    timestamp: raw.timestamp,
    level,
    channel,
    event: raw.event,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    ...(typeof raw.domain === 'string' ? { domain: raw.domain as LogDomain } : {}),
    ...(typeof raw.process === 'string' ? { process: raw.process as LogProcess } : {}),
    ...(typeof raw.conversationId === 'string' ? { conversationId: raw.conversationId } : {}),
    ...(typeof raw.runId === 'string' ? { runId: raw.runId } : {}),
    ...(typeof raw.operationId === 'string' ? { operationId: raw.operationId } : {}),
    ...(typeof raw.toolUseId === 'string' ? { toolUseId: raw.toolUseId } : {}),
    fields,
  };
}

function matchesFilter(
  event: LogEvent,
  minRank: number,
  domainPrefix: string | undefined,
  sessionNeedle: string | undefined,
  keywordLower: string | undefined,
): boolean {
  if (LEVEL_RANK[event.level] < minRank) return false;
  if (domainPrefix && (!event.domain || !event.domain.startsWith(domainPrefix))) {
    return false;
  }
  if (
    sessionNeedle &&
    event.sessionId !== sessionNeedle &&
    event.conversationId !== sessionNeedle
  ) {
    return false;
  }
  if (keywordLower) {
    const haystack = [
      event.event,
      event.domain ?? '',
      event.process ?? '',
      event.sessionId,
      event.conversationId ?? '',
      event.runId ?? '',
      event.operationId ?? '',
      event.toolUseId ?? '',
      JSON.stringify(event.fields),
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(keywordLower)) return false;
  }
  return true;
}

/**
 * 从单个通道的最新分片向回逆序扫描匹配记录，凑满 `limit` 条即提前终止旧分片读取。
 */
function scanChannelBackward(
  directory: string,
  prefix: 'operation' | 'audit',
  limit: number,
  predicate: (event: LogEvent) => boolean,
): LogEvent[] {
  const shards = listOwnedShardsDescending(directory, prefix);
  const collected: LogEvent[] = [];
  for (const name of shards) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(directory, name), 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index];
      if (!line) continue;
      const parsed = parseLogLine(line, prefix);
      if (!parsed) continue;
      if (predicate(parsed)) {
        collected.push(parsed);
        if (collected.length >= limit) return collected;
      }
    }
  }
  return collected;
}

/**
 * 同步执行分片倒序查询（供 CLI 同步命令与异步包装层共同复用，避免两套过滤逻辑漂移）。
 * 返回结果严格按时间戳倒序（最新在前）排列，条数上限 `limit`（`1..200`）。
 */
export function queryLogEventsSync(kapibalaDir: string, filter?: LogQueryFilter): LogEvent[] {
  const limit = clampLogQueryLimit(filter?.limit);
  const channel = filter?.channel ?? 'all';
  const minRank =
    filter?.minLevel && Object.hasOwn(LEVEL_RANK, filter.minLevel)
      ? LEVEL_RANK[filter.minLevel]
      : LEVEL_RANK.trace;
  const domainPrefix = filter?.domain?.trim() ? filter.domain.trim() : undefined;
  const sessionNeedle = filter?.sessionId?.trim() ? filter.sessionId.trim() : undefined;
  const keywordLower = filter?.keyword?.trim() ? filter.keyword.trim().toLowerCase() : undefined;

  const predicate = (event: LogEvent): boolean =>
    matchesFilter(event, minRank, domainPrefix, sessionNeedle, keywordLower);

  const candidates: Array<{ event: LogEvent; order: number }> = [];
  let seq = 0;

  if (channel === 'all' || channel === 'operation') {
    const ops = scanChannelBackward(path.join(kapibalaDir, 'logs'), 'operation', limit, predicate);
    for (const event of ops) candidates.push({ event, order: seq++ });
  }
  if (channel === 'all' || channel === 'audit') {
    const audits = scanChannelBackward(path.join(kapibalaDir, 'audit'), 'audit', limit, predicate);
    for (const event of audits) candidates.push({ event, order: seq++ });
  }

  candidates.sort((left, right) => {
    const byTime = right.event.timestamp.localeCompare(left.event.timestamp);
    return byTime !== 0 ? byTime : left.order - right.order;
  });

  return candidates.slice(0, limit).map((entry) => entry.event);
}

/**
 * 按多维过滤条件从 `<kapibalaDir>/logs` 与 `<kapibalaDir>/audit` 倒序检索最新日志事件（最新在前）。
 * 自动容忍旧版无 `domain`/`process` 记录及异常断电造成的半行残片。
 */
export async function queryLogEvents(
  kapibalaDir: string,
  filter?: LogQueryFilter,
): Promise<LogEvent[]> {
  return queryLogEventsSync(kapibalaDir, filter);
}

/** 历史不可变审计分片的行数统计缓存（按路径 + size + mtimeMs 命中），避免反复扫描全量永久审计历史阻塞事件循环。 */
const HISTORICAL_AUDIT_COUNT_CACHE = new Map<
  string,
  { readonly size: number; readonly mtimeMs: number; readonly count: number }
>();
const MAX_AUDIT_COUNT_CACHE_ENTRIES = 1024;

/** 异步流式统计单个 JSONL 分片的非空行数，避免一次性同步读入大文件阻塞宿主事件循环。 */
async function countNonEmptyLinesAsync(fullPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let count = 0;
    let lineHasContent = false;
    const stream = fs.createReadStream(fullPath);
    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      for (let i = 0; i < buf.length; i++) {
        const byte = buf[i]!;
        if (byte === 0x0a) {
          if (lineHasContent) {
            count++;
            lineHasContent = false;
          }
        } else if (byte !== 0x0d && byte !== 0x20 && byte !== 0x09) {
          lineHasContent = true;
        }
      }
    });
    stream.on('end', () => {
      if (lineHasContent) count++;
      resolve(count);
    });
    stream.on('error', reject);
  });
}

/**
 * 汇总 `<kapibalaDir>` 下运行日志与安全审计分片的磁盘占用、文件数、累计审计条数及今日（UTC 日期）告警/错误计数。
 * 全程采用异步文件 IO 并缓存历史只读审计分片的行数统计，避免永久审计目录增长后阻塞宿主事件循环。
 */
export async function getLogStats(kapibalaDir: string): Promise<LogStorageStats> {
  const logsDir = path.join(kapibalaDir, 'logs');
  const auditDir = path.join(kapibalaDir, 'audit');
  const opShards = listOwnedShardsDescending(logsDir, 'operation');
  const auditShards = listOwnedShardsDescending(auditDir, 'audit');
  const todayPrefix = new Date().toISOString().slice(0, 10);

  let logsBytes = 0;
  let auditBytes = 0;
  let todayWarnCount = 0;
  let todayErrorCount = 0;
  let auditEventCount = 0;

  for (const name of opShards) {
    const fullPath = path.join(logsDir, name);
    try {
      const stat = await fs.promises.stat(fullPath);
      logsBytes += stat.size;
    } catch {
      continue;
    }
    const shardDate = name.slice('operation-'.length, 'operation-'.length + 10);
    if (shardDate === todayPrefix) {
      try {
        const content = await fs.promises.readFile(fullPath, 'utf8');
        const lines = content.split(/\r?\n/);
        for (const line of lines) {
          const parsed = parseLogLine(line, 'operation');
          if (!parsed || !parsed.timestamp.startsWith(todayPrefix)) continue;
          if (parsed.level === 'warn') todayWarnCount++;
          else if (parsed.level === 'error') todayErrorCount++;
        }
      } catch {
        // 读取并发轮转中的分片失败时不阻断整体统计。
      }
    }
  }

  for (const name of auditShards) {
    const fullPath = path.join(auditDir, name);
    try {
      const stat = await fs.promises.stat(fullPath);
      auditBytes += stat.size;
      const shardDate = name.slice('audit-'.length, 'audit-'.length + 10);
      if (shardDate === todayPrefix) {
        const content = await fs.promises.readFile(fullPath, 'utf8');
        const lines = content.split(/\r?\n/);
        for (const line of lines) {
          const parsed = parseLogLine(line, 'audit');
          if (!parsed) continue;
          auditEventCount++;
          if (parsed.timestamp.startsWith(todayPrefix)) {
            if (parsed.level === 'warn') todayWarnCount++;
            else if (parsed.level === 'error') todayErrorCount++;
          }
        }
      } else {
        const cached = HISTORICAL_AUDIT_COUNT_CACHE.get(fullPath);
        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          auditEventCount += cached.count;
        } else {
          const count = await countNonEmptyLinesAsync(fullPath);
          auditEventCount += count;
          if (HISTORICAL_AUDIT_COUNT_CACHE.size >= MAX_AUDIT_COUNT_CACHE_ENTRIES) {
            const oldestKey = HISTORICAL_AUDIT_COUNT_CACHE.keys().next().value;
            if (oldestKey !== undefined) HISTORICAL_AUDIT_COUNT_CACHE.delete(oldestKey);
          }
          HISTORICAL_AUDIT_COUNT_CACHE.set(fullPath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            count,
          });
        }
      }
    } catch {
      // 容忍单分片读取异常。
    }
  }

  return {
    logsBytes,
    auditBytes,
    logsFileCount: opShards.length,
    auditFileCount: auditShards.length,
    todayWarnCount,
    todayErrorCount,
    auditEventCount,
  };
}
