import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  type NativeBashGroup,
  nativeBashGroupStopped,
  terminateNativeBashGroup,
  terminateProcessTree,
  utf8Prefix,
} from '../../capabilities/shell/process-tree.js';
import { KapibalaError } from '../../errors/index.js';
import type { EventLogger } from '../../extensibility/logging/index.js';

/** 合法不透明后台进程句柄格式（`proc_<8位小写十六进制>`）；绝不接受或暴露裸 OS PID。 */
export const BACKGROUND_PROCESS_HANDLE_PATTERN = /^proc_[0-9a-f]{8}$/;

/** 单会话允许同时处于 `running` 状态的后台子进程硬上限（019 §7.2）。 */
export const MAX_CONCURRENT_BACKGROUND_PROCESSES = 4;

/** 单个后台进程输出日志的磁盘封顶字节数（16 MiB），超出后停写并追加截断标记以防打满磁盘。 */
export const BACKGROUND_PROCESS_LOG_LIMIT_BYTES = 16 * 1024 * 1024;

/** 默认单次 `process_output` 读取尾部字节上限（64 KiB）。 */
const DEFAULT_READ_MAX_BYTES = 64 * 1024;

/** 默认单次 `process_output` 尾部行数。 */
const DEFAULT_TAIL_LINES = 200;

/** `process_output` 允许请求的最大尾部行数上限。 */
const MAX_TAIL_LINES = 2_000;

