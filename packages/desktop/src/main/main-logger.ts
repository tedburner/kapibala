import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isRemoteAudit } from '../shared/remote-audit.js';
import { DISK_SAFE_FIELDS } from './disk-log-fields.js';

/** 主进程降级日志单文件最大字节阈值（10 MiB），与 Core `JsonlFileSink` 轮转口径保持同源。 */
const MAX_SHARD_BYTES = 10 * 1024 * 1024;

/** 主进程允许落盘的标量字段白名单，硬拦截主进程内部对象或未脱敏上下文混入日志。 */
const MAIN_SAFE_KEYS: ReadonlySet<string> = new Set([
  'epoch',
  'exitCode',
  'signal',
  'status',
  'browserAction',
  'ok',
  'scheme',
  'reason',
  'reasonCode',
  'errorCode',
  'errorName',
  'pid',
  'surface',
  'count',
  'durationMs',
  'hostDigest',
  'deviceDigest',
  'transport',
  'expiresInMs',
  'workspaceScope',
]);

const SENSITIVE_VALUE_RE =
  /(?:\bBearer\s+\S+|\b(?:sk|api|key|rk|pk|ghp|gho|github_pat|xox[baprs])-[A-Za-z0-9_-]{5,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}|\bAKIA[0-9A-Z]{16}\b|\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+)/i;
const RAW_ABSOLUTE_PATH_RE =
  /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|~[\\/]|file:\/\/)|(?:^|[\s"'(=])(?:[A-Za-z]:[\\/][^\s"')]+|\\\\[^\\/\s]+[\\/][^\s"')]+|~[\\/][^\s"')]+|file:\/\/[^\s"')]+|\/(?:Users|home|root|etc|var|tmp|private|opt|mnt|proc|sys|Volumes|workspace|app|srv|data)\/[^\s"')]+)/i;

/** 主进程允许写入的 JSON 标量值联合类型。 */
export type MainLogScalar = string | number | boolean | null;

/**
 * Electron `main` 进程直写降级日志入参契约：
 * 当 `agent-host` 尚未建链、正在重启或异常崩溃退出时，主进程不依赖 `@kiturone/*` 直接追加同构 `schemaVersion: 1` 记录。
 */
export interface MainFallbackLogInput {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly sessionId?: string;
  readonly domain?: string;
  readonly process?: 'main' | 'renderer';
  readonly fields?: Readonly<Record<string, MainLogScalar | undefined>>;
}

/** 主进程只读解析出的脱敏日志记录结构（与 `ViewLogEvent` 100% 同构）。 */
export interface MainDiskLogEvent {
  readonly schemaVersion: 1;
  readonly timestamp: string;
  readonly level: 'trace' | 'debug' | 'info' | 'warn' | 'error';
  readonly channel: 'operation' | 'audit';
  readonly domain?: string;
  readonly process?: 'cli' | 'daemon' | 'sdk' | 'main' | 'agent-host' | 'renderer';
  readonly event: string;
  readonly sessionId: string;
  readonly conversationId?: string;
  readonly runId?: string;
  readonly operationId?: string;
  readonly toolUseId?: string;
  readonly fields: Record<string, MainLogScalar>;
}

/** 主进程离线兜底查询筛选条件。 */
export interface MainDiskLogFilter {
  readonly channel?: 'all' | 'operation' | 'audit';
  readonly minLevel?: 'trace' | 'debug' | 'info' | 'warn' | 'error';
  readonly domain?: string;
  readonly sessionId?: string;
  readonly keyword?: string;
  readonly limit?: number;
}

/** 主进程离线兜底磁盘占用与今日告警计数结构。 */
export interface MainDiskLogStats {
  readonly logsBytes: number;
  readonly auditBytes: number;
  readonly logsFileCount: number;
  readonly auditFileCount: number;
  readonly todayWarnCount: number;
  readonly todayErrorCount: number;
  readonly auditEventCount: number;
}

