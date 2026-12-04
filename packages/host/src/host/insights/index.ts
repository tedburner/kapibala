/**
 * @fileoverview 7/30 天全局洞察派生缓存（`~/.kapibala/insights/daily-index.json`）。
 *
 * 设计取舍：
 * - `daily-index.json` 只是可随时删除并重建的派生缓存，绝不是孤立真源；损坏时隔离后重建。
 * - 所有读写合并都在跨进程文件锁与原子替换事务内完成，CLI 与桌面并发结算不会互相覆盖。
 * - 三维幂等去重：`attemptId` 计费、日内 `sessionIds` / `subagentIds` 计数、`sessionId:toolCallId` 工具统计；
 *   重复扫描同一 JSONL 绝不翻倍。
 * - 增量扫描水位同步保存文件头身份与未闭合工具事务，只消费完整行；文件被截断或重写时从头重扫。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { EventLogger, ModelPricing } from '@kiturone/kapibala';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';
import { SessionScanError, type SessionScanState, scanSessionFile } from './scan.js';

/** 派生索引结构版本；结构变化时整体丢弃重建。 */
const INDEX_VERSION = 2;
/** 去重表滚动窗口；超出后按自然日淘汰，防止无限增长。 */
const SEEN_RETENTION_DAYS = 90;

/** 单日聚合桶；集合以数组持久化，读出后按需转 Set。 */
export interface InsightsDayBucket {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** 按币种累计的微单位费用；未配置单价的用量不伪造为 0。 */
  costMicrosByCurrency: Record<string, number>;
  /** 当日出现的会话与子代理身份，已去重。 */
  sessionIds: string[];
  subagentIds: string[];
  /** 按模型累计的 token 与调用次数，用于模型排行。 */
  models: Record<string, { tokens: number; calls: number }>;
  /** 按工具累计的调用与成功次数，用于成功率排行。 */
  tools: Record<string, { calls: number; successes: number }>;
}

/** 水位：记录已消费字节位置与接续状态；文件收缩或同大小改写时从头重扫。 */
interface ScanWatermark {
  mtimeMs: number;
  size: number;
  byteOffset: number;
  state: SessionScanState;
}

/** 持久化索引；`seen` 的键包含维度前缀，值为首次入账自然日。 */
export interface InsightsIndex {
  version: number;
  days: Record<string, InsightsDayBucket>;
  seen: Record<string, string>;
  scanWatermarks: Record<string, ScanWatermark>;
}

/** 展示用快照：热力、KPI、模型与工具排行。 */
export interface InsightsSnapshot {
  days: number;
  from: string;
  to: string;
  /** 每日热力数据；缺少活动的日期也补齐为 0，方便前端画方格。 */
  heatmap: Array<{
    date: string;
    tokens: number;
    costMicrosByCurrency: Record<string, number>;
    sessions: number;
  }>;
  totals: {
    tokens: number;
    promptTokens: number;
    completionTokens: number;
    sessions: number;
    subagents: number;
  };
  cacheHitRate: number;
  costMicrosByCurrency: Record<string, number>;
  models: Array<{ modelId: string; tokens: number; calls: number }>;
  tools: Array<{ name: string; calls: number; successes: number; successRate: number }>;
  rebuiltAt: number;
}

/** 构造参数；`sessionsDirectory` 与 `homeDirectory` 必须显式给出。 */
export interface InsightsServiceOptions {
  homeDirectory: string;
  /** 当前项目的会话目录（`~/.kapibala/sessions/<project-key>`）。 */
  sessionsDirectory: string;
  /** 按模型 id 回查单价；未配置单价的用量只计入 token，不计费。 */
  resolvePricing?: (modelId: string) => ModelPricing | undefined;
  /** 结算与重建的运行日志入口；缺省不写日志。 */
  eventLogger?: EventLogger;
  now?: () => number;
}

