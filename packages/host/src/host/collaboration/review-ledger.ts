/**
 * @fileoverview 协作审查持久化存储、意图账本（`ledger.jsonl`）与崩溃重启对账引擎。
 *
 * 存储布局：
 * `~/.kapibala/collaborations/<projectKey>/<runId>/`（目录 `0700`、文件 `0600`）：
 * - `run.json`：原子写入的主运行记录（含乐观锁 `version` 与单调 `seq`）；
 * - `ledger.jsonl`：每步按 `(runId, round, phase, snapshotId)` 先写 `intent` 后写 `outcome` 的意图账本；
 * - `round-<n>.json`：按轮次独立落盘的脱敏结构化报告，支持游标分页读取。
 *
 * 崩溃恢复安全边界：
 * `reconcileOnStartup()` 扫描所有未终结运行记录，凡存在已写 `intent` 却无对应 `outcome` 的悬空步骤，
 * 一律将运行状态收敛至 `awaiting_confirmation` 并记录对账结案项，严禁重启后自动重放修复。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renameAtomicSync } from '../checkpoint/lock.js';
import { redactText } from '../redaction.js';
import {
  CollaborationError,
  type CollaborationFinding,
  type CollaborationLedgerEntry,
  type CollaborationPhase,
  type CollaborationReviewReport,
  type CollaborationRun,
  isTerminalCollaborationStatus,
} from './review-types.js';

let atomicTempSeq = 0;

/** 协作审查持久化账本配置项。 */
export interface CollaborationLedgerOptions {
  /** 覆盖用户主目录，便于测试隔离与定制数据目录。 */
  readonly homeDir?: string;
  /** 可注入时钟，便于单测确定性校验时间戳。 */
  readonly now?: () => number;
}

/** 写入意图账本时的通用步骤键参数。 */
export interface LedgerStepKeyInput {
  readonly projectKey: string;
  readonly runId: string;
  readonly round: number;
  readonly phase: CollaborationPhase;
  readonly snapshotId: string;
}

/** 按轮次分页读取脱敏审查报告的游标参数。 */
export interface ReadRoundReportOptions {
  /** `findings` 分页起始偏移量（默认 `0`）。 */
  readonly cursor?: number;
  /** 单页最多返回的 `findings` 条数（缺省返回全部）。 */
  readonly limit?: number;
}

/** 按轮次分页读取脱敏审查报告的返回结构。 */
export interface PaginatedRoundReport {
  readonly round: number;
  readonly report: CollaborationReviewReport;
  readonly findingsPage: readonly CollaborationFinding[];
  readonly totalFindings: number;
  readonly cursor: number;
  readonly nextCursor?: number;
}

/** 启动对账结果：列出本次被安全收敛为 `awaiting_confirmation` 的运行记录及悬空意图清单。 */
export interface ReconcileStartupResult {
  readonly reconciledRuns: readonly CollaborationRun[];
  readonly danglingIntents: readonly CollaborationLedgerEntry[];
}

/**
 * 计算意图账本步骤的稳定幂等键 `(runId, round, phase, snapshotId)`。
 *
 * 取舍：以 `|` 拼接规范化字段，保证同一阶段重复查询与重启对账可按精确 O(1) 键值匹配。
 */
export function buildLedgerIdempotencyKey(input: {
  readonly runId: string;
  readonly round: number;
  readonly phase: CollaborationPhase;
  readonly snapshotId: string;
}): string {
  return `${input.runId}|${input.round}|${input.phase}|${input.snapshotId}`;
}

/**
 * 将 `projectKey` 或 `runId` 规范化为无目录穿越、无斜杠的安全单段目录名。
 *
 * 失败边界：空字符串或含控制字符的异常输入直接抛出 `COLLABORATION_INVALID_INPUT`。
 */
export function toSafeStorageSegment(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new CollaborationError('COLLABORATION_INVALID_INPUT', `Invalid ${fieldName}`);
  }
  if (/^[A-Za-z0-9._-]+$/.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return trimmed;
  }
  const digest = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
  const cleaned = trimmed.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || fieldName;
  return `${cleaned}-${digest}`;
}

function ensureSecureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      /* 忽略只读文件系统或受限平台的 chmod 异常。 */
    }
  }
}

function writeAtomicJsonFile(targetPath: string, payload: unknown): void {
  const dir = path.dirname(targetPath);
  ensureSecureDir(dir);
  const tempPath = `${targetPath}.tmp-${process.pid}-${++atomicTempSeq}-${Date.now()}`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tempPath, 0o600);
      } catch {
        /* 忽略权限同步异常。 */
      }
    }
    renameAtomicSync(tempPath, targetPath);
  } finally {
    if (fs.existsSync(tempPath)) {
      fs.rmSync(tempPath, { force: true });
    }
  }
}

function redactReportForStorage(
  report: CollaborationReviewReport,
  knownSecrets: readonly string[],
): CollaborationReviewReport {
  const redact = (value: string) => redactText(value, knownSecrets);
  return {
    ...report,
    summary: redact(report.summary),
    ...(report.rawRedactedExcerpt !== undefined
      ? { rawRedactedExcerpt: redact(report.rawRedactedExcerpt) }
      : {}),
    coverageGaps: report.coverageGaps.map((gap) => ({
      ...gap,
      reason: redact(gap.reason),
    })),
    checks: report.checks.map((check) => ({
      ...check,
      ...(check.summary !== undefined ? { summary: redact(check.summary) } : {}),
    })),
    findings: report.findings.map((finding) => ({
      ...finding,
      title: redact(finding.title),
      body: redact(finding.body),
      evidence: redact(finding.evidence),
      ...(finding.suggestion !== undefined ? { suggestion: redact(finding.suggestion) } : {}),
      ...(finding.userNote !== undefined ? { userNote: redact(finding.userNote) } : {}),
    })),
  };
}

/**
 * 协作审查持久化账本管理器。
 *
 * 负责 `run.json`、`ledger.jsonl` 与 `round-<n>.json` 的原子落盘、分页读取与启动崩溃对账。
 */
export class CollaborationReviewLedger {
  private readonly homeDirOverride?: string;
  private readonly now: () => number;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(options: CollaborationLedgerOptions = {}) {
    this.homeDirOverride = options.homeDir;
    this.now = options.now ?? Date.now;
  }

  /** 返回协作审查根目录 `~/.kapibala/collaborations`。 */
  getRootDir(): string {
    const homeDir = this.homeDirOverride ?? os.homedir();
    return path.join(homeDir, '.kapibala', 'collaborations');
  }

  /** 返回指定项目桶目录 `~/.kapibala/collaborations/<projectKey>`。 */
  getProjectDir(projectKey: string): string {
    return path.join(this.getRootDir(), toSafeStorageSegment(projectKey, 'projectKey'));
  }

  /** 返回指定协作运行目录 `~/.kapibala/collaborations/<projectKey>/<runId>`。 */
  getRunDir(projectKey: string, runId: string): string {
    return path.join(this.getProjectDir(projectKey), toSafeStorageSegment(runId, 'runId'));
  }

  /** 原子持久化 `run.json`（目录 `0700`、文件 `0600`）。 */
  saveRun(run: CollaborationRun): void {
    const runDir = this.getRunDir(run.projectKey, run.runId);
    writeAtomicJsonFile(path.join(runDir, 'run.json'), run);
  }

