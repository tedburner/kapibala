import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  type AgentSession,
  type EventLogger,
  type HookConfigEvent,
  type ShellEnvironment,
  buildShellInterpreterArgs,
  clampHookAdditionalContext,
  createNativeBashGroup,
  detectShell,
  limitedShellEnvironment,
  terminateProcessTree,
} from '@kiturone/kapibala';
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  type HooksConfigService,
  MAX_HOOK_TIMEOUT_MS,
  type ResolvedHookEntry,
} from './config.js';

const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const SENSITIVE_KEY_PATTERN =
  /(?:apikey|authorization|cookie|password|secret|credential|token|auth|key)$/i;

/** 经 `stdin` 单帧 JSON 传给声明式钩子子进程的结构化载荷（严格剥离敏感凭据字段）。 */
export interface HookStdinPayload {
  readonly event: HookConfigEvent;
  readonly sessionId: string;
  readonly projectRoot: string;
  readonly executionRoot: string;
  readonly toolName?: string;
  readonly inputSummary?: Record<string, unknown>;
  readonly filePaths?: readonly string[];
  readonly prompt?: string;
  readonly isError?: boolean;
  readonly continuationCount?: number;
}

/** 钩子命令单次执行结果；退出码 `0` 放行、`2` 硬阻断、其余非零与超时均非阻塞降级。 */
export type HookExecutionResult =
  | { readonly outcome: 'allow'; readonly additionalContext?: string }
  | { readonly outcome: 'block'; readonly reason: string }
  | { readonly outcome: 'error'; readonly exitCode?: number | null; readonly timedOut?: boolean };

/** 挂接声明式钩子到 `AgentSession` 的运行上下文。 */
export interface AttachHooksOptions {
  readonly projectRoot: string;
  readonly executionRoot: string;
  readonly shellPreference?: string;
  readonly detect?: typeof detectShell;
  readonly eventLogger?: EventLogger;
  readonly onDiagnostic?: (message: string) => void;
}

/**
 * 判断工具名是否命中钩子 `matcher`（支持正则或 `a|b` 模式；缺省或 `*` 匹配全部工具）。
 * 无效正则退化为 `|` 精确切分匹配，绝不抛错中断工具链。
 */
export function matchesHookTool(matcher: string | undefined, toolName: string): boolean {
  const trimmed = matcher?.trim();
  if (!trimmed || trimmed === '*') return true;
  try {
    return new RegExp(`^(?:${trimmed})$`).test(toolName);
  } catch {
    return trimmed
      .split('|')
      .map((part) => part.trim())
      .filter(Boolean)
      .includes(toolName);
  }
}

/** 脱敏工具入参摘要并提取涉及的工作区相对路径列表，防止 API Key 等敏感字段经 `stdin` 外泄。 */
function summarizeToolInput(input: Record<string, unknown>): {
  inputSummary: Record<string, unknown>;
  filePaths: string[];
} {
  const summary: Record<string, unknown> = {};
  const paths: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(key.replace(/[^a-z0-9]/gi, ''))) {
      summary[key] = '[REDACTED]';
      continue;
    }
    if (typeof value === 'string') {
      summary[key] = value.length > 256 ? `${value.slice(0, 256)}…` : value;
      if ((key === 'path' || key === 'filePath' || key === 'cwd') && value.trim()) {
        paths.push(value.trim());
      } else if (key === 'patch' && value.includes('*** ')) {
        for (const line of value.split(/\r?\n/)) {
          const m = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/.exec(
            line.trim(),
          );
          if (m?.[1]?.trim()) {
            paths.push(m[1].trim());
          }
        }
      }
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      summary[key] = value;
    } else if (Array.isArray(value)) {
      summary[key] = `[array(${value.length})]`;
    } else if (typeof value === 'object') {
      summary[key] = '[object]';
    }
  }
  return { inputSummary: summary, filePaths: paths };
}

/** 从退出码 0 的 `stdout` 解析可选 JSON `{ additionalContext: string }`，超限时按 UTF-8 边界裁剪至 8 KiB。 */
function parseAdditionalContext(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed || !trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { additionalContext?: unknown };
    if (typeof parsed.additionalContext === 'string' && parsed.additionalContext.trim()) {
      return clampHookAdditionalContext(parsed.additionalContext.trim());
    }
  } catch {
    /* 非 JSON 普通 stdout 忽略即可，不作为错误。 */
  }
  return undefined;
}