const LEVEL_RANK: Readonly<Record<'trace' | 'debug' | 'info' | 'warn' | 'error', number>> = {
  trace: 0,
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function sanitizeScalar(raw: unknown): MainLogScalar | undefined {
  if (raw === null || typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  if (raw.includes('\n') || raw.includes('\r')) return undefined;
  if (SENSITIVE_VALUE_RE.test(raw) || RAW_ABSOLUTE_PATH_RE.test(raw)) {
    return '[REDACTED]';
  }
  return raw.length > 240 ? `${raw.slice(0, 240)}…` : raw;
}

/**
 * 清洗主进程结构化字段：仅保留 `MAIN_SAFE_KEYS` 标量并拦截多行、凭证与裸绝对路径。
 */
export function sanitizeMainFields(
  fields?: Readonly<Record<string, unknown>>,
): Record<string, MainLogScalar> {
  const out: Record<string, MainLogScalar> = {};
  if (!fields) return out;
  for (const [key, raw] of Object.entries(fields)) {
    if (!MAIN_SAFE_KEYS.has(key) || raw === undefined) continue;
    if (key === 'deviceDigest' && (typeof raw !== 'string' || !/^[0-9a-f]{64}$/.test(raw)))
      continue;
    if (key === 'transport' && raw !== 'lan' && raw !== 'direct' && raw !== 'relay') continue;
    if (key === 'workspaceScope' && raw !== 'all_trusted' && raw !== 'selected') continue;
    if (key === 'expiresInMs' && typeof raw !== 'number') continue;
    const clean = sanitizeScalar(raw);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/**
 * 计算主进程字符串的 12 位十六进制 `sha256` 摘要前缀，供主进程安全记录实例或栈特征而绝不落盘明文。
 */
export function digestMainValue(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function formatUtcDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function resolveWritableShard(
  logsDir: string,
  dateTag: string,
  incomingBytes: number,
  channel: MainDiskLogEvent['channel'],
): string {
  const prefix = `${channel}-${dateTag}-`;
  let maxIndex = 1;
  try {
    for (const entry of fs.readdirSync(logsDir)) {
      if (!entry.startsWith(prefix) || !entry.endsWith('.jsonl')) continue;
      const num = Number.parseInt(entry.slice(prefix.length, -'.jsonl'.length), 10);
      if (Number.isInteger(num) && num > maxIndex) maxIndex = num;
    }
  } catch {
    // 目录首次初始化为空时走 001 分片。
  }
  const current = path.join(logsDir, `${prefix}${String(maxIndex).padStart(3, '0')}.jsonl`);
  try {
    const stat = fs.statSync(current);
    if (stat.size > 0 && stat.size + incomingBytes > MAX_SHARD_BYTES) {
      return path.join(logsDir, `${prefix}${String(maxIndex + 1).padStart(3, '0')}.jsonl`);
    }
  } catch {
    // 当前分片尚未落盘时直接新建。
  }
  return current;
}

/**
 * 在不引入任何 `@kiturone/*` 依赖的前提下，将 Electron `main` 生命周期或崩溃事件直写至 `~/.kapibala/logs/`：
 * - 前置约束：`homeDir` 必须为当前主进程解析后的有效用户主目录（支持 E2E 隔离 `KPBL_DESKTOP_HOME`）；
 * - 失败边界：任何磁盘权限或满盘错误均静默吞咽，绝不因日志写入失败二次触发主进程崩溃。
 */
export function appendMainFallbackLog(homeDir: string, entry: MainFallbackLogInput): void {
  try {
    const browser = entry.event.startsWith('browser.');
    const audit = browser || isRemoteAudit(entry.event);
    const logsDir = path.join(homeDir, '.kapibala', audit ? 'audit' : 'logs');
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const record: MainDiskLogEvent = {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      level: entry.level,
      channel: audit ? 'audit' : 'operation',
      domain: browser
        ? 'desktop.browser'
        : audit
          ? 'host.remote'
          : (entry.domain ?? 'desktop.main'),
      process: entry.process ?? 'main',
      event: entry.event.replace(/[\r\n]+/g, ' ').slice(0, 120),
      sessionId: (entry.sessionId || 'desktop-main').slice(0, 128),
      fields: sanitizeMainFields(entry.fields),
    };
    const serialized = `${JSON.stringify(record)}\n`;
    const shard = resolveWritableShard(
      logsDir,
      formatUtcDate(),
      Buffer.byteLength(serialized, 'utf8'),
      record.channel,
    );
    fs.appendFileSync(shard, serialized, { encoding: 'utf8', mode: 0o600, flush: audit });
  } catch {
    // 主进程兜底日志绝不向外抛出异常。
  }
}

function sanitizeMetadataText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (SENSITIVE_VALUE_RE.test(cleaned) || RAW_ABSOLUTE_PATH_RE.test(cleaned)) {
    return '[REDACTED]';
  }
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

const SAFE_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_MAIN_DIAGNOSTIC_CHANNEL_BYTES = 320 * 1024;

function trimDiskEventsToByteBudget(
  events: readonly MainDiskLogEvent[],
  maxBytes: number,
): MainDiskLogEvent[] {
  const kept: MainDiskLogEvent[] = [];
  let usedBytes = 2;
  for (const ev of events) {
    const size = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
    if (usedBytes + size > maxBytes) break;
    usedBytes += size;
    kept.push(ev);
  }
  return kept;
}

function parseSafeDiskLine(line: string): MainDiskLogEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    if (raw.schemaVersion !== 1) return undefined;
    if (
      raw.level !== 'trace' &&
      raw.level !== 'debug' &&
      raw.level !== 'info' &&
      raw.level !== 'warn' &&
      raw.level !== 'error'
    ) {
      return undefined;
    }
    if (raw.channel !== 'operation' && raw.channel !== 'audit') return undefined;
    if (
      typeof raw.timestamp !== 'string' ||
      raw.timestamp.length > 40 ||
      !SAFE_ISO_TIMESTAMP_RE.test(raw.timestamp) ||
      typeof raw.event !== 'string'
    ) {
      return undefined;
    }
    const safeEvent = sanitizeMetadataText(raw.event, 200);
    if (!safeEvent) return undefined;
    const cleanFields: Record<string, MainLogScalar> = {};
    if (raw.fields && typeof raw.fields === 'object' && !Array.isArray(raw.fields)) {
      for (const [key, val] of Object.entries(raw.fields as Record<string, unknown>)) {
        if (!DISK_SAFE_FIELDS.has(key)) continue;
        const clean = sanitizeScalar(val);
        if (clean !== undefined) cleanFields[key] = clean;
      }
    }
    const proc = raw.process;
    const validProcess =
      proc === 'cli' ||
      proc === 'daemon' ||
      proc === 'sdk' ||
      proc === 'main' ||
      proc === 'agent-host' ||
      proc === 'renderer'
        ? proc
        : undefined;
    const safeDomain = sanitizeMetadataText(raw.domain, 64);
    const safeSessionId = sanitizeMetadataText(raw.sessionId, 256) ?? 'host';
    const safeConversationId = sanitizeMetadataText(raw.conversationId, 256);
    const safeRunId = sanitizeMetadataText(raw.runId, 256);
    const safeOperationId = sanitizeMetadataText(raw.operationId, 256);
    const safeToolUseId = sanitizeMetadataText(raw.toolUseId, 256);
    return {
      schemaVersion: 1,
      timestamp: raw.timestamp,
      level: raw.level,
      channel: raw.channel,
      ...(safeDomain ? { domain: safeDomain } : {}),
      ...(validProcess ? { process: validProcess } : {}),
      event: safeEvent,
      sessionId: safeSessionId,
      ...(safeConversationId ? { conversationId: safeConversationId } : {}),
      ...(safeRunId ? { runId: safeRunId } : {}),
      ...(safeOperationId ? { operationId: safeOperationId } : {}),
      ...(safeToolUseId ? { toolUseId: safeToolUseId } : {}),
      fields: cleanFields,
    };
  } catch {
    return undefined;
  }
}

function listShardsNewestFirst(dirPath: string, prefix: 'operation-' | 'audit-'): string[] {
  try {
    return fs
      .readdirSync(dirPath)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.jsonl'))
      .sort((a, b) => b.localeCompare(a))
      .map((name) => path.join(dirPath, name));
  } catch {
    return [];
  }
}

/**
 * 当 `agent-host` 断连或崩溃时由主进程直接倒序扫描 `~/.kapibala/{logs,audit}` 分片，
 * 确保用户在宿主失联故障现场仍能打开「设置 → 诊断」查看崩溃原因与安全审计记录。
 */
export function queryLogsFromMainDisk(
  homeDir: string,
  filter: MainDiskLogFilter = {},
): MainDiskLogEvent[] {
  const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50)));
  const minRank = filter.minLevel ? LEVEL_RANK[filter.minLevel] : 0;
  const domainPrefix = filter.domain?.trim();
  const sessionFilter = filter.sessionId?.trim();
  const keyword = filter.keyword?.trim().toLowerCase();
  const kapibalaDir = path.join(homeDir, '.kapibala');
  const scanChannelShards = (shards: readonly string[]): MainDiskLogEvent[] => {
    const out: MainDiskLogEvent[] = [];
    for (const shard of shards) {
      let content: string;
      try {
        content = fs.readFileSync(shard, 'utf8');
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const parsed = parseSafeDiskLine(lines[i] ?? '');
        if (!parsed) continue;
        if (LEVEL_RANK[parsed.level] < minRank) continue;
        if (domainPrefix && (!parsed.domain || !parsed.domain.startsWith(domainPrefix))) continue;
        if (
          sessionFilter &&
          parsed.sessionId !== sessionFilter &&
          parsed.conversationId !== sessionFilter
        ) {
          continue;
        }
        if (keyword) {
          const hay =
            `${parsed.event} ${parsed.domain ?? ''} ${parsed.process ?? ''} ${JSON.stringify(parsed.fields)}`.toLowerCase();
          if (!hay.includes(keyword)) continue;
        }
        out.push(parsed);
        if (out.length >= limit) break;
      }
      if (out.length >= limit) break;
    }
    return out;
  };

  // channel === 'all' 时对 operation 与 audit 独立各取最多 limit 条再按时间戳归并截断，
  // 防止同日轮转出的 operation-*-002.jsonl 在字典序上遮蔽最新的 audit-*-001.jsonl。
  const collected: MainDiskLogEvent[] = [];
  if (!filter.channel || filter.channel === 'all' || filter.channel === 'operation') {
    collected.push(
      ...scanChannelShards(listShardsNewestFirst(path.join(kapibalaDir, 'logs'), 'operation-')),
    );
  }
  if (!filter.channel || filter.channel === 'all' || filter.channel === 'audit') {
    collected.push(
      ...scanChannelShards(listShardsNewestFirst(path.join(kapibalaDir, 'audit'), 'audit-')),
    );
  }
  collected.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return collected.slice(0, limit);
}