  /** 读取单条协作运行记录；不存在或损坏时返回 `undefined`。 */
  readRun(projectKey: string, runId: string): CollaborationRun | undefined {
    const runPath = path.join(this.getRunDir(projectKey, runId), 'run.json');
    if (!fs.existsSync(runPath)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(runPath, 'utf8')) as CollaborationRun;
      if (parsed && typeof parsed === 'object' && typeof parsed.runId === 'string') {
        return parsed;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** 列出指定项目（或全部项目）下的协作运行记录，按 `updatedAt` 降序返回。 */
  listRuns(projectKey?: string): CollaborationRun[] {
    const rootDir = this.getRootDir();
    if (!fs.existsSync(rootDir)) return [];

    const projectDirs = projectKey
      ? [this.getProjectDir(projectKey)]
      : fs
          .readdirSync(rootDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(rootDir, entry.name));

    const runs: CollaborationRun[] = [];
    for (const projectDir of projectDirs) {
      if (!fs.existsSync(projectDir)) continue;
      let runEntries: fs.Dirent[];
      try {
        runEntries = fs.readdirSync(projectDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of runEntries) {
        if (!entry.isDirectory()) continue;
        const runPath = path.join(projectDir, entry.name, 'run.json');
        if (!fs.existsSync(runPath)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(runPath, 'utf8')) as CollaborationRun;
          if (parsed && typeof parsed === 'object' && typeof parsed.runId === 'string') {
            runs.push(parsed);
          }
        } catch {
          /* 跳过损坏的单个 run.json，不阻塞其他运行记录读取。 */
        }
      }
    }
    return runs.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 在派发副作用或昂贵审查步骤前先向 `ledger.jsonl` 追加 `intent` 记录。 */
  recordIntent(input: LedgerStepKeyInput): CollaborationLedgerEntry {
    const entry: CollaborationLedgerEntry = {
      entryType: 'intent',
      idempotencyKey: buildLedgerIdempotencyKey(input),
      runId: input.runId,
      round: input.round,
      phase: input.phase,
      snapshotId: input.snapshotId,
      timestamp: this.now(),
    };
    this.appendLedgerEntry(input.projectKey, input.runId, entry);
    return entry;
  }

  /** 在步骤结算后向 `ledger.jsonl` 追加对应 `outcome` 记录，与先前 `intent` 闭环。 */
  recordOutcome(
    input: LedgerStepKeyInput & {
      readonly outcomeStatus: NonNullable<CollaborationLedgerEntry['outcomeStatus']>;
      readonly reason?: string;
    },
  ): CollaborationLedgerEntry {
    const entry: CollaborationLedgerEntry = {
      entryType: 'outcome',
      idempotencyKey: buildLedgerIdempotencyKey(input),
      runId: input.runId,
      round: input.round,
      phase: input.phase,
      snapshotId: input.snapshotId,
      timestamp: this.now(),
      outcomeStatus: input.outcomeStatus,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    };
    this.appendLedgerEntry(input.projectKey, input.runId, entry);
    return entry;
  }

  /** 读取 `ledger.jsonl` 全部合法行，单行断电半写自动容错跳过。 */
  readLedgerEntries(projectKey: string, runId: string): CollaborationLedgerEntry[] {
    const ledgerPath = path.join(this.getRunDir(projectKey, runId), 'ledger.jsonl');
    if (!fs.existsSync(ledgerPath)) return [];
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    const entries: CollaborationLedgerEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as CollaborationLedgerEntry;
        if (
          parsed &&
          typeof parsed === 'object' &&
          (parsed.entryType === 'intent' || parsed.entryType === 'outcome') &&
          typeof parsed.idempotencyKey === 'string'
        ) {
          entries.push(parsed);
        }
      } catch {
        /* 容错跳过尾行半写，防止崩溃截断破坏重启对账。 */
      }
    }
    return entries;
  }

  /** 找出已写入 `intent` 但尚无匹配 `outcome` 的悬空步骤列表。 */
  findDanglingIntents(projectKey: string, runId: string): CollaborationLedgerEntry[] {
    const entries = this.readLedgerEntries(projectKey, runId);
    const pendingByKey = new Map<string, CollaborationLedgerEntry[]>();
    for (const entry of entries) {
      if (entry.entryType === 'intent') {
        const list = pendingByKey.get(entry.idempotencyKey) ?? [];
        list.push(entry);
        pendingByKey.set(entry.idempotencyKey, list);
      } else {
        const list = pendingByKey.get(entry.idempotencyKey);
        if (list && list.length > 0) {
          list.shift();
          if (list.length === 0) pendingByKey.delete(entry.idempotencyKey);
        }
      }
    }
    const dangling: CollaborationLedgerEntry[] = [];
    for (const list of pendingByKey.values()) {
      dangling.push(...list);
    }
    return dangling;
  }

  /**
   * 原子持久化指定轮次的脱敏审查报告 `round-<round>.json`。
   *
   * 纵深防御：写入前再次执行 `redactText` 过滤，确保磁盘报告绝不留存已知凭据或常见密钥字面量。
   */
  writeRoundReport(
    projectKey: string,
    runId: string,
    round: number,
    report: CollaborationReviewReport,
    knownSecrets: readonly string[] = [],
  ): string {
    if (!Number.isInteger(round) || round < 1) {
      throw new CollaborationError('COLLABORATION_INVALID_INPUT', `Invalid round number: ${round}`);
    }
    const fileName = `round-${round}.json`;
    const targetPath = path.join(this.getRunDir(projectKey, runId), fileName);
    writeAtomicJsonFile(targetPath, redactReportForStorage(report, knownSecrets));
    return fileName;
  }

  /** 按轮次和分页游标读取脱敏审查报告；文件不存在时返回 `undefined`。 */
  readRoundReport(
    projectKey: string,
    runId: string,
    round: number,
    options: ReadRoundReportOptions = {},
  ): PaginatedRoundReport | undefined {
    if (!Number.isInteger(round) || round < 1) return undefined;
    const reportPath = path.join(this.getRunDir(projectKey, runId), `round-${round}.json`);
    if (!fs.existsSync(reportPath)) return undefined;
    let report: CollaborationReviewReport;
    try {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as CollaborationReviewReport;
    } catch {
      return undefined;
    }
    const totalFindings = report.findings.length;
    const cursor = Math.max(0, Math.floor(options.cursor ?? 0));
    const limit =
      options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : totalFindings;
    const findingsPage = report.findings.slice(cursor, cursor + limit);
    const nextOffset = cursor + findingsPage.length;
    return {
      round,
      report,
      findingsPage,
      totalFindings,
      cursor,
      ...(nextOffset < totalFindings ? { nextCursor: nextOffset } : {}),
    };
  }

  /** 列出指定运行已落盘的所有轮次报告序号（升序）。 */
  listRoundReportNumbers(projectKey: string, runId: string): number[] {
    const runDir = this.getRunDir(projectKey, runId);
    if (!fs.existsSync(runDir)) return [];
    const rounds: number[] = [];
    for (const entry of fs.readdirSync(runDir)) {
      const match = /^round-(\d+)\.json$/.exec(entry);
      if (match) {
        const n = Number.parseInt(match[1]!, 10);
        if (Number.isInteger(n) && n >= 1) rounds.push(n);
      }
    }
    return rounds.sort((a, b) => a - b);
  }

  /**
   * 宿主重启启动对账：扫描未终结协作运行记录，将含悬空 `intent` 或中断在途态的运行统一收敛为
   * `awaiting_confirmation`，并补写对账 `outcome` 防止下次重启重复触发；严禁自动重放任何修复操作。
   */
  reconcileOnStartup(options: { readonly projectKey?: string } = {}): ReconcileStartupResult {
    const runs = this.listRuns(options.projectKey);
    const reconciledRuns: CollaborationRun[] = [];
    const allDangling: CollaborationLedgerEntry[] = [];

    for (const run of runs) {
      if (isTerminalCollaborationStatus(run.status)) continue;
      const dangling = this.findDanglingIntents(run.projectKey, run.runId);
      const interruptedInFlight =
        run.status === 'reviewing' || run.status === 'fixing' || run.status === 'pending';

      if (dangling.length === 0 && !interruptedInFlight) {
        continue;
      }

      for (const intent of dangling) {
        allDangling.push(intent);
        this.recordOutcome({
          projectKey: run.projectKey,
          runId: run.runId,
          round: intent.round,
          phase: intent.phase,
          snapshotId: intent.snapshotId,
          outcomeStatus: 'reconciled_awaiting_confirmation',
          reason: 'reconciled_on_startup',
        });
      }

      const lastDangling = dangling.at(-1);
      const pendingReason = lastDangling
        ? `dangling_intent:${lastDangling.phase}:round-${lastDangling.round}`
        : `interrupted_in_flight:${run.phase}:round-${run.currentRound}`;

      const updated: CollaborationRun = {
        ...run,
        status: 'awaiting_confirmation',
        pendingAction: 'confirm_reconciled_step',
        pendingReason,
        version: run.version + 1,
        seq: run.seq + 1,
        updatedAt: this.now(),
      };
      this.saveRun(updated);
      reconciledRuns.push(updated);
    }

    return { reconciledRuns, danglingIntents: allDangling };
  }

  /** 校验运行记录存在、处于非终态且乐观锁版本号匹配。 */
  requireActiveVersion(
    projectKey: string,
    runId: string,
    expectedVersion: number,
  ): CollaborationRun {
    const run = this.readRun(projectKey, runId);
    if (!run) throw new CollaborationError('COLLABORATION_RUN_NOT_FOUND', `Run ${runId} not found`);
    if (run.version !== expectedVersion) {
      throw new CollaborationError(
        'COLLABORATION_VERSION_CONFLICT',
        `Expected v${expectedVersion}, got v${run.version}`,
      );
    }
    if (isTerminalCollaborationStatus(run.status)) {
      throw new CollaborationError('COLLABORATION_INVALID_STATE', `Terminal run: ${run.status}`);
    }
    return run;
  }

  /** 按 `runId` 在进程内 FIFO 队列串行化执行回调，防同运行并发写竞争。 */
  async withRunLock<R>(runId: string, fn: () => Promise<R>): Promise<R> {
    const prev = this.locks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => next);
    this.locks.set(runId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(runId) === tail) this.locks.delete(runId);
    }
  }

  /** 根据运行记录构造轻量增量广播事件（绝不携带大补丁或明文凭据）。 */
  toUpdateEvent(run: CollaborationRun, summary?: string) {
    return {
      runId: run.runId,
      sessionId: run.sessionId,
      seq: run.seq,
      version: run.version,
      phase: run.phase,
      round: run.currentRound,
      status: run.status,
      ...(run.pendingAction ? { pendingAction: run.pendingAction } : {}),
      ...(summary ? { summary: summary.slice(0, 240) } : {}),
      timestamp: run.updatedAt,
    };
  }

  /** 按指定变更补丁递增 `version` / `seq` 并原子落盘，返回新运行状态与对应轻量广播事件。 */
  commitTransition(run: CollaborationRun, patch: Partial<CollaborationRun>, summary?: string) {
    const updated: CollaborationRun = {
      ...run,
      ...patch,
      version: run.version + 1,
      seq: run.seq + 1,
      updatedAt: this.now(),
    };
    this.saveRun(updated);
    return { run: updated, event: this.toUpdateEvent(updated, summary) };
  }

  /** 将协作审计事件安全写入 `host.collaboration` 域，写入失败不中断已落盘状态机。 */
  async recordAudit(
    logger: { recordAudit: (e: any) => Promise<void> } | undefined,
    run: CollaborationRun,
    event: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    if (!logger) return;
    try {
      await logger.recordAudit({
        level: 'info',
        domain: 'host.collaboration',
        event,
        sessionId: run.sessionId,
        runId: run.runId,
        fields,
      });
    } catch {
      /* 审计异常不破坏已落盘状态机。 */
    }
  }

  private appendLedgerEntry(
    projectKey: string,
    runId: string,
    entry: CollaborationLedgerEntry,
  ): void {
    const runDir = this.getRunDir(projectKey, runId);
    ensureSecureDir(runDir);
    const ledgerPath = path.join(runDir, 'ledger.jsonl');
    fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(ledgerPath, 0o600);
      } catch {
        /* 忽略权限同步异常。 */
      }
    }
  }
}
