import type { SessionEvent } from '@kiturone/kapibala';

/** CLI 无头输出格式。 */
export type CliOutputFormat = 'text' | 'json' | 'stream-json';

/** 非交互模式下遇到需要审批的工具调用时的处理策略。 */
export type ApprovalBlockedPolicy = 'abort' | 'continue';

/** 无头流终态结果分类。 */
export type HeadlessOutcome =
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'max_turns'
  | 'budget_exceeded'
  | 'approval_blocked';

/** 无头运行稳定退出码契约。 */
export const HEADLESS_EXIT_CODES = {
  completed: 0,
  failed: 1,
  invalidConfig: 2,
  limitExceeded: 3,
  approvalBlocked: 4,
  aborted: 130,
} as const;

/** 进程级 `stdout` 运行时守卫句柄；保证仅协议 NDJSON 写入器可写 stdout，其余输出一律转 stderr。 */
export interface StdoutRuntimeGuard {
  /** 严格按单行合法 JSON + LF (`\n`) 写入协议流。 */
  writeJsonLine(payload: Record<string, unknown>): void;
  /** 恢复进程原有的 `process.stdout.write` 与 `console.*`。 */
  uninstall(): void;
}

const MAX_TOOL_SUMMARY_CHARS = 512;
const SECRET_PATTERNS = [
  /(sk-[A-Za-z0-9_-]{12,})/g,
  /(ghp_[A-Za-z0-9]{16,})/g,
  /(github_pat_[A-Za-z0-9_]{16,})/g,
  /(Bearer\s+[A-Za-z0-9._-]{12,})/gi,
];

/** 对无头流中暴露的工具摘要/错误做基础脱敏与长度截断，防止凭据或巨量输出撑爆下游管道。 */
export function sanitizeHeadlessSummary(raw: string): string {
  let clean = raw;
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  if (clean.length > MAX_TOOL_SUMMARY_CHARS) {
    return `${clean.slice(0, MAX_TOOL_SUMMARY_CHARS)}…[truncated]`;
  }
  return clean;
}

/**
 * 安装进程级 `stdout` 运行时守卫。
 *
 * 设计取舍：
 * - 在 `stream-json` / `json` 模式解析出参数后的最早期调用，捕获原始 `process.stdout.write` 独占；
 * - 进程内其余 `console.log/info/warn/debug` 与直接 `process.stdout.write` 调用全部重定向至 `stderr`，
 *   从根源杜绝全 CLI 启动日志、依赖警告或异常提示污染 NDJSON。
 */
export function installStdoutRuntimeGuard(): StdoutRuntimeGuard {
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStdoutWrite = process.stdout.write;
  const origConsoleLog = console.log;
  const origConsoleInfo = console.info;
  const origConsoleWarn = console.warn;
  const origConsoleDebug = console.debug;
  let active = true;

  const writeToStderr: typeof process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    if (typeof encodingOrCb === 'function') {
      return process.stderr.write(chunk, encodingOrCb);
    }
    return process.stderr.write(chunk, encodingOrCb, cb);
  }) as typeof process.stdout.write;

  process.stdout.write = writeToStderr;
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  console.warn = (...args: unknown[]) => console.error(...args);
  console.debug = (...args: unknown[]) => console.error(...args);

  return {
    writeJsonLine(payload: Record<string, unknown>): void {
      const line = JSON.stringify(payload);
      if (line.includes('\n') || line.includes('\r')) {
        throw new Error('NDJSON line invariant violated: embedded newline detected');
      }
      rawStdoutWrite(`${line}\n`);
    },
    uninstall(): void {
      if (!active) return;
      active = false;
      process.stdout.write = origStdoutWrite;
      console.log = origConsoleLog;
      console.info = origConsoleInfo;
      console.warn = origConsoleWarn;
      console.debug = origConsoleDebug;
    },
  };
}