/** 自然日键（本地时区），与用户看到的“今天”一致。 */
function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 生成空日桶。 */
function emptyDay(): InsightsDayBucket {
  return {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    costMicrosByCurrency: {},
    sessionIds: [],
    subagentIds: [],
    models: {},
    tools: {},
  };
}

/** 校验并读取索引；版本不符或结构损坏时返回 undefined（由调用方隔离重建）。 */
function readIndex(file: string): InsightsIndex | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as InsightsIndex;
    if (
      !parsed ||
      parsed.version !== INDEX_VERSION ||
      typeof parsed.days !== 'object' ||
      typeof parsed.seen !== 'object' ||
      typeof parsed.scanWatermarks !== 'object'
    )
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * 7 天/30 天洞察服务；实例按项目创建，所有公开方法自行完成加锁与原子写。
 */
export class InsightsService {
  private readonly indexFile: string;
  private readonly indexDirectory: string;
  private readonly sessionsDirectory: string;
  private readonly resolvePricing?: (modelId: string) => ModelPricing | undefined;
  private readonly eventLogger?: EventLogger;
  private readonly now: () => number;

  constructor(options: InsightsServiceOptions) {
    this.indexDirectory = path.join(options.homeDirectory, '.kapibala', 'insights');
    this.indexFile = path.join(this.indexDirectory, 'daily-index.json');
    this.sessionsDirectory = options.sessionsDirectory;
    this.resolvePricing = options.resolvePricing;
    this.eventLogger = options.eventLogger;
    this.now = options.now ?? Date.now;
  }

  /** 读取并增量结算；返回最新索引的浅拷贝。 */
  settle(): InsightsIndex {
    const index = this.transaction((candidate) => {
      this.scanInto(candidate);
      return candidate;
    });
    this.report('settle', index);
    return index;
  }

  /** 删除派生缓存并从现有会话 JSONL 完整重建近 90 天统计，返回指定窗口快照。 */
  rebuild(days = 7): InsightsSnapshot {
    const index = this.transaction((candidate) => {
      candidate.days = {};
      candidate.seen = {};
      candidate.scanWatermarks = {};
      this.scanInto(candidate);
      return candidate;
    }, true);
    this.report('rebuild', index);
    return this.snapshot(days);
  }

  /** 非阻塞记录结算结果；日志失败不影响派生缓存。 */
  private report(operation: 'settle' | 'rebuild', index: InsightsIndex): void {
    void this.eventLogger?.record({
      level: 'info',
      domain: 'host.insights',
      event: `insights.${operation}`,
      sessionId: 'insights',
      fields: {
        count: Object.keys(index.days).length,
        status: operation,
      },
    });
  }

