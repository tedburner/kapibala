import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ViewUsage } from '../../view-model/index.js';
import { redactCommonSecrets, sanitizeDisplayText } from '../redaction.js';
import { sanitizeUntrustedOutput } from '../ui/text-safety.js';
import { ClaudeCliDriver } from './drivers/claude-cli.js';
import { asRecord, clampCallId, parseUsage } from './drivers/shared.js';
import { buildExternalLaunchEnv } from './env.js';
import { NdjsonChannel } from './ndjson-channel.js';
import { ExternalProcessSupervisor, resolveExternalCommand } from './process.js';
import { type ExternalHarnessDefinition, ExternalHarnessError } from './types.js';

/** 受限审查默认常量：禁全量 Hooks 配置 JSON、最大回合数与探测/握手/总执行超时（毫秒）。 */
export const CLAUDE_REVIEW_ISOLATED_SETTINGS_JSON = '{"disableAllHooks":true}';
export const DEFAULT_CLAUDE_REVIEW_MAX_TURNS = 2;
export const DEFAULT_CLAUDE_REVIEW_PROBE_TIMEOUT_MS = 15_000;
export const DEFAULT_CLAUDE_REVIEW_HANDSHAKE_TIMEOUT_MS = 30_000;
export const DEFAULT_CLAUDE_REVIEW_TIMEOUT_MS = 3 * 60_000;

const INSTALL_HINT = 'npm install -g @anthropic-ai/claude-code';
const LOGIN_HINT = 'claude auth login';
const MCP_MSG = '检测到企业托管 MCP 配置与 --strict-mcp-config 冲突，已禁用受限无工具自动审查';
const NO_CRED = '受限隔离模式下未检测到有效登录凭据，请先完成登录授权';
const TOOL_TYPES = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use']);
const STRIP_VAL = new Set(
  '--tools --mcp-config --setting-sources --settings --permission-mode --permission-prompt-tool --permission-prompts --allowedTools --allowed-tools --disallowedTools --disallowed-tools --resume -r --session-id --max-turns --add-dir --plugin-dir --agent --agents --model --fallback-model --input-format --output-format --system-prompt --append-system-prompt --system-prompt-file --append-system-prompt-file --betas --json-schema'.split(
    ' ',
  ),
);
const STRIP_BOOL = new Set(
  '--bare --dangerously-skip-permissions --allow-dangerously-skip-permissions --continue -c --fork-session --ide --chrome --mcp-debug --replay-user-messages --strict-mcp-config --disable-slash-commands --no-session-persistence -p --print --verbose --include-partial-messages'.split(
    ' ',
  ),
);
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const STREAM_BASE =
  '-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --tools'.split(
    ' ',
  );

/** 实际生效的 `--setting-sources` 取值（优先空串，仅认证依赖 `~/.claude/settings.json` 的 `env` 时降级 `'user'`）。 */
export type ClaudeRestrictedSettingSources = '' | 'user';
/** `--setting-sources` 策略（缺省 `'auto'` 先验空串，仅 `tokenSource === "none"` 时回退 `'user'`）。 */
export type ClaudeRestrictedSettingSourcesPreference = ClaudeRestrictedSettingSources | 'auto';
/** 触发 Fail-Closed 沙箱违例熔断的具体分类。 */
export type ClaudeSandboxViolationKind =
  | 'can_use_tool'
  | 'tool_use_block'
  | 'hook_callback'
  | 'nonzero_capabilities';
/** `probeClaudeRestrictedReview` 的探测状态分类。 */
export type ClaudeRestrictedReviewProbeStatus =
  | 'ready'
  | 'enterprise_mcp_conflict'
  | 'not_installed'
  | 'invalid_shim'
  | 'needs_login'
  | 'auth_unverified'
  | 'unsupported_flags'
  | 'sandbox_violation'
  | 'timeout'
  | 'aborted'
  | 'handshake_failed';
/** 受限审查执行失败的稳定分类码。 */
export type ClaudeRestrictedReviewFailCode =
  | 'enterprise_mcp_conflict'
  | 'auth_required'
  | 'not_installed'
  | 'invalid_shim'
  | 'unsupported_flags'
  | 'protocol_error'
  | 'process_error';