/** 常见凭据片段脱敏模式，防止后台进程 stdout/stderr 将令牌原文回灌给模型。 */
const SECRET_OUTPUT_PATTERN =
  /(\bBearer\s+)[^\s"'`]+|(\b(?:sk|rk|pk|xox[baprs])-)[A-Za-z0-9_-]{5,}|(\bgh[pousr]_)[A-Za-z0-9]{16,}|(\bgithub_pat_)[A-Za-z0-9_]{16,}|\bAKIA[0-9A-Z]{16}\b|((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)["']?\s*[:=]\s*["']?)[^\s"'`,;]+/gi;

/** 后台受管子进程生命周期状态。 */
export type BackgroundProcessStatus = 'running' | 'exited' | 'killed';

/**
 * 会话内受管后台子进程的只读句柄快照；
 * 仅暴露不透明 `handleId` 与运行事实，不暴露内部 `ChildProcess` 引用或原始 OS PID。
 */
export interface BackgroundProcessHandle {
  readonly handleId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: BackgroundProcessStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly logPath: string;
  readonly logTruncated?: boolean;
}

/** `process_output` 返回的结构化状态与受控尾部输出快照。 */
export interface BackgroundProcessOutput {
  readonly handleId: string;
  readonly status: BackgroundProcessStatus;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly output: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly logPath: string;
}

/** `ChildProcessRegistry.spawn` 入参；由已通过安全/权限审批的调用方传入清洗后环境与参数。 */
export interface SpawnBackgroundProcessOptions {
  readonly command: string;
  readonly cwd: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly nativeGroup?: NativeBashGroup;
  /** 可选覆盖本次进程日志目录；缺省使用登记表构造时配置的 `logDir`。 */
  readonly logDir?: string;
}

/** `ChildProcessRegistry` 构造配置。 */
export interface ChildProcessRegistryOptions {
  /** 日志目录解析函数或固定路径；缺省退回受管工具结果临时目录。 */
  readonly logDir?: string | (() => string | undefined);
  /** 单会话并发运行上限；缺省 `MAX_CONCURRENT_BACKGROUND_PROCESSES`（4）。 */
  readonly maxConcurrent?: number;
  /** 单日志文件封顶字节数；缺省 `BACKGROUND_PROCESS_LOG_LIMIT_BYTES`（16 MiB）。 */
  readonly logLimitBytes?: number;
  /** 可选结构化运行日志入口；在 `'core.process'` 域记录 spawn / exit / kill。 */
  readonly eventLogger?: EventLogger;
  /** 关联的会话 ID，供 `'core.process'` 日志归因。 */
  readonly sessionId?: string;
  /** 可选受管日志文件创建钩子；供会话层登记工具结果元数据而不耦合存储实现。 */
  readonly onLogFileCreated?: (directory: string, filePath: string, descriptor: number) => void;
}

interface ManagedProcessEntry {
  handle: BackgroundProcessHandle;
  readonly child: ChildProcess;
  readonly nativeGroup?: NativeBashGroup;
  readonly closePromise: Promise<void>;
  readonly exitListeners: Set<(handle: BackgroundProcessHandle) => void>;
  finalize: (exitCode: number | null, signal: NodeJS.Signals | null) => void;
  descriptor?: number;
  writtenBytes: number;
  totalBytes: number;
  logTruncated: boolean;
  killRequested: boolean;
  /** 整棵进程树（含脱离直接子进程存活的后代进程组）是否已确认清空。 */
  treeReaped: boolean;
}

/** 校验字符串是否为合法的不透明后台进程句柄（`proc_<8hex>`），显式拒绝裸数字 PID。 */
export function isValidBackgroundProcessHandleId(value: string): boolean {
  return BACKGROUND_PROCESS_HANDLE_PATTERN.test(value);
}

/** 对后台进程日志尾部输出执行轻量密钥脱敏，不泄露 Bearer / sk- / ghp_ / github_pat_ / AKIA / token= 等凭据字面量。 */
function redactProcessOutput(text: string): string {
  return text.replace(SECRET_OUTPUT_PATTERN, (_match, p1, p2, p3, p4, p5) => {
    const prefix = p1 ?? p2 ?? p3 ?? p4 ?? p5 ?? '';
    return `${prefix}[REDACTED]`;
  });
}

/**
 * 会话级后台子进程登记表（019 §7.2）。
 *
 * 约束与安全边界：
 * 1. 每条后台进程绑定唯一不透明句柄 `proc_<8hex>`，禁止任何跨会话查询或裸 PID 访问；
 * 2. 单会话同时处于 `running` 态的进程硬上限为 `4` 个，超限时抛 `PROCESS_LIMIT_EXCEEDED` 引导用户先检查或终止已有句柄；
 * 3. `stdout` + `stderr` 经 UTF-8 流式解码追加至专属 `.log` 文件，写满 `16 MiB` 自动截断停写；
 * 4. `onExit` 严格事件驱动零轮询，若目标已退出立即异步派发回调；
 * 5. `destroyAll()` 随 `AgentSession.destroy()` 自动终止全部存活进程树，防止孤儿进程泄漏。
 */
export class ChildProcessRegistry {
  private readonly entries = new Map<string, ManagedProcessEntry>();
  private readonly resolveLogDir: () => string;
  private readonly maxConcurrent: number;
  private readonly logLimitBytes: number;
  private readonly eventLogger?: EventLogger;
  private readonly sessionId: string;
  private readonly onLogFileCreated?: (
    directory: string,
    filePath: string,
    descriptor: number,
  ) => void;

  constructor(options: ChildProcessRegistryOptions = {}) {
    this.resolveLogDir = () => {
      const configured = typeof options.logDir === 'function' ? options.logDir() : options.logDir;
      return configured ?? path.join(os.tmpdir(), 'kapibala-tool-results');
    };
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_CONCURRENT_BACKGROUND_PROCESSES);
    this.logLimitBytes = Math.max(64, options.logLimitBytes ?? BACKGROUND_PROCESS_LOG_LIMIT_BYTES);
    this.eventLogger = options.eventLogger;
    this.sessionId = options.sessionId ?? 'session';
    this.onLogFileCreated = options.onLogFileCreated;
  }

  /**
   * 启动并登记一条受管后台子进程，立即返回 `status: 'running'` 的不透明句柄快照。
   * 达到并发上限或日志落盘失败时立即拒绝且不残留孤儿进程。
   */
  spawn(options: SpawnBackgroundProcessOptions): BackgroundProcessHandle {
    const runningCount = [...this.entries.values()].filter(
      (entry) => entry.handle.status === 'running',
    ).length;
    if (runningCount >= this.maxConcurrent) {
      throw new KapibalaError(
        `Background process concurrency limit reached (${this.maxConcurrent})`,
        {
          code: 'PROCESS_LIMIT_EXCEEDED',
          retryPolicy: 'after_user_action',
          safeMessage: `当前会话最多同时运行 ${this.maxConcurrent} 个后台进程；请先使用 process_output 或 process_kill 检查并终止已有句柄。`,
        },
      );
    }

    let handleId = `proc_${randomBytes(4).toString('hex')}`;
    while (this.entries.has(handleId)) {
      handleId = `proc_${randomBytes(4).toString('hex')}`;
    }

    const logDirectory = options.logDir ?? this.resolveLogDir();
    fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
    const logPath = path.join(logDirectory, `${handleId}.log`);
    const descriptor = fs.openSync(logPath, 'wx', 0o600);
    this.onLogFileCreated?.(logDirectory, logPath, descriptor);

    let child: ChildProcess;
    try {
      child = spawn(options.executable, [...options.args], {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      try {
        fs.closeSync(descriptor);
      } catch {
        /* ignore */
      }
      throw error;
    }

    const startedAt = Date.now();
    const initialHandle: BackgroundProcessHandle = {
      handleId,
      command: options.command,
      cwd: options.cwd,
      status: 'running',
      startedAt,
      logPath,
      logTruncated: false,
    };

    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });

    const entry: ManagedProcessEntry = {
      handle: initialHandle,
      child,
      nativeGroup: options.nativeGroup,
      closePromise,
      exitListeners: new Set(),
      finalize: () => {},
      descriptor,
      writtenBytes: 0,
      totalBytes: 0,
      logTruncated: false,
      killRequested: false,
      treeReaped: false,
    };
    this.entries.set(handleId, entry);

    const appendBytes = (chunk: Buffer): void => {
      entry.totalBytes += chunk.length;
      if (entry.descriptor === undefined || entry.logTruncated) return;
      const remaining = this.logLimitBytes - entry.writtenBytes;
      if (remaining <= 0) {
        this.markTruncated(entry);
        return;
      }
      const writable = utf8Prefix(chunk, remaining);
      try {
        if (writable.length > 0) {
          fs.writeSync(entry.descriptor, writable);
          entry.writtenBytes += writable.length;
        }
        if (writable.length < chunk.length) {
          this.markTruncated(entry);
        }
      } catch {
        this.closeDescriptor(entry);
      }
    };

    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder('utf8');
      stream?.on('data', (chunk: Buffer) => {
        let text = decoder.write(chunk);
        if (stream === child.stderr && options.nativeGroup) {
          text = options.nativeGroup.accept(text);
        }
        if (text) appendBytes(Buffer.from(text, 'utf8'));
      });
      stream?.once('end', () => {
        const text = decoder.end();
        if (text) appendBytes(Buffer.from(text, 'utf8'));
      });
    }

    let settled = false;
    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      this.closeDescriptor(entry);
      // 直接子进程退出时同步探测其 POSIX 进程组是否已清空：
      // 若已返回 ESRCH，说明无存活后代，立即标记 treeReaped 避免后续 destroyAll 误伤被系统复用的 PID；
      // 若组内仍有后代存活，该 PGID 在后代退出前不会被复用，留待 kill / destroyAll 统一回收。
      if (!entry.treeReaped) {
        if (process.platform === 'win32') {
          if (!entry.nativeGroup?.pid || nativeBashGroupStopped(entry.nativeGroup)) {
            entry.treeReaped = true;
          }
        } else if (entry.child.pid) {
          try {
            process.kill(-entry.child.pid, 0);
          } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
              entry.treeReaped = true;
            }
          }
        } else {
          entry.treeReaped = true;
        }
      }
      const nextStatus: BackgroundProcessStatus = entry.killRequested ? 'killed' : 'exited';
      entry.handle = {
        ...entry.handle,
        status: nextStatus,
        endedAt: Date.now(),
        exitCode,
        signal: signal ?? null,
        logTruncated: entry.logTruncated,
      };
      resolveClose();
      this.logProcess('info', 'process.background_exited', {
        handleId,
        status: nextStatus,
        exitCode,
        signal: signal ?? null,
        byteLength: entry.totalBytes,
      });
      const snapshot = { ...entry.handle };
      for (const listener of [...entry.exitListeners]) {
        entry.exitListeners.delete(listener);
        try {
          listener(snapshot);
        } catch {
          /* 单个监听者异常不阻断其他退订者或日志收尾 */
        }
      }
    };

    entry.finalize = finalize;
    child.once('close', (code, signal) => finalize(code, signal));
    child.once('error', () => finalize(null, null));

    this.logProcess('info', 'process.background_spawned', {
      handleId,
      status: 'running',
    });

    return { ...entry.handle };
  }

  /** 按句柄查询单个后台进程的只读快照；不存在时返回 `undefined`。 */
  get(handleId: string): BackgroundProcessHandle | undefined {
    const entry = this.entries.get(handleId);
    return entry ? { ...entry.handle } : undefined;
  }

  /** 列出当前会话已登记的全部后台进程快照（含运行中与已结束）。 */
  list(): BackgroundProcessHandle[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.handle }));
  }

  /**
   * 事件驱动订阅指定句柄的退出事件（零轮询）。
   * 若目标句柄在订阅时已退出，将通过微任务立即触发一次回调；返回退订函数。
   */
  onExit(handleId: string, listener: (handle: BackgroundProcessHandle) => void): () => void {
    const entry = this.requireEntry(handleId);
    if (entry.handle.status !== 'running') {
      const snapshot = { ...entry.handle };
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) listener(snapshot);
      });
      return () => {
        cancelled = true;
      };
    }
    entry.exitListeners.add(listener);
    return () => {
      entry.exitListeners.delete(listener);
    };
  }

  /**
   * 只读拉取指定句柄的当前状态与受控尾部输出（默认最近 200 行且不超过 64 KiB，自动脱敏常见令牌）。
   */
  readOutput(
    handleId: string,
    options?: {
      readonly tailLines?: number;
      readonly maxBytes?: number;
    },
  ): BackgroundProcessOutput {
    const entry = this.requireEntry(handleId);
    const maxBytes = Math.max(
      256,
      Math.min(options?.maxBytes ?? DEFAULT_READ_MAX_BYTES, 256 * 1024),
    );
    const tailLines = Math.max(
      1,
      Math.min(
        Number.isInteger(options?.tailLines)
          ? (options?.tailLines ?? DEFAULT_TAIL_LINES)
          : DEFAULT_TAIL_LINES,
        MAX_TAIL_LINES,
      ),
    );

    let rawText = '';
    let readTruncated = entry.logTruncated;
    if (fs.existsSync(entry.handle.logPath)) {
      const stat = fs.statSync(entry.handle.logPath);
      const readLen = Math.min(stat.size, maxBytes);
      if (readLen > 0) {
        const buffer = Buffer.alloc(readLen);
        const fd = fs.openSync(entry.handle.logPath, 'r');
        try {
          fs.readSync(fd, buffer, 0, readLen, stat.size - readLen);
        } finally {
          fs.closeSync(fd);
        }
        // 若从文件中间截断读取，跳过开头可能残缺的 UTF-8 续字节。
        let startOffset = 0;
        if (stat.size > readLen) {
          readTruncated = true;
          while (startOffset < buffer.length && (buffer[startOffset]! & 0xc0) === 0x80) {
            startOffset++;
          }
        }
        rawText = buffer.subarray(startOffset).toString('utf8');
      }
    }

    const lines = rawText.split(/\r?\n/);
    if (lines.length > tailLines) {
      readTruncated = true;
    }
    const sliced = lines.slice(-tailLines).join('\n');
    return {
      handleId: entry.handle.handleId,
      status: entry.handle.status,
      ...(entry.handle.exitCode !== undefined ? { exitCode: entry.handle.exitCode } : {}),
      ...(entry.handle.signal !== undefined ? { signal: entry.handle.signal } : {}),
      output: redactProcessOutput(sliced),
      truncated: readTruncated,
      totalBytes: entry.totalBytes,
      logPath: entry.handle.logPath,
    };
  }

  /**
   * 终止本会话拥有的指定后台进程树（复用 `terminateProcessTree`），等待其退出并落日志。
   * 已结束的句柄幂等返回其当前快照，不抛异常。
   */
  async kill(handleId: string): Promise<BackgroundProcessHandle> {
    const entry = this.requireEntry(handleId);
    if (entry.handle.status !== 'running') {
      // 直接子进程已退出但进程组内可能仍有存活后代时，继续回收整棵进程树，避免泄漏孤儿进程。
      // Windows 下禁止对已退出的主进程 PID 再次调用 taskkill（防止误杀操作系统复用的无关 PID），仅回收仍存活的 MSYS 进程组。
      if (!entry.treeReaped) {
        const stopped =
          process.platform === 'win32'
            ? entry.nativeGroup
              ? await terminateNativeBashGroup(entry.nativeGroup)
              : true
            : await terminateProcessTree(entry.child, entry.closePromise, entry.nativeGroup);
        if (stopped) entry.treeReaped = true;
      }
      return { ...entry.handle };
    }
    entry.killRequested = true;
    const stopped = await terminateProcessTree(entry.child, entry.closePromise, entry.nativeGroup);
    if (stopped) entry.treeReaped = true;
    if (entry.handle.status === 'running') {
      // 极端平台竞态下 close 尚未触发：复用 settled 守卫收敛状态并通知全部 exitListeners，避免上层永久挂起。
      entry.finalize(null, null);
    }
    this.logProcess('info', 'process.background_killed', {
      handleId,
      status: entry.handle.status,
      exitCode: entry.handle.exitCode ?? null,
      signal: entry.handle.signal ?? null,
    });
    return { ...entry.handle };
  }

  /** 清理本会话全部存活后台进程树（含直接子进程已退出但后代仍存活的进程组）并关闭未释放的文件描述符；由 `AgentSession.destroy()` 调用。 */
  async destroyAll(): Promise<void> {
    const activeIds = [...this.entries.values()]
      .filter((entry) => entry.handle.status === 'running' || !entry.treeReaped)
      .map((entry) => entry.handle.handleId);
    await Promise.allSettled(activeIds.map((id) => this.kill(id)));
    for (const entry of this.entries.values()) {
      this.closeDescriptor(entry);
      entry.exitListeners.clear();
    }
  }

  private requireEntry(handleId: string): ManagedProcessEntry {
    if (!isValidBackgroundProcessHandleId(handleId)) {
      throw new KapibalaError(`Invalid background process handle: ${handleId}`, {
        code: 'INVALID_PROCESS_HANDLE',
        retryPolicy: 'never',
        safeMessage: '进程句柄格式无效：只接受本会话生成的 proc_<8hex> 句柄，拒绝裸数字 PID。',
      });
    }
    const entry = this.entries.get(handleId);
    if (!entry) {
      throw new KapibalaError(`Background process handle not found: ${handleId}`, {
        code: 'PROCESS_NOT_FOUND',
        retryPolicy: 'never',
        safeMessage: `当前会话未找到后台进程句柄 ${handleId}。`,
      });
    }
    return entry;
  }

  private markTruncated(entry: ManagedProcessEntry): void {
    if (entry.logTruncated) return;
    entry.logTruncated = true;
    entry.handle = { ...entry.handle, logTruncated: true };
    if (entry.descriptor !== undefined) {
      try {
        fs.writeSync(
          entry.descriptor,
          '\n[output truncated: background process log reached size limit]\n',
        );
      } catch {
        /* ignore */
      }
      this.closeDescriptor(entry);
    }
  }

  private closeDescriptor(entry: ManagedProcessEntry): void {
    if (entry.descriptor === undefined) return;
    try {
      fs.closeSync(entry.descriptor);
    } catch {
      /* ignore */
    }
    entry.descriptor = undefined;
  }

  private logProcess(
    level: 'info' | 'warn' | 'error',
    event: string,
    fields: Record<string, unknown>,
  ): void {
    if (!this.eventLogger) return;
    void this.eventLogger
      .record({
        level,
        domain: 'core.process',
        event,
        sessionId: this.sessionId,
        fields,
      })
      .catch(() => {});
  }
}
