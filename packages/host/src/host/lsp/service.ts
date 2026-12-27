/**
 * @fileoverview LSP 诊断服务：摘要门禁、串行新鲜度、连续失败熔断与摘要化回注。
 *
 * 设计取舍：
 * - 启动语言服务器前必须命中已批准摘要；摘要绑定命令、参数与项目真实路径。
 * - 同一文档的并发诊断只有最新序号可回注，旧结果直接丢弃，避免写入后旧诊断误导模型。
 * - 同语言、同启动摘要连续 3 次启动/超时/协议失败即熔断；重新批准后下一次检查可重试。
 *   只记录安全原因，不记录 stderr 或绝对路径。
 * - 回注前统一裁剪：最多 20 条、单条 240 字符、总计 4 KiB，防止诊断撑爆上下文。
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';
import { collectDiagnostics } from './client.js';
import { type LanguageServer, listLanguageServers, resolveLanguageServer } from './registry.js';
import type {
  LspDiagnostic,
  LspDiagnosticsResult,
  LspServerStatus,
  LspSkippedReason,
  LspSnapshot,
} from './types.js';

/** 连续失败熔断阈值。 */
const MAX_FAILURES = 3;
/** 回注总字符上限。 */
const MAX_FEEDBACK_CHARS = 4096;
/** 必须显式告知模型“检查未完成”的失败类原因；普通不适用原因保持静默。 */
const INCOMPLETE_SKIPS: ReadonlySet<LspSkippedReason> = new Set([
  'circuit-open',
  'timeout',
  'server-exited',
  'protocol-limit',
  'binary-missing',
  'server-error',
]);

/** 批准文件结构；只保存摘要与展示元数据，不保存服务器输出。 */
interface ApprovalFile {
  version: number;
  digests: Record<string, LspApproval>;
}

/** 每次授权都生成新身份；旧账本仅存时间戳，读取时继续认可。 */
interface LspApproval {
  languageId: string;
  command: string;
  approvedAt: number;
  id?: string;
}

/** 熔断状态随批准轮次失效，正在结束的旧诊断只能修改旧轮次内的计数。 */
interface CircuitState {
  approvalGeneration: string | number;
  failures: number;
  lastFailure?: LspSkippedReason;
}

/** 构造参数。 */
export interface LspServiceOptions {
  homeDirectory: string;
  /** 项目真实路径（realpath 归一后）。 */
  projectRoot: string;
  enabled?: boolean;
  diagnoseTimeoutMs?: number;
  eventLogger?: EventLogger;
}