/**
 * 执行单条声明式生命周期钩子命令：
 * - 以清洗后最小白名单环境启动（剥离 `NODE_OPTIONS` / `ELECTRON_RUN_AS_NODE` / 宿主密钥），注入 `KPBL_*` 上下文变量；
 * - 经 `stdin` 发送单帧 JSON 载荷并立即关闭输入流；
 * - 超时（默认 10s，硬上限 60s）强杀整棵进程树并记 `warn` 警告，不中断主任务；
 * - 退出码 `2` 强制写入 `host.hook` 审计日志并返回 `{ outcome: 'block', reason }`。
 */
export async function executeHookCommand(
  hook: ResolvedHookEntry,
  payload: HookStdinPayload,
  options: {
    readonly shell: ShellEnvironment;
    readonly signal?: AbortSignal;
    readonly eventLogger?: EventLogger;
    readonly onDiagnostic?: (message: string) => void;
  },
): Promise<HookExecutionResult> {
  const startedAt = Date.now();
  if (options.signal?.aborted) {
    return { outcome: 'error', exitCode: null };
  }
  const timeoutMs = Math.min(
    MAX_HOOK_TIMEOUT_MS,
    Math.max(100, hook.timeoutMs || DEFAULT_HOOK_TIMEOUT_MS),
  );
  const env: NodeJS.ProcessEnv = {
    ...limitedShellEnvironment(options.shell.kind),
    KPBL_PROJECT_ROOT: payload.projectRoot,
    KPBL_EXECUTION_ROOT: payload.executionRoot,
    KPBL_SESSION_ID: payload.sessionId,
    KPBL_HOOK_EVENT: payload.event,
  };

  const nativeGroup = createNativeBashGroup(options.shell);
  // 两代 PowerShell 的 -Command 都会把原生命令的非零退出码折叠为 1，须显式保留 2 的阻断语义。
  const wrappedCommand = nativeGroup
    ? `printf '${nativeGroup.token}:%s\\n' "$$" >&2\n${hook.command}`
    : options.shell.kind === 'powershell' || options.shell.kind === 'pwsh'
      ? `$global:LASTEXITCODE = 0\n${hook.command}\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 }`
      : hook.command;

  const child = spawn(
    options.shell.executable,
    buildShellInterpreterArgs(options.shell, wrappedCommand),
    {
      cwd: payload.executionRoot,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let stdoutText = '';
  let stderrText = '';
  const collectText = (current: string, addition: string): string => {
    if (Buffer.byteLength(current, 'utf8') >= MAX_HOOK_OUTPUT_BYTES) return current;
    return current + addition;
  };

  const stdoutDecoder = new StringDecoder('utf8');
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutText = collectText(stdoutText, stdoutDecoder.write(chunk));
  });
  child.stdout?.once('end', () => {
    stdoutText = collectText(stdoutText, stdoutDecoder.end());
  });

  const stderrDecoder = new StringDecoder('utf8');
  child.stderr?.on('data', (chunk: Buffer) => {
    let text = stderrDecoder.write(chunk);
    if (nativeGroup) text = nativeGroup.accept(text);
    if (text) stderrText = collectText(stderrText, text);
  });
  child.stderr?.once('end', () => {
    let text = stderrDecoder.end();
    if (nativeGroup) text = nativeGroup.accept(text);
    if (text) stderrText = collectText(stderrText, text);
  });

  const closePromise = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once('error', (err) => resolve({ code: null, error: err }));
    child.once('close', (code) => resolve({ code }));
  });

  // 写入单帧 JSON 后立即关闭 stdin，避免子进程阻塞等待 EOF。
  try {
    child.stdin?.on('error', () => {
      /* 忽略子进程提前退出产生的 EPIPE。 */
    });
    child.stdin?.end(`${JSON.stringify(payload)}\n`);
  } catch {
    /* ignore */
  }

  let timedOut = false;
  let aborted = false;
  let terminatePromise: Promise<void> | undefined;
  const startTerminate = (): Promise<void> => {
    if (!terminatePromise) {
      terminatePromise = terminateProcessTree(child, closePromise, nativeGroup).then(() => {});
    }
    return terminatePromise;
  };

  let resolveSignalTermination!: (value: { code: number | null; error?: Error }) => void;
  const terminatedOutcome = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    resolveSignalTermination = resolve;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    void startTerminate().finally(() => resolveSignalTermination({ code: null }));
  }, timeoutMs);
  timer.unref?.();

  const onAbort = () => {
    aborted = true;
    void startTerminate().finally(() => resolveSignalTermination({ code: null }));
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  const outcome = await Promise.race([closePromise, terminatedOutcome]);
  clearTimeout(timer);
  options.signal?.removeEventListener('abort', onAbort);
  if (terminatePromise) {
    await terminatePromise;
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  const baseFields = {
    hookEvent: hook.event,
    hookSource: hook.scope,
    durationMs,
  };

  if (timedOut) {
    await options.eventLogger
      ?.record({
        level: 'warn',
        domain: 'host.hook',
        event: 'hook.timeout',
        sessionId: payload.sessionId,
        fields: { ...baseFields, status: 'timeout' },
      })
      .catch(() => {});
    options.onDiagnostic?.(`钩子 ${hook.id} (${hook.event}) 执行超时（${timeoutMs}ms），已终止。`);
    return { outcome: 'error', timedOut: true };
  }

  if (aborted || outcome.error) {
    await options.eventLogger
      ?.record({
        level: 'warn',
        domain: 'host.hook',
        event: 'hook.failed',
        sessionId: payload.sessionId,
        fields: {
          ...baseFields,
          exitCode: outcome.code,
          status: aborted ? 'aborted' : 'spawn_error',
        },
      })
      .catch(() => {});
    return { outcome: 'error', exitCode: outcome.code };
  }

  if (outcome.code === 0) {
    await options.eventLogger
      ?.record({
        level: 'info',
        domain: 'host.hook',
        event: 'hook.executed',
        sessionId: payload.sessionId,
        fields: { ...baseFields, exitCode: 0, status: 'allowed' },
      })
      .catch(() => {});
    const additionalContext = parseAdditionalContext(stdoutText);
    return { outcome: 'allow', ...(additionalContext ? { additionalContext } : {}) };
  }

  if (outcome.code === 2) {
    const reason = stderrText.trim() || `Blocked by ${hook.event} hook (${hook.id})`;
    await options.eventLogger
      ?.recordAudit({
        level: 'warn',
        domain: 'host.hook',
        event: 'hook.blocked',
        sessionId: payload.sessionId,
        fields: { ...baseFields, exitCode: 2, decision: 'deny' },
      })
      .catch(() => {});
    return { outcome: 'block', reason };
  }

  await options.eventLogger
    ?.record({
      level: 'warn',
      domain: 'host.hook',
      event: 'hook.failed',
      sessionId: payload.sessionId,
      fields: { ...baseFields, exitCode: outcome.code, status: 'nonzero' },
    })
    .catch(() => {});
  options.onDiagnostic?.(
    `钩子 ${hook.id} (${hook.event}) 以退出码 ${String(outcome.code)} 退出，已非阻塞忽略。`,
  );
  return { outcome: 'error', exitCode: outcome.code };
}

/**
 * 将 `HooksConfigService` 挂接到 `AgentSession` 的四个确定性生命周期切点：
 * - `prompt:submit` ↔ `UserPromptSubmit`
 * - `tool:before` ↔ `PreToolUse`（只能收紧或阻断，绝不能绕过 Core 硬禁区或审批）
 * - `tool:after` ↔ `PostToolUse`
 * - `turn:stop` ↔ `Stop`（受 Core `MAX_STOP_HOOK_CONTINUATIONS = 3` 硬上限保护）
 */
export function attachHooksToSession(
  session: AgentSession,
  service: HooksConfigService,
  options: AttachHooksOptions,
): void {
  let cachedShell: ShellEnvironment | undefined;
  const resolveShell = (): ShellEnvironment | undefined => {
    if (cachedShell) return cachedShell;
    try {
      cachedShell = (options.detect ?? detectShell)({
        preference: options.shellPreference ?? 'auto',
        cwd: options.executionRoot,
      });
      return cachedShell;
    } catch {
      return undefined;
    }
  };

  session.hooks.on('prompt:submit', async (ctx, payload) => {
    const hooks = service.getEffectiveHooks('UserPromptSubmit');
    if (hooks.length === 0) return { action: 'continue' };
    const shell = resolveShell();
    if (!shell) return { action: 'continue' };

    const contexts: string[] = [];
    for (const hook of hooks) {
      const res = await executeHookCommand(
        hook,
        {
          event: 'UserPromptSubmit',
          sessionId: payload.sessionId,
          projectRoot: options.projectRoot,
          executionRoot: options.executionRoot,
          prompt: payload.prompt,
        },
        {
          shell,
          signal: ctx.signal,
          eventLogger: options.eventLogger,
          onDiagnostic: options.onDiagnostic,
        },
      );
      if (res.outcome === 'block') {
        return { action: 'block', reason: res.reason };
      }
      if (res.outcome === 'allow' && res.additionalContext) {
        contexts.push(res.additionalContext);
      }
    }
    return {
      action: 'continue',
      ...(contexts.length > 0
        ? { additionalContext: clampHookAdditionalContext(contexts.join('\n\n')) }
        : {}),
    };
  });

  session.hooks.on('tool:before', async (ctx, call) => {
    const hooks = service
      .getEffectiveHooks('PreToolUse')
      .filter((hook) => matchesHookTool(hook.matcher, call.name));
    if (hooks.length === 0) return { action: 'continue' };
    const shell = resolveShell();
    if (!shell) return { action: 'continue' };

    const { inputSummary, filePaths } = summarizeToolInput(call.input);
    for (const hook of hooks) {
      const res = await executeHookCommand(
        hook,
        {
          event: 'PreToolUse',
          sessionId: session.conversationId,
          projectRoot: options.projectRoot,
          executionRoot: options.executionRoot,
          toolName: call.name,
          inputSummary,
          filePaths,
        },
        {
          shell,
          signal: ctx.signal,
          eventLogger: options.eventLogger,
          onDiagnostic: options.onDiagnostic,
        },
      );
      if (res.outcome === 'block') {
        return { action: 'block', reason: res.reason };
      }
    }
    return { action: 'continue' };
  });

  session.hooks.on('tool:after', async (ctx, call, result) => {
    const hooks = service
      .getEffectiveHooks('PostToolUse')
      .filter((hook) => matchesHookTool(hook.matcher, call.name));
    if (hooks.length === 0) return;
    const shell = resolveShell();
    if (!shell) return;

    const { inputSummary, filePaths } = summarizeToolInput(call.input);
    const reasons: string[] = [];
    const contexts: string[] = [];
    for (const hook of hooks) {
      const res = await executeHookCommand(
        hook,
        {
          event: 'PostToolUse',
          sessionId: session.conversationId,
          projectRoot: options.projectRoot,
          executionRoot: options.executionRoot,
          toolName: call.name,
          inputSummary,
          filePaths,
          isError: result.isError,
        },
        {
          shell,
          signal: ctx.signal,
          eventLogger: options.eventLogger,
          onDiagnostic: options.onDiagnostic,
        },
      );
      if (res.outcome === 'block') {
        reasons.push(res.reason);
      } else if (res.outcome === 'allow' && res.additionalContext) {
        contexts.push(res.additionalContext);
      }
    }
    if (reasons.length === 0 && contexts.length === 0) return;
    return {
      ...(reasons.length > 0 ? { block: true, reason: reasons.join('\n') } : {}),
      ...(contexts.length > 0
        ? { additionalContext: clampHookAdditionalContext(contexts.join('\n\n')) }
        : {}),
    };
  });

  session.hooks.on('turn:stop', async (ctx, payload) => {
    const hooks = service.getEffectiveHooks('Stop');
    if (hooks.length === 0) return { action: 'continue' };
    const shell = resolveShell();
    if (!shell) return { action: 'continue' };

    for (const hook of hooks) {
      const res = await executeHookCommand(
        hook,
        {
          event: 'Stop',
          sessionId: session.conversationId,
          projectRoot: options.projectRoot,
          executionRoot: options.executionRoot,
          continuationCount: payload.continuationCount,
        },
        {
          shell,
          signal: ctx.signal,
          eventLogger: options.eventLogger,
          onDiagnostic: options.onDiagnostic,
        },
      );
      if (res.outcome === 'block') {
        return { action: 'block', reason: res.reason };
      }
    }
    return { action: 'continue' };
  });
}