  /** 生成展示快照；默认最近 7 天。 */
  snapshot(days = 7): InsightsSnapshot {
    const index = this.settle();
    const window = Math.min(90, Math.max(1, Math.floor(days)));
    const today = this.now();
    const keys: string[] = [];
    for (let offset = window - 1; offset >= 0; offset--) {
      keys.push(dayKey(today - offset * 24 * 60 * 60 * 1000));
    }
    const models = new Map<string, { tokens: number; calls: number }>();
    const tools = new Map<string, { calls: number; successes: number }>();
    const totals = {
      tokens: 0,
      promptTokens: 0,
      completionTokens: 0,
      sessions: 0,
      subagents: 0,
    };
    const costMicrosByCurrency: Record<string, number> = {};
    const sessions = new Set<string>();
    const subagents = new Set<string>();
    const heatmap: InsightsSnapshot['heatmap'] = [];
    for (const key of keys) {
      const bucket = index.days[key];
      const dayCosts: Record<string, number> = {};
      if (!bucket) {
        heatmap.push({ date: key, tokens: 0, costMicrosByCurrency: dayCosts, sessions: 0 });
        continue;
      }
      const prompt = bucket.promptTokens;
      const completion = bucket.completionTokens;
      totals.promptTokens += prompt;
      totals.completionTokens += completion;
      totals.tokens += prompt + completion;
      for (const id of bucket.sessionIds) sessions.add(id);
      for (const id of bucket.subagentIds) subagents.add(id);
      for (const [currency, micros] of Object.entries(bucket.costMicrosByCurrency)) {
        costMicrosByCurrency[currency] = (costMicrosByCurrency[currency] ?? 0) + micros;
        dayCosts[currency] = micros;
      }
      for (const [modelId, stat] of Object.entries(bucket.models)) {
        const current = models.get(modelId) ?? { tokens: 0, calls: 0 };
        current.tokens += stat.tokens;
        current.calls += stat.calls;
        models.set(modelId, current);
      }
      for (const [name, stat] of Object.entries(bucket.tools)) {
        const current = tools.get(name) ?? { calls: 0, successes: 0 };
        current.calls += stat.calls;
        current.successes += stat.successes;
        tools.set(name, current);
      }
      heatmap.push({
        date: key,
        tokens: prompt + completion,
        costMicrosByCurrency: dayCosts,
        sessions: bucket.sessionIds.length,
      });
    }
    totals.sessions = sessions.size;
    totals.subagents = subagents.size;
    const cached = keys.reduce((sum, key) => sum + (index.days[key]?.cachedTokens ?? 0), 0);
    return {
      days: window,
      from: keys[0] ?? dayKey(today),
      to: keys.at(-1) ?? dayKey(today),
      heatmap,
      totals,
      cacheHitRate: totals.promptTokens > 0 ? cached / totals.promptTokens : 0,
      costMicrosByCurrency,
      models: [...models.entries()]
        .map(([modelId, stat]) => ({ modelId, ...stat }))
        .sort((a, b) => b.tokens - a.tokens),
      tools: [...tools.entries()]
        .map(([name, stat]) => ({
          name,
          ...stat,
          successRate: stat.calls > 0 ? stat.successes / stat.calls : 0,
        }))
        .sort((a, b) => b.calls - a.calls),
      rebuiltAt: this.now(),
    };
  }

  /** 在文件锁事务内执行；索引损坏时先隔离再重建，绝不把损坏文件当唯一真源。 */
  private transaction<T>(mutate: (index: InsightsIndex) => T, forceReset = false): T {
    fs.mkdirSync(this.indexDirectory, { recursive: true });
    return withFileLockSync(this.indexFile, () => {
      let index = readIndex(this.indexFile);
      if (!index) {
        if (fs.existsSync(this.indexFile) && !forceReset) {
          try {
            fs.renameSync(this.indexFile, `${this.indexFile}.corrupt-${this.now()}`);
          } catch {
            /* 隔离失败不阻断重建。 */
          }
        }
        index = { version: INDEX_VERSION, days: {}, seen: {}, scanWatermarks: {} };
      }
      const result = mutate(index);
      this.pruneSeen(index);
      writeTextFileAtomic(this.indexFile, `${JSON.stringify(index)}\n`);
      return result;
    });
  }