/** 解析并校验无头 CLI 选项；参数非法时抛出明确错误供调用方以退出码 2 退出。 */
export function parseHeadlessCliOptions(raw: {
  outputFormat?: string;
  includeThinking?: boolean;
  maxTurns?: string;
  maxBudgetUsd?: string;
  dontAsk?: boolean;
  onApprovalBlocked?: string;
}): {
  readonly outputFormat: CliOutputFormat;
  readonly includeThinking: boolean;
  readonly maxTurns?: number;
  readonly maxBudgetUsd?: number;
  readonly dontAsk: boolean;
  readonly onApprovalBlocked: ApprovalBlockedPolicy;
} {
  const fmt = raw.outputFormat ?? 'text';
  if (fmt !== 'text' && fmt !== 'json' && fmt !== 'stream-json') {
    throw new Error(`Invalid --output-format: ${fmt} (expected text|json|stream-json)`);
  }
  const onBlocked = raw.onApprovalBlocked ?? 'abort';
  if (onBlocked !== 'abort' && onBlocked !== 'continue') {
    throw new Error(`Invalid --on-approval-blocked: ${onBlocked} (expected abort|continue)`);
  }
  let maxTurns: number | undefined;
  if (raw.maxTurns !== undefined) {
    const parsed = Number(raw.maxTurns);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid --max-turns: ${raw.maxTurns} (expected positive integer)`);
    }
    maxTurns = parsed;
  }
  let maxBudgetUsd: number | undefined;
  if (raw.maxBudgetUsd !== undefined) {
    const parsed = Number(raw.maxBudgetUsd);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Invalid --max-budget-usd: ${raw.maxBudgetUsd} (expected positive number)`);
    }
    maxBudgetUsd = parsed;
  }
  const nonInteractiveDefault = !process.stdin.isTTY && fmt !== 'text';
  return {
    outputFormat: fmt,
    includeThinking: Boolean(raw.includeThinking),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    dontAsk: Boolean(raw.dontAsk || nonInteractiveDefault),
    onApprovalBlocked: onBlocked,
  };
}

/** 从 minimist 参数对象一步解析无头选项并在结构化输出模式下提前安装 stdout 守卫。 */
export function initHeadlessFromArgs(args: Record<string, unknown>): {
  readonly options: ReturnType<typeof parseHeadlessCliOptions>;
  readonly stdoutGuard?: StdoutRuntimeGuard;
} {
  const options = parseHeadlessCliOptions({
    outputFormat: typeof args['output-format'] === 'string' ? args['output-format'] : undefined,
    includeThinking: Boolean(args['include-thinking']),
    maxTurns: args['max-turns'] !== undefined ? String(args['max-turns']) : undefined,
    maxBudgetUsd: args['max-budget-usd'] !== undefined ? String(args['max-budget-usd']) : undefined,
    dontAsk: Boolean(args['dont-ask']),
    onApprovalBlocked:
      typeof args['on-approval-blocked'] === 'string' ? args['on-approval-blocked'] : undefined,
  });
  const stdoutGuard = options.outputFormat !== 'text' ? installStdoutRuntimeGuard() : undefined;
  return { options, stdoutGuard };
}

/**
 * 校验 `--max-budget-usd` 的 Fail-closed 前置条件：
 * 模型缺少有效定价或计费币种非 USD 时拒绝执行（退出码 2），绝不静默跳过预算熔断。
 */
export function assertBudgetPricingReady(
  pricing:
    | {
        readonly currency?: string;
        readonly inputPerMillion?: number;
        readonly outputPerMillion?: number;
      }
    | undefined,
  maxBudgetUsd: number | undefined,
): void {
  if (maxBudgetUsd === undefined) return;
  const currency = pricing?.currency ?? 'USD';
  const hasRates =
    typeof pricing?.inputPerMillion === 'number' &&
    Number.isFinite(pricing.inputPerMillion) &&
    typeof pricing?.outputPerMillion === 'number' &&
    Number.isFinite(pricing.outputPerMillion);
  if (!hasRates || currency.toUpperCase() !== 'USD') {
    throw new Error(
      `--max-budget-usd requires a USD-priced model; current pricing is ${hasRates ? currency : 'missing'}`,
    );
  }
}

/** 结构化无头渲染器：支持 `stream-json`（逐事件 NDJSON）与 `json`（终态单行 JSON）。 */
export class StreamJsonRenderer {
  private readonly textChunks: string[] = [];
  private readonly startedAt = Date.now();
  private usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  private estimatedCostUsd = 0;

  constructor(
    private readonly options: {
      readonly format: 'stream-json' | 'json';
      readonly guard: StdoutRuntimeGuard;
      readonly includeThinking?: boolean;
      readonly budgetUsd?: number;
      readonly inputPerMillion?: number;
      readonly outputPerMillion?: number;
    },
  ) {}