/** `probeClaudeRestrictedReview` 输入配置（支持注入环境、平台与受管临时根目录）。 */
export interface ClaudeRestrictedReviewProbeOptions {
  readonly def: ExternalHarnessDefinition;
  readonly timeoutMs?: number;
  readonly settingSources?: ClaudeRestrictedSettingSourcesPreference;
  readonly tempRootDir?: string;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

/** `probeClaudeRestrictedReview` 结构化探测结论；严禁暴露裸绝对路径或明文凭据。 */
export interface ClaudeRestrictedReviewProbeResult {
  readonly restrictedReview: boolean;
  readonly status: ClaudeRestrictedReviewProbeStatus;
  readonly version?: string;
  readonly settingSources?: ClaudeRestrictedSettingSources;
  readonly reason?: string;
  readonly loginHint?: string;
  readonly installHint?: string;
  readonly durationMs: number;
}

/** `runClaudeRestrictedReview` 输入配置；`prompt` 须已脱敏，每次调用独占创建并销毁 `0700` 空临时目录。 */
export interface ClaudeRestrictedReviewRunOptions extends ClaudeRestrictedReviewProbeOptions {
  readonly prompt: string;
  readonly model?: string;
  readonly maxTurns?: number;
  readonly handshakeTimeoutMs?: number;
  readonly onTextDelta?: (delta: string) => void;
}

/** `runClaudeRestrictedReview` 结构化终态结果；违例或失败不消耗审查轮次且绝不挂起审批。 */
export type ClaudeRestrictedReviewResult =
  | {
      readonly status: 'completed';
      readonly rawText: string;
      readonly model?: string;
      readonly usage?: ViewUsage;
      readonly durationMs: number;
      readonly settingSources: ClaudeRestrictedSettingSources;
    }
  | {
      readonly status: 'sandbox_violation';
      readonly violationKind: ClaudeSandboxViolationKind;
      readonly toolName?: string;
      readonly reason: string;
      readonly durationMs: number;
      readonly settingSources: ClaudeRestrictedSettingSources;
    }
  | { readonly status: 'timeout'; readonly reason: string; readonly durationMs: number }
  | { readonly status: 'cancelled'; readonly reason: string; readonly durationMs: number }
  | {
      readonly status: 'failed';
      readonly code: ClaudeRestrictedReviewFailCode;
      readonly reason: string;
      readonly durationMs: number;
      readonly loginHint?: string;
      readonly installHint?: string;
    };

type FailedRes = Extract<ClaudeRestrictedReviewResult, { status: 'failed' }>;
type Outcome =
  | ClaudeRestrictedReviewResult
  | { readonly status: 'probe_ready'; readonly settingSources: ClaudeRestrictedSettingSources }
  | { readonly status: 'token_source_none' };
type Launch = {
  readonly exe: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
};

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const clean = (s: string) => redactCommonSecrets(sanitizeUntrustedOutput(s)).trim() || '未知错误';
const uid = (p: string) => `${p}_${randomUUID().slice(0, 8)}`;
const ctrlReq = (id: string, subtype: string) => ({
  type: 'control_request',
  request_id: id,
  request: { subtype },
});
const mkFail = (
  code: ClaudeRestrictedReviewFailCode,
  reason: string,
  durationMs: number,
  extra?: { loginHint?: string; installHint?: string },
): FailedRes => ({ status: 'failed', code, reason, durationMs, ...extra });
function classifyFailure(raw: string, durationMs: number, code?: number | null): FailedRes {
  if (/enterprise\s+mcp|--strict-mcp-config[^\n]*enterprise/i.test(raw))
    return mkFail('enterprise_mcp_conflict', MCP_MSG, durationMs);
  if (/unknown option|unrecognized option|unexpected argument/i.test(raw))
    return mkFail('unsupported_flags', '当前 Claude Code 版本不支持受限审查隔离参数', durationMs);
  if (
    /not logged in|please run [`'"]?(?:\/login|claude)|authentication[_\s-]?error|invalid[_\s-]?api[_\s-]?key|unauthorized|401\b|login required/i.test(
      raw,
    )
  )
    return mkFail('auth_required', clean(raw), durationMs, { loginHint: LOGIN_HINT });
  return mkFail(
    'process_error',
    clean(raw || `Claude Code 进程异常退出（code=${code ?? 'null'}）`),
    durationMs,
  );
}

function mkIsolatedCwd(tempRootDir?: string): string {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(fs.realpathSync.native(tempRootDir ?? os.tmpdir()), 'kpbl-review-')),
  );
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* Windows 忽略 POSIX mode */
  }
  return dir;
}

const rmIsolatedCwd = (dir: string): void => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
};

/** 构造 Claude Code 无工具受限审查（`review-isolated`）精确 CLI 参数列表，严禁 `--bare`。 */
export function buildClaudeRestrictedReviewArgs(
  baseArgs: readonly string[],
  options: {
    readonly settingSources?: ClaudeRestrictedSettingSources;
    readonly maxTurns?: number;
    readonly model?: string;
  } = {},
): string[] {
  const kept: string[] = [];
  for (let i = 0; i < baseArgs.length; i++) {
    const arg = baseArgs[i]!;
    if (arg === '--') break;
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (STRIP_BOOL.has(flag)) continue;
    if (STRIP_VAL.has(flag)) {
      if (eq < 0 && i + 1 < baseArgs.length) i += 1;
      continue;
    }
    kept.push(arg);
  }
  const t = Number.isFinite(options.maxTurns)
    ? Math.max(1, Math.min(4, Math.trunc(options.maxTurns!)))
    : DEFAULT_CLAUDE_REVIEW_MAX_TURNS;
  const out = [...kept, ...STREAM_BASE, '', '--strict-mcp-config', '--setting-sources'];
  out.push(options.settingSources ?? '', '--settings', CLAUDE_REVIEW_ISOLATED_SETTINGS_JSON);
  out.push('--disable-slash-commands', '--no-session-persistence', '--max-turns', String(t));
  const model = str(options.model);
  if (model && !SAFE_MODEL_RE.test(model))
    throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', '受限审查模型名称包含非法字符');
  if (model) out.push('--model', model);
  return out;
}

function resolveLaunch(o: ClaudeRestrictedReviewProbeOptions) {
  try {
    const r = resolveExternalCommand({ ...o, command: o.def.command, args: o.def.args });
    const { env } = buildExternalLaunchEnv({
      ...o,
      env: o.def.env,
      envFrom: o.def.envFrom,
      extraPathDirs: r.extraPathDirs,
    });
    return { ok: true as const, ctx: { exe: r.executable, args: r.args, env } };
  } catch (err) {
    const miss =
      err instanceof ExternalHarnessError &&
      (err.code === 'EXTERNAL_COMMAND_NOT_FOUND' || err.code === 'EXTERNAL_NODE_NOT_FOUND');
    const code = miss ? ('not_installed' as const) : ('invalid_shim' as const);
    return {
      ok: false as const,
      code,
      reason: err instanceof Error ? clean(err.message) : '未找到 claude 可执行文件',
      ...(miss ? { installHint: INSTALL_HINT } : {}),
    };
  }
}

function findToolName(raw: unknown): string | undefined {
  const blk = asRecord(raw);
  const t = str(blk?.type);
  return TOOL_TYPES.has(t) ? (sanitizeDisplayText(str(blk?.name) || t, 64) ?? t) : undefined;
}

/** 启动单次 `review-isolated` 子进程并在 `finally` 先关闭进程再销毁 `0700` 独占空临时目录。 */
async function runSession(
  ctx: Launch,
  mode: 'probe' | 'review',
  sources: ClaudeRestrictedSettingSources,
  opts: Partial<ClaudeRestrictedReviewRunOptions>,
  startedAt: number,
  deadlineMs: number,
): Promise<Outcome> {
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const totalMs = Math.max(1, deadlineMs - Date.now());
  const hsMs = Math.min(
    opts.handshakeTimeoutMs ?? DEFAULT_CLAUDE_REVIEW_HANDSHAKE_TIMEOUT_MS,
    totalMs,
  );
  if (opts.signal?.aborted)
    return { status: 'cancelled', reason: '受限审查已取消', durationMs: elapsed() };
  const cwd = mkIsolatedCwd(opts.tempRootDir);
  let proc: ExternalProcessSupervisor | undefined;
  let ch: NdjsonChannel | undefined;
  let violated = false;
  try {
    const args = buildClaudeRestrictedReviewArgs(ctx.args, {
      settingSources: sources,
      maxTurns: opts.maxTurns,
      model: opts.model,
    });
    proc = ExternalProcessSupervisor.spawn({ executable: ctx.exe, args, cwd, env: ctx.env });
    const initId = uid('rev');
    const nonJson: string[] = [];
    let text = '';
    let sawStream = false;
    let model: string | undefined;

    return await new Promise<Outcome>((resolve) => {
      let settled = false;
      let hsDone = false;
      const send = (f: Record<string, unknown>) => {
        const violated = false;
        try {
          ch?.send(f);
        } catch {
          /* ignore */
        }
      };
      const done = (o: Outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(hsT);
        clearTimeout(totT);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve(o);
      };
      const violate = (
        violationKind: ClaudeSandboxViolationKind,
        reason: string,
        toolName?: string,
        sendInt = true,
      ) => {
        violated = true;
        if (sendInt) send(ctrlReq(uid('i'), 'interrupt'));
        done({
          status: 'sandbox_violation',
          violationKind,
          ...(toolName ? { toolName } : {}),
          reason,
          durationMs: elapsed(),
          settingSources: sources,
        });
      };
      const onAbort = () => {
        send(ctrlReq(uid('i'), 'interrupt'));
        done({ status: 'cancelled', reason: '受限审查已取消', durationMs: elapsed() });
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const hsT = setTimeout(
        () =>
          !hsDone && done({ status: 'timeout', reason: '受限审查握手超时', durationMs: elapsed() }),
        Math.max(1, hsMs),
      );
      const totT = setTimeout(
        () =>
          done({ status: 'timeout', reason: '受限审查执行超时，已中止', durationMs: elapsed() }),
        Math.max(1, totalMs),
      );
      hsT.unref?.();
      totT.unref?.();

      const pushText = (chunk: string) => {
        text += chunk;
        opts.onTextDelta?.(chunk);
      };
      const markHs = () => {
        hsDone = true;
        clearTimeout(hsT);
        ch?.markHandshakeCompleted();
      };
      const onMsg = (p: Record<string, unknown>) => {
        if (settled) return;
        const type = str(p.type);
        if (type === 'control_response') {
          const resp = asRecord(p.response);
          if (resp?.request_id !== initId) return;
          markHs();
          if (resp.subtype === 'error')
            return done(classifyFailure(str(resp.error) || '握手错误', elapsed()));
          if (asRecord(asRecord(resp.response)?.account)?.tokenSource === 'none')
            return done({ status: 'token_source_none' });
          if (mode === 'probe') return done({ status: 'probe_ready', settingSources: sources });
          send({
            type: 'user',
            session_id: '',
            message: { role: 'user', content: [{ type: 'text', text: opts.prompt ?? '' }] },
            parent_tool_use_id: null,
          });
        } else if (type === 'control_request') {
          const reqId = str(p.request_id) ? clampCallId(str(p.request_id)) : uid('c');
          const req = asRecord(p.request);
          const sub = str(req?.subtype) || 'unknown';
          if (sub === 'can_use_tool') {
            const name = sanitizeDisplayText(str(req?.tool_name) || 'unknown', 64) ?? 'unknown';
            const toolUseID = str(req?.tool_use_id)
              ? clampCallId(str(req?.tool_use_id), reqId)
              : reqId;
            const denyBody = {
              behavior: 'deny',
              message: 'sandbox_violation',
              interrupt: true,
              toolUseID,
            };
            send({
              type: 'control_response',
              response: { subtype: 'success', request_id: reqId, response: denyBody },
            });
            return violate(
              'can_use_tool',
              `受限审查触发非预期工具权限请求（${name}），已硬拒绝并熔断`,
              name,
              false,
            );
          }
          send({
            type: 'control_response',
            response: { subtype: 'error', request_id: reqId, error: `Forbidden: ${sub}` },
          });
          if (sub === 'hook_callback')
            violate('hook_callback', '受限审查触发非预期 Hook 回调，已熔断');
        } else if (type === 'system' && p.subtype === 'init') {
          markHs();
          if (str(p.model)) model = sanitizeDisplayText(str(p.model), 80);
          const tLen = Array.isArray(p.tools) ? p.tools.length : 0;
          const mLen = Array.isArray(p.mcp_servers) ? p.mcp_servers.length : 0;
          if (tLen > 0 || mLen > 0)
            violate('nonzero_capabilities', `初始化仍暴露 ${tLen} 个工具 / ${mLen} 个 MCP，已熔断`);
        } else if (type === 'stream_event') {
          const ev = asRecord(p.event);
          const tn =
            ev?.type === 'content_block_start' ? findToolName(ev.content_block) : undefined;
          if (tn) return violate('tool_use_block', `流式输出出现非预期工具块（${tn}），已熔断`, tn);
          const delta = ev?.type === 'content_block_delta' ? asRecord(ev.delta) : undefined;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            sawStream = true;
            pushText(delta.text);
          }
        } else if (type === 'assistant') {
          for (const blk of Array.isArray(asRecord(p.message)?.content)
            ? (asRecord(p.message)!.content as unknown[])
            : []) {
            const tn = findToolName(blk);
            if (tn)
              return violate('tool_use_block', `助手消息包含非预期工具调用（${tn}），已熔断`, tn);
            const rec = asRecord(blk);
            if (rec?.type === 'text' && !sawStream && typeof rec.text === 'string' && rec.text)
              pushText(rec.text);
          }
        } else if (type === 'result') {
          const sub = str(p.subtype);
          const resText = typeof p.result === 'string' ? p.result : '';
          if (sub === 'error_interrupted')
            return done({ status: 'cancelled', reason: '受限审查已中断', durationMs: elapsed() });
          if (p.is_error === true || sub.startsWith('error')) {
            const errs = Array.isArray(p.errors)
              ? p.errors.filter((e): e is string => typeof e === 'string').join('; ')
              : '';
            return done(
              classifyFailure(resText || errs || sub || 'Claude Code 审查失败', elapsed()),
            );
          }
          if (!text && resText) pushText(resText);
          const usage = parseUsage(p.usage);
          done({
            status: 'completed',
            rawText: text,
            ...(model ? { model } : {}),
            ...(usage ? { usage } : {}),
            durationMs: elapsed(),
            settingSources: sources,
          });
        }
      };

      ch = new NdjsonChannel(proc!.stdout, proc!.stdin, {
        onMessage: onMsg,
        onNonJsonLine: (line) => nonJson.push(line),
        onFatalError: (err) => done(mkFail('protocol_error', clean(err.safeMessage), elapsed())),
      });
      void proc!.waitForClose().then(async (exit) => {
        await ch?.drainAndClose();
        if (!settled)
          done(classifyFailure(`${exit.stderrTail}\n${nonJson.join('\n')}`, elapsed(), exit.code));
      });
      send(ctrlReq(initId, 'initialize'));
    });
  } finally {
    // 严格先关闭子进程释放句柄再销毁独占临时目录（防 Windows EPERM）；违例路径零宽限立即强杀。
    ch?.close();
    await proc?.close(violated ? 0 : undefined);
    rmIsolatedCwd(cwd);
  }
}

async function runWithFallback(
  pref: ClaudeRestrictedSettingSourcesPreference | undefined,
  fn: (s: ClaudeRestrictedSettingSources) => Promise<Outcome>,
): Promise<Outcome> {
  const list: readonly ClaudeRestrictedSettingSources[] =
    (pref ?? 'auto') === 'auto' ? ['', 'user'] : [pref as ClaudeRestrictedSettingSources];
  for (const s of list) {
    const out = await fn(s);
    if (out.status !== 'token_source_none') return out;
  }
  return { status: 'token_source_none' };
}

/** 探测本机 Claude Code 是否满足无工具受限审查门禁（零 Token 消耗）；遇企业托管 MCP 冲突返回 `restrictedReview: false`。 */
export async function probeClaudeRestrictedReview(
  options: ClaudeRestrictedReviewProbeOptions,
): Promise<ClaudeRestrictedReviewProbeResult> {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  let version: string | undefined;
  const deny = (
    status: ClaudeRestrictedReviewProbeStatus,
    reason: string,
    extra?: { loginHint?: string; installHint?: string },
  ): ClaudeRestrictedReviewProbeResult => ({
    restrictedReview: false,
    status,
    ...(version ? { version } : {}),
    reason,
    ...(extra?.loginHint ? { loginHint: extra.loginHint } : {}),
    ...(extra?.installHint ? { installHint: extra.installHint } : {}),
    durationMs: elapsed(),
  });
  if (options.signal?.aborted) return deny('aborted', '受限审查探测已取消');
  const launch = resolveLaunch(options);
  if (!launch.ok) return deny(launch.code, launch.reason, launch);

  const deadlineMs = startedAt + (options.timeoutMs ?? DEFAULT_CLAUDE_REVIEW_PROBE_TIMEOUT_MS);
  const driver = new ClaudeCliDriver({
    inspectTimeoutMs: Math.max(500, deadlineMs - Date.now()),
    hostEnv: options.hostEnv,
    homeDir: options.homeDir,
    platform: options.platform,
  });
  const cwd = mkIsolatedCwd(options.tempRootDir);
  try {
    const base = await driver.inspect(options.def, cwd, options.signal);
    version = base.version;
    if (!base.available)
      return deny(base.status, base.reason ?? 'Claude Code 基础探测未就绪', base);
  } catch (err) {
    const aborted = err instanceof ExternalHarnessError && err.code === 'EXTERNAL_ABORTED';
    return deny(aborted ? 'aborted' : 'handshake_failed', clean(String(err)));
  } finally {
    rmIsolatedCwd(cwd);
  }

  const out = await runWithFallback(options.settingSources, (s) =>
    runSession(launch.ctx, 'probe', s, options, startedAt, deadlineMs),
  );
  if (out.status === 'probe_ready') {
    return {
      restrictedReview: true,
      status: 'ready',
      version,
      settingSources: out.settingSources,
      durationMs: elapsed(),
    };
  }
  if (out.status === 'token_source_none')
    return deny('needs_login', NO_CRED, { loginHint: LOGIN_HINT });
  if (out.status === 'cancelled') return deny('aborted', out.reason);
  if (out.status === 'timeout' || out.status === 'sandbox_violation')
    return deny(out.status, out.reason);
  if (out.status === 'failed') {
    const st =
      out.code === 'enterprise_mcp_conflict' || out.code === 'unsupported_flags'
        ? out.code
        : out.code === 'auth_required'
          ? 'needs_login'
          : 'handshake_failed';
    return deny(st, out.reason, out);
  }
  return deny('handshake_failed', '受限审查探测未得到有效结论');
}

/**
 * 在独占 `0700` 空临时目录中执行一次性 Claude Code 无工具受限代码审查（Fail-Closed）。
 * 严禁 `--bare`；遇 `can_use_tool`、工具调用块或 Hook 回调立即硬回 `deny`、杀进程并返回 `sandbox_violation`。
 */
export async function runClaudeRestrictedReview(
  options: ClaudeRestrictedReviewRunOptions,
): Promise<ClaudeRestrictedReviewResult> {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  if (options.signal?.aborted)
    return { status: 'cancelled', reason: '受限审查已取消', durationMs: elapsed() };
  const launch = resolveLaunch(options);
  if (!launch.ok)
    return mkFail(launch.code, launch.reason, elapsed(), { installHint: launch.installHint });

  const deadlineMs = startedAt + (options.timeoutMs ?? DEFAULT_CLAUDE_REVIEW_TIMEOUT_MS);
  const out = await runWithFallback(options.settingSources, (s) =>
    runSession(launch.ctx, 'review', s, options, startedAt, deadlineMs),
  );
  if (out.status === 'token_source_none')
    return mkFail('auth_required', NO_CRED, elapsed(), { loginHint: LOGIN_HINT });
  if (out.status === 'probe_ready')
    return mkFail('protocol_error', '受限审查会话异常提前结束', elapsed());
  return out;
}