  /** 淘汰 90 天窗口外的去重键与日桶，控制索引体积。 */
  private pruneSeen(index: InsightsIndex): void {
    const cutoff = dayKey(this.now() - SEEN_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    for (const [key, day] of Object.entries(index.seen)) {
      if (day < cutoff) delete index.seen[key];
    }
    for (const day of Object.keys(index.days)) {
      if (day < cutoff) delete index.days[day];
    }
  }

  /** 扫描会话根（含一级项目子目录）；逐个文件按水位增量消费。 */
  private scanInto(index: InsightsIndex): void {
    const files: Array<{ key: string; file: string }> = [];
    const collect = (directory: string, prefix: string, depth: number): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          files.push({
            key: prefix ? `${prefix}/${entry.name}` : entry.name,
            file: path.join(directory, entry.name),
          });
        } else if (entry.isDirectory() && depth < 2) {
          collect(
            path.join(directory, entry.name),
            prefix ? `${prefix}/${entry.name}` : entry.name,
            depth + 1,
          );
        }
      }
    };
    collect(this.sessionsDirectory, '', 0);
    files.sort((a, b) => a.key.localeCompare(b.key));
    for (const { key, file } of files) {
      const previous = index.scanWatermarks[key];
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) continue;
      const resume =
        previous && stat.size > previous.size && stat.mtimeMs >= previous.mtimeMs
          ? previous
          : undefined;
      const start = resume?.byteOffset ?? 0;
      let scan: Awaited<ReturnType<typeof scanSessionFile>>;
      try {
        scan = scanSessionFile(
          file,
          start,
          key.replace(/^.*\//u, ''),
          this.resolvePricing,
          resume?.state,
        );
      } catch (error) {
        if (error instanceof SessionScanError) continue;
        throw error;
      }
      if (!scan) continue;
      this.mergeScan(index, key, scan, stat, start);
    }
  }

  /** 将一次增量扫描结果并入索引，按三维去重身份防止重复计费与翻倍。 */
  private mergeScan(
    index: InsightsIndex,
    fileKey: string,
    scan: Awaited<ReturnType<typeof scanSessionFile>>,
    stat: fs.Stats,
    start: number,
  ): void {
    if (!scan) return;
    const { sessionId, firstTimestamp, subagent } = scan.state;
    for (const usage of scan.usages) {
      const seenKey = `a:${usage.attemptId}`;
      if (index.seen[seenKey]) continue;
      const day = dayKey(usage.timestamp);
      index.seen[seenKey] = day;
      const bucket = index.days[day] ?? emptyDay();
      index.days[day] = bucket;
      bucket.promptTokens += usage.promptTokens;
      bucket.completionTokens += usage.completionTokens;
      bucket.cachedTokens += usage.cachedTokens;
      for (const [currency, micros] of Object.entries(usage.costMicrosByCurrency))
        bucket.costMicrosByCurrency[currency] =
          (bucket.costMicrosByCurrency[currency] ?? 0) + micros;
      const model = bucket.models[usage.modelId] ?? { tokens: 0, calls: 0 };
      bucket.models[usage.modelId] = model;
      model.tokens += usage.promptTokens + usage.completionTokens;
      model.calls++;
    }
    // 会话计数不依赖是否有 usage：只出现过工具调用的会话同样计入活跃会话。
    const sessionSeenKey = `s:${sessionId}`;
    if (!index.seen[sessionSeenKey]) {
      const day = dayKey(firstTimestamp || this.now());
      index.seen[sessionSeenKey] = day;
      const bucket = index.days[day] ?? emptyDay();
      index.days[day] = bucket;
      bucket.sessionIds.push(sessionId);
    }
    if (subagent) {
      const seenKey = `u:${sessionId}`;
      if (!index.seen[seenKey]) {
        const day = dayKey(firstTimestamp || this.now());
        index.seen[seenKey] = day;
        const bucket = index.days[day] ?? emptyDay();
        index.days[day] = bucket;
        bucket.subagentIds.push(sessionId);
      }
    }
    for (const call of scan.toolCalls) {
      const seenKey = `t:${sessionId}:${call.toolCallId}`;
      if (index.seen[seenKey]) continue;
      const day = dayKey(call.timestamp);
      index.seen[seenKey] = day;
      const bucket = index.days[day] ?? emptyDay();
      index.days[day] = bucket;
      const toolStat = bucket.tools[call.name] ?? { calls: 0, successes: 0 };
      bucket.tools[call.name] = toolStat;
      toolStat.calls++;
      if (call.success) toolStat.successes++;
    }
    index.scanWatermarks[fileKey] = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      byteOffset: start + scan.consumedBytes,
      state: scan.state,
    };
  }
}