  /** 发送会话初始化信封（仅 `stream-json` 输出）。 */
  emitInit(meta: {
    sessionId: string;
    model: string;
    mode: string;
    sandbox: string;
  }): void {
    if (this.options.format !== 'stream-json') return;
    this.options.guard.writeJsonLine({
      type: 'init',
      schemaVersion: 1,
      ...meta,
    });
  }

  /** 发送权限被非交互策略拦截事件（仅 `stream-json` 输出）。 */
  emitApprovalBlocked(
    callId: string,
    tool: string,
    reason = 'PERMISSION_DENIED_NON_INTERACTIVE',
  ): void {
    if (this.options.format !== 'stream-json') return;
    this.options.guard.writeJsonLine({
      type: 'approval_blocked',
      callId,
      tool,
      reason,
    });
  }

  /** 消费一条 `SessionEvent` 并更新累计用量/估算费用。 */
  render(event: SessionEvent): void {
    if (event.type === 'text_delta') {
      this.textChunks.push(event.text);
      if (this.options.format === 'stream-json') {
        this.options.guard.writeJsonLine({
          type: 'delta',
          channel: 'text',
          content: event.text,
        });
      }
      return;
    }
    if (event.type === 'thinking_delta') {
      if (this.options.format === 'stream-json' && this.options.includeThinking) {
        this.options.guard.writeJsonLine({
          type: 'delta',
          channel: 'thinking',
          content: event.thinking,
        });
      }
      return;
    }
    if (event.type === 'tool_start') {
      if (this.options.format === 'stream-json') {
        this.options.guard.writeJsonLine({
          type: 'tool_call',
          callId: event.id,
          name: event.name,
          displayName: event.name,
          summary: sanitizeHeadlessSummary(JSON.stringify(event.input ?? {})),
        });
      }
      return;
    }
    if (event.type === 'tool_finish') {
      if (this.options.format === 'stream-json') {
        let sandboxDenied = false;
        try {
          const parsed = JSON.parse(event.result) as { sandboxDenied?: boolean };
          sandboxDenied = Boolean(parsed?.sandboxDenied);
        } catch {
          /* 非 JSON 结果保持 false */
        }
        this.options.guard.writeJsonLine({
          type: 'tool_result',
          callId: event.id,
          ok: !event.isError,
          durationMs: event.durationMs ?? 0,
          sandboxDenied,
          ...(event.isError ? { summary: sanitizeHeadlessSummary(event.result) } : {}),
        });
      }
      return;
    }
    if (event.type === 'turn_finish' && event.usage) {
      const u = event.usage;
      const promptTokens = u.promptTokens ?? 0;
      const completionTokens = u.completionTokens ?? 0;
      this.usage.inputTokens += promptTokens;
      this.usage.outputTokens += completionTokens;
      this.usage.totalTokens += u.totalTokens ?? promptTokens + completionTokens;
      if (
        typeof this.options.inputPerMillion === 'number' &&
        typeof this.options.outputPerMillion === 'number'
      ) {
        this.estimatedCostUsd +=
          (promptTokens * this.options.inputPerMillion) / 1_000_000 +
          (completionTokens * this.options.outputPerMillion) / 1_000_000;
      }
    }
  }

  /** 当前累计估算费用是否已达到或超过预算熔断阈值。 */
  isBudgetExceeded(): boolean {
    return this.options.budgetUsd !== undefined && this.estimatedCostUsd >= this.options.budgetUsd;
  }

  /** 输出终态 `result` 事件（`stream-json` 与 `json` 模式均输出）。 */
  emitResult(outcome: HeadlessOutcome, exitCode: number): void {
    this.options.guard.writeJsonLine({
      type: 'result',
      schemaVersion: 1,
      outcome,
      exitCode,
      usage: this.usage,
      costUsd: Number(this.estimatedCostUsd.toFixed(6)),
      ...(this.options.budgetUsd !== undefined ? { budgetUsd: this.options.budgetUsd } : {}),
      durationMs: Date.now() - this.startedAt,
      ...(this.options.format === 'json' ? { text: this.textChunks.join('') } : {}),
    });
  }
}