/** 主进程回退统计路径的历史审计分片行数缓存（按路径 + size + mtimeMs 命中），避免逐条 JSON.parse 阻塞主进程。 */
const MAIN_HISTORICAL_AUDIT_COUNT_CACHE = new Map<
  string,
  { readonly size: number; readonly mtimeMs: number; readonly count: number }
>();
const MAX_MAIN_AUDIT_COUNT_CACHE = 1024;

function countNonEmptyLinesFast(filePath: string): number {
  const raw = fs.readFileSync(filePath);
  let count = 0;
  let lineHasContent = false;
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i]!;
    if (byte === 0x0a) {
      if (lineHasContent) {
        count += 1;
        lineHasContent = false;
      }
    } else if (byte !== 0x0d && byte !== 0x20 && byte !== 0x09) {
      lineHasContent = true;
    }
  }
  if (lineHasContent) count += 1;
  return count;
}

/**
 * 当 `agent-host` 不可用时由主进程直接统计 `~/.kapibala/{logs,audit}` 磁盘字节与今日告警计数。
 * 历史只读审计分片通过 `(size, mtimeMs)` 缓存 + 原始字节换行计条，避免反复全量 `JSON.parse` 阻塞主进程。
 */
export function getLogStatsFromMainDisk(homeDir: string): MainDiskLogStats {
  const kapibalaDir = path.join(homeDir, '.kapibala');
  const opShards = listShardsNewestFirst(path.join(kapibalaDir, 'logs'), 'operation-');
  const auditShards = listShardsNewestFirst(path.join(kapibalaDir, 'audit'), 'audit-');
  const todayTag = formatUtcDate();
  let logsBytes = 0;
  let auditBytes = 0;
  let todayWarnCount = 0;
  let todayErrorCount = 0;
  let auditEventCount = 0;

  for (const shard of opShards) {
    try {
      logsBytes += fs.statSync(shard).size;
      if (path.basename(shard).startsWith(`operation-${todayTag}-`)) {
        for (const line of fs.readFileSync(shard, 'utf8').split(/\r?\n/)) {
          const ev = parseSafeDiskLine(line);
          if (ev?.level === 'warn') todayWarnCount += 1;
          else if (ev?.level === 'error') todayErrorCount += 1;
        }
      }
    } catch {
      // 并发轮转缺失分片时跳过。
    }
  }
  for (const shard of auditShards) {
    try {
      const stat = fs.statSync(shard);
      auditBytes += stat.size;
      const isToday = path.basename(shard).startsWith(`audit-${todayTag}-`);
      if (isToday) {
        for (const line of fs.readFileSync(shard, 'utf8').split(/\r?\n/)) {
          const ev = parseSafeDiskLine(line);
          if (!ev) continue;
          auditEventCount += 1;
          if (ev.level === 'warn') todayWarnCount += 1;
          else if (ev.level === 'error') todayErrorCount += 1;
        }
      } else {
        const cached = MAIN_HISTORICAL_AUDIT_COUNT_CACHE.get(shard);
        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          auditEventCount += cached.count;
        } else {
          const count = countNonEmptyLinesFast(shard);
          auditEventCount += count;
          if (MAIN_HISTORICAL_AUDIT_COUNT_CACHE.size >= MAX_MAIN_AUDIT_COUNT_CACHE) {
            const oldest = MAIN_HISTORICAL_AUDIT_COUNT_CACHE.keys().next().value;
            if (oldest !== undefined) MAIN_HISTORICAL_AUDIT_COUNT_CACHE.delete(oldest);
          }
          MAIN_HISTORICAL_AUDIT_COUNT_CACHE.set(shard, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            count,
          });
        }
      }
    } catch {
      // 跳过不可读分片。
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

/**
 * 当 `agent-host` 离线时由主进程兜底拼装零密钥、零裸路径的脱敏诊断导出包。
 */
export function buildDiagnosticBundleFromMainDisk(
  homeDir: string,
  meta: { readonly appVersion: string; readonly platform: string; readonly arch: string },
) {
  return {
    schemaVersion: 1 as const,
    generatedAt: new Date().toISOString(),
    appVersion: meta.appVersion,
    platform: meta.platform,
    arch: meta.arch,
    nodeVersion: process.version,
    stats: getLogStatsFromMainDisk(homeDir),
    recentIssues: trimDiskEventsToByteBudget(
      queryLogsFromMainDisk(homeDir, {
        channel: 'operation',
        minLevel: 'warn',
        limit: 200,
      }),
      MAX_MAIN_DIAGNOSTIC_CHANNEL_BYTES,
    ),
    recentAudit: trimDiskEventsToByteBudget(
      queryLogsFromMainDisk(homeDir, {
        channel: 'audit',
        limit: 200,
      }),
      MAX_MAIN_DIAGNOSTIC_CHANNEL_BYTES,
    ),
  };
}

/** 把未知异常中的固定大写错误码提取出来，避免记录内部异常详情。 */
export function extractMainErrorCode(error: unknown, fallback: string): string {
  return error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
    ? error.message
    : fallback;
}

/** 记录主进程控制通道关闭诊断日志（含真实原因码与积压字节数）。 */
export function recordMainControlClosed(
  homeDirectory: string,
  epoch: number,
  reason: string,
  pendingDataBytes: number,
  hostInstanceId: string,
): void {
  appendMainFallbackLog(homeDirectory, {
    level: reason === 'PEER_CLOSED' || reason === 'CONTROL_CLOSED' ? 'info' : 'warn',
    event: 'main.control_closed',
    fields: {
      epoch,
      reason,
      status: 'closed',
      pendingDataBytes,
      hostDigest: digestMainValue(hostInstanceId),
    },
  });
}

/** 记录主进程与宿主控制代际建连成功事件。 */
export function recordMainEpochConnected(
  homeDirectory: string,
  epoch: number,
  hostInstanceId: string,
): void {
  appendMainFallbackLog(homeDirectory, {
    level: 'info',
    event: 'main.epoch_connected',
    fields: { epoch, status: 'connected', hostDigest: digestMainValue(hostInstanceId) },
  });
}

/**
 * 原子写出诊断包等导出产物：先写同目录临时文件再 rename 落名。
 * 前置约束：目标父目录已存在；写入内容在调用前已完全序列化。
 * 失败边界：临时文件写入或 rename 失败时清理临时文件并原样抛出，目标路径保持原状。
 * 设计取舍：用同目录临时文件保证 rename 同盘原子性，避免观测方（E2E、外部工具）
 * 在目标文件刚创建、内容尚未写完的窗口内读到空文件或半截 JSON；文件权限固定 0o600。
 */
export async function writeExportFileAtomically(target: string, content: string): Promise<void> {
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    await fs.promises.writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(temp, target);
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