/** 语言服务单例；按项目创建，审批文件跨项目共享但按摘要隔离。 */
export class LspService {
  private static readonly services = new Map<string, LspService>();
  private readonly projectRoot: string;
  private readonly approvalFile: string;
  private readonly eventLogger?: EventLogger;
  private readonly diagnoseTimeoutMs: number;
  private readonly enabled: boolean;
  private readonly circuits = new Map<string, CircuitState>();
  private readonly versions = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: LspServiceOptions) {
    this.projectRoot = fs.realpathSync.native(options.projectRoot);
    this.approvalFile = path.join(options.homeDirectory, '.kapibala', 'lsp', 'approvals.json');
    this.eventLogger = options.eventLogger;
    this.enabled = options.enabled ?? true;
    this.diagnoseTimeoutMs = options.diagnoseTimeoutMs ?? 2500;
  }

  /** 以宿主主目录和逻辑项目根复用诊断进度，让状态查询、审批和工作树会话观察同一熔断器。 */
  static forProject(options: LspServiceOptions): LspService {
    const projectRoot = fs.realpathSync.native(options.projectRoot);
    const key = JSON.stringify([path.resolve(options.homeDirectory), projectRoot]);
    const existing = LspService.services.get(key);
    if (existing) return existing;
    const service = new LspService({ ...options, projectRoot });
    LspService.services.set(key, service);
    return service;
  }

  /** 当前注册表与批准/熔断状态；用于 `/lsp`、桌面与协议展示。 */
  snapshot(): LspSnapshot {
    const approvals = this.readApprovals();
    return {
      projectRootDigest: digestPath(this.projectRoot),
      enabled: this.enabled,
      servers: listLanguageServers(this.projectRoot).map((server) =>
        this.statusOf(server, approvals),
      ),
    };
  }

  /** 批准当前启动摘要；每次批准写入新轮次，诊断宿主据此重置同摘要的熔断状态。 */
  approve(languageId: string): LspSnapshot {
    const server = listLanguageServers(this.projectRoot).find(
      (entry) => entry.languageId === languageId,
    );
    if (!server) throw new Error('LSP_LANGUAGE_UNSUPPORTED');
    this.updateApprovals((file) => {
      file.digests[server.digest] = {
        languageId: server.languageId,
        command: server.command,
        approvedAt: Date.now(),
        id: randomUUID(),
      };
    });
    void this.eventLogger?.recordAudit({
      level: 'info',
      domain: 'host.lsp',
      event: 'lsp.digest_approved',
      sessionId: 'lsp',
      fields: {
        lspLanguage: server.languageId,
        resourceId: server.digest.slice(0, 16),
        lspStatus: 'approved',
      },
    });
    return this.snapshot();
  }

  /** 撤销指定语言的批准；下次诊断立即回到未批准。 */
  revoke(languageId: string): LspSnapshot {
    const servers = listLanguageServers(this.projectRoot).filter(
      (entry) => entry.languageId === languageId,
    );
    if (servers.length === 0) throw new Error('LSP_LANGUAGE_UNSUPPORTED');
    this.updateApprovals((file) => {
      for (const server of servers) delete file.digests[server.digest];
    });
    void this.eventLogger?.recordAudit({
      level: 'info',
      domain: 'host.lsp',
      event: 'lsp.digest_revoked',
      sessionId: 'lsp',
      fields: { lspLanguage: languageId, lspStatus: 'revoked' },
    });
    return this.snapshot();
  }

  /**
   * 对单个文件做一次写后诊断；任何失败都降级为空诊断，绝不向工具调用抛错。
   *
   * @param filePath 绝对路径；必须位于项目根内
   * @param content 当前磁盘内容（由调用方读取）
   */
  async diagnose(
    filePath: string,
    content: string,
    options: {
      executionRoot?: string;
      signal?: AbortSignal;
      semantic?: import('./client.js').LspDiagnoseRequest['semantic'];
      activeQuery?: boolean;
    } = {},
  ): Promise<LspDiagnosticsResult> {
    if (!this.enabled) return { skipped: 'disabled', diagnostics: [] };
    if (options.signal?.aborted) return { skipped: 'disabled', diagnostics: [] };
    const server = resolveLanguageServer(filePath, this.projectRoot);
    if (!server) return { skipped: 'unsupported', diagnostics: [] };
    let absolute: string;
    let root: string;
    try {
      root = options.executionRoot
        ? fs.realpathSync.native(options.executionRoot)
        : this.projectRoot;
      absolute = fs.realpathSync.native(filePath);
    } catch {
      return { skipped: 'outside-project', diagnostics: [] };
    }
    if (!isWithin(root, absolute)) return { skipped: 'outside-project', diagnostics: [] };
    const version = (this.versions.get(absolute) ?? 0) + 1;
    if (!options.activeQuery) this.versions.set(absolute, version);
    const run = this.queue
      .catch(() => {})
      .then(async (): Promise<LspDiagnosticsResult> => {
        if (options.signal?.aborted) return { skipped: 'disabled', diagnostics: [] };
        if (!options.activeQuery && this.versions.get(absolute) !== version)
          return { languageId: server.languageId, diagnostics: [] } satisfies LspDiagnosticsResult;
        const current = resolveLanguageServer(absolute, this.projectRoot);
        if (!current) return { skipped: 'unsupported', diagnostics: [] };
        const approval = this.readApprovals().digests[current.digest];
        if (!approval) {
          this.log('info', 'lsp.diagnostic_skipped', current, { skipped: 'not-approved' });
          return { skipped: 'not-approved', diagnostics: [] };
        }
        const circuit = this.circuitFor(current, approval) ?? {
          approvalGeneration: approval.id ?? approval.approvedAt,
          failures: 0,
        };
        if (circuit.failures >= MAX_FAILURES) {
          this.log('info', 'lsp.diagnostic_skipped', current, { skipped: 'circuit-open' });
          return { skipped: 'circuit-open', diagnostics: [] };
        }
        const launch = current.launch;
        if (!launch) {
          this.log('info', 'lsp.diagnostic_skipped', current, { skipped: 'binary-missing' });
          return { skipped: 'binary-missing', diagnostics: [] };
        }
        this.circuits.set(this.circuitKey(current), circuit);
        try {
          const result = await collectDiagnostics({
            binary: launch.executable,
            args: launch.args,
            extraPathDirs: launch.extraPathDirs,
            projectRoot: root,
            filePath: absolute,
            languageId: current.languageId,
            content,
            timeoutMs: this.diagnoseTimeoutMs,
            semantic: options.semantic,
            signal: options.signal,
          });
          circuit.failures = 0;
          circuit.lastFailure = undefined;
          const diagnostics =
            options.activeQuery || this.versions.get(absolute) === version
              ? bound(result.diagnostics)
              : [];
          this.log('info', 'lsp.diagnostics', current, {
            skipped: 'none',
            count: diagnostics.length,
            fileDigest: digestPath(absolute).slice(0, 16),
          });
          return {
            languageId: current.languageId,
            diagnostics,
            semanticText: result.semanticText,
          } satisfies LspDiagnosticsResult;
        } catch (error) {
          if (options.signal?.aborted) return { skipped: 'disabled', diagnostics: [] };
          if (options.activeQuery && (error as { code?: number }).code === -32801) throw error;
          circuit.failures++;
          const reason = safeFailure(error);
          circuit.lastFailure = reason;
          this.log('warn', 'lsp.diagnostic_failed', current, {
            skipped: reason,
            count: circuit.failures,
            fileDigest: digestPath(absolute).slice(0, 16),
          });
          return { skipped: reason, diagnostics: [] } satisfies LspDiagnosticsResult;
        }
      });
    this.queue = run;
    return run;
  }

  /** 将诊断渲染为回注给模型的紧凑块；无诊断返回 undefined。 */
  renderForModel(relativePath: string, diagnostics: readonly LspDiagnostic[]): string | undefined {
    if (diagnostics.length === 0) return undefined;
    const lines = diagnostics.map(
      (diagnostic) =>
        `${diagnostic.line}:${diagnostic.character} ${diagnostic.severity}: ${escapeXml(redactCommonSecrets(diagnostic.message))}`,
    );
    // 当前客户端不消费 documentVersion，统一显式标记 unversioned，避免模型误以为是版本精确结果。
    const text = `<diagnostics file="${escapeXml(relativePath)}" unversioned="true">\n${lines.join('\n')}\n</diagnostics>`;
    return text.length <= MAX_FEEDBACK_CHARS
      ? text
      : `${text.slice(0, MAX_FEEDBACK_CHARS)}\n[lsp diagnostics truncated]`;
  }

  /**
   * 渲染“检查未完成”提示；仅在超时/崩溃/协议/熔断等失败原因时返回。
   *
   * 设计取舍：未批准、语言不支持等普通不适用场景保持静默，避免每次编辑都产生噪声；
   * 但已开始的检查失败绝不静默，否则会被模型误读为“无错误”。
   */
  renderIncomplete(
    relativePath: string,
    skipped: LspSkippedReason | undefined,
  ): string | undefined {
    if (!skipped || !INCOMPLETE_SKIPS.has(skipped)) return undefined;
    const file = escapeXml(relativePath);
    return `<diagnostics file="${file}" unversioned="true" status="incomplete" reason="${skipped}">\n[LSP 诊断未完成: ${skipped}，不代表检查通过]\n</diagnostics>`;
  }

  /** 语言 ID 区分共享同一启动命令的语言；摘要区分该语言的历次解析目标。 */
  private circuitKey(server: LanguageServer): string {
    return `${server.languageId}:${server.digest}`;
  }

  /** 替换启动目标和重新批准均不继承原失败计数；切回旧目标时仍读取其原授权轮次。 */
  private circuitFor(server: LanguageServer, approval?: LspApproval): CircuitState | undefined {
    if (!approval) return undefined;
    const state = this.circuits.get(this.circuitKey(server));
    return state?.approvalGeneration === (approval.id ?? approval.approvedAt) ? state : undefined;
  }

  /** 用当前批准轮次组装服务器状态；连续失败达到阈值即熔断。 */
  private statusOf(server: LanguageServer, approvals: ApprovalFile): LspServerStatus {
    const approval = approvals.digests[server.digest];
    const circuit = this.circuitFor(server, approval);
    const failures = circuit?.failures ?? 0;
    return {
      languageId: server.languageId,
      command: server.command,
      digest: server.digest,
      available: server.available,
      approved: Boolean(approval),
      consecutiveFailures: failures,
      disabled: failures >= MAX_FAILURES,
      ...(circuit?.lastFailure ? { lastFailure: circuit.lastFailure } : {}),
    };
  }

  /** 读取批准文件；损坏时视为全部未批准，绝不扩大授权。 */
  private readApprovals(): ApprovalFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.approvalFile, 'utf8')) as ApprovalFile;
      if (
        parsed?.version === 1 &&
        parsed.digests &&
        typeof parsed.digests === 'object' &&
        !Array.isArray(parsed.digests)
      )
        return parsed;
    } catch {
      /* 缺失或损坏都回退为空批准集。 */
    }
    return { version: 1, digests: {} };
  }

  /** 在文件锁内原子更新批准集。 */
  private updateApprovals(mutate: (file: ApprovalFile) => void): void {
    fs.mkdirSync(path.dirname(this.approvalFile), { recursive: true });
    withFileLockSync(this.approvalFile, () => {
      const file = this.readApprovals();
      mutate(file);
      writeTextFileAtomic(this.approvalFile, `${JSON.stringify(file)}\n`);
    });
  }

  /** 运行日志；失败原因必须已在入口转为安全短码。 */
  private log(
    level: 'info' | 'warn',
    event: string,
    server: LanguageServer,
    fields: { skipped: string; count?: number; fileDigest?: string },
  ): void {
    void this.eventLogger?.record({
      level,
      domain: 'host.lsp',
      event,
      sessionId: 'lsp',
      fields: {
        lspLanguage: server.languageId,
        lspStatus: fields.skipped,
        lspErrorCount: fields.count,
        pathDigest: fields.fileDigest,
      },
    });
  }
}

/** 诊断数量与消息长度双重裁剪。 */
function bound(diagnostics: readonly LspDiagnostic[]): LspDiagnostic[] {
  return diagnostics.slice(0, 20).map((diagnostic) => ({
    ...diagnostic,
    message: Array.from(diagnostic.message).slice(0, 240).join(''),
  }));
}

/** 失败原因归一为安全短码；绝不回显 stderr 或路径。 */
function safeFailure(error: unknown): LspSkippedReason {
  const message = error instanceof Error ? error.message : 'unknown';
  if (/timed out/u.test(message)) return 'timeout';
  if (/exited/u.test(message)) return 'server-exited';
  if (/size|buffer|frame/iu.test(message)) return 'protocol-limit';
  if (/ENOENT/u.test(message)) return 'binary-missing';
  return 'server-error';
}

/** 路径摘要；日志与展示均只暴露前 16 位。 */
function digestPath(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 判断子路径是否位于根内（已 resolve）。 */
function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    Boolean(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** 诊断内容与文件名都来自数据面，须留在 XML 文本或属性内。 */
function escapeXml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}
