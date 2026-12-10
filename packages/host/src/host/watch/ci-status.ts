import { execFile } from 'node:child_process';
import type { CiWatchCondition } from '@kiturone/kapibala';

/** `ci_status` 轮询最小间隔（30s）与默认间隔（60s）。 */
export const CI_WATCH_MIN_INTERVAL_MS = 30_000;
export const CI_WATCH_DEFAULT_INTERVAL_MS = 60_000;

/** 校验 `ci_status` 监视规格（目标格式与 `envFrom` 白名单）；非法时抛出带错误码的异常。 */
export function validateCiWatchSpec(spec: {
  readonly target: string;
  readonly envFrom?: string;
}): void {
  if (!parseCiWatchTarget(spec.target)) {
    throw new Error(
      'WATCH_TARGET_INVALID: ci_status target must be github:<owner>/<repo>#<pr> or github:<owner>/<repo>@run:<id>',
    );
  }
  if (spec.envFrom && !isAllowedCiEnvName(spec.envFrom)) {
    throw new Error(
      `WATCH_TARGET_INVALID: envFrom '${spec.envFrom}' is not in the GitHub token allowlist`,
    );
  }
}

/** 解析后的 GitHub CI 监视目标。 */
export type ParsedCiWatchTarget =
  | {
      readonly kind: 'pr';
      readonly owner: string;
      readonly repo: string;
      readonly prNumber: number;
    }
  | { readonly kind: 'run'; readonly owner: string; readonly repo: string; readonly runId: string };

/** 单次远端 CI 状态探测结果。 */
export interface CiStatusPollResult {
  readonly matched: boolean;
  readonly detail?: string;
  /** 若命中 GitHub 403/429 限流，返回建议退避间隔（ms）。 */
  readonly backoffMs?: number;
}

/** 校验并解析 `github:<owner>/<repo>#<prNumber>` 或 `github:<owner>/<repo>@run:<runId>`。 */
export function parseCiWatchTarget(target: string): ParsedCiWatchTarget | undefined {
  const prMatch = /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(target.trim());
  if (prMatch) {
    return {
      kind: 'pr',
      owner: prMatch[1]!,
      repo: prMatch[2]!,
      prNumber: Number(prMatch[3]),
    };
  }
  const runMatch = /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)@run:(\d+)$/.exec(target.trim());
  if (runMatch) {
    return {
      kind: 'run',
      owner: runMatch[1]!,
      repo: runMatch[2]!,
      runId: runMatch[3]!,
    };
  }
  return undefined;
}

/** 白名单校验 `envFrom` 环境变量名，严禁读取非 GitHub 凭据变量。 */
export function isAllowedCiEnvName(envFrom: string): boolean {
  return (
    envFrom === 'GITHUB_TOKEN' || envFrom === 'GH_TOKEN' || /^GITHUB_PAT_[A-Z0-9_]+$/.test(envFrom)
  );
}

const FAILURE_CONCLUSIONS = new Set([
  'failure',
  'FAILURE',
  'timed_out',
  'TIMED_OUT',
  'cancelled',
  'CANCELLED',
  'action_required',
  'ACTION_REQUIRED',
  'error',
  'ERROR',
]);

/**
 * 聚合评估 PR Check Runs / Commit Statuses 与 PR 合并态。
 *
 * 边界保证：
 * - 0 个 check 时视为仍在等待触发，绝不误判为 `checks_complete`；
 * - `checks_complete` 要求至少 1 个 check 且全部处于 `completed`；
 * - `checks_failed` 命中任一失败结论即刻触发。
 */
export function evaluateCiWatchChecks(input: {
  readonly condition: CiWatchCondition;
  readonly prMerged?: boolean;
  readonly checks: readonly { readonly status: string; readonly conclusion?: string | null }[];
}): CiStatusPollResult {
  if (input.condition === 'pr_merged') {
    return input.prMerged ? { matched: true, detail: 'Pull request merged' } : { matched: false };
  }
  const failed = input.checks.filter(
    (c) =>
      c.conclusion !== undefined && c.conclusion !== null && FAILURE_CONCLUSIONS.has(c.conclusion),
  );
  if (input.condition === 'checks_failed') {
    return failed.length > 0
      ? { matched: true, detail: `${failed.length} check(s) failed` }
      : { matched: false };
  }
  // checks_complete: 0 check 不可误判完成
  if (input.checks.length === 0) return { matched: false };
  const allCompleted = input.checks.every(
    (c) =>
      c.status.toLowerCase() === 'completed' ||
      c.status.toLowerCase() === 'success' ||
      c.status.toLowerCase() === 'failure',
  );
  if (!allCompleted) return { matched: false };
  return {
    matched: true,
    detail: `All ${input.checks.length} check(s) completed (${failed.length} failed)`,
  };
}

/** 解析 HTTP 403/429 响应头中的退避时长（ms）。 */
export function computeRateLimitBackoffMs(headers: Headers, defaultMinMs = 60_000): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    return Math.max(defaultMinMs, Number(retryAfter.trim()) * 1000);
  }
  const reset = headers.get('x-ratelimit-reset');
  if (reset && /^\d+$/.test(reset.trim())) {
    const delta = Number(reset.trim()) * 1000 - Date.now();
    if (delta > 0) return Math.min(Math.max(defaultMinMs, delta), 15 * 60_000);
  }
  return defaultMinMs;
}

/** 构造最小子进程环境供 `gh` 只读子命令使用（显式放行 `GH_TOKEN` / `GITHUB_TOKEN`）。 */
function buildGhEnv(envFrom?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  if (process.env.GH_TOKEN) env.GH_TOKEN = process.env.GH_TOKEN;
  if (process.env.GITHUB_TOKEN) env.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
  if (envFrom && isAllowedCiEnvName(envFrom) && process.env[envFrom]) {
    env.GH_TOKEN = process.env[envFrom];
  }
  return env;
}

function runGhJson(args: readonly string[], envFrom?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      'gh',
      [...args],
      { env: buildGhEnv(envFrom), timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

/**
 * 执行单次远端 GitHub CI/PR 轮询（优先只读 `gh` CLI，不可用时回退 REST API）。
 */
export async function pollGitHubCiStatus(options: {
  readonly target: string;
  readonly condition?: CiWatchCondition;
  readonly envFrom?: string;
}): Promise<CiStatusPollResult> {
  const parsed = parseCiWatchTarget(options.target);
  if (!parsed) throw new Error(`Invalid ci_status target: ${options.target}`);
  if (options.envFrom && !isAllowedCiEnvName(options.envFrom)) {
    throw new Error(`Disallowed ci_status envFrom: ${options.envFrom}`);
  }
  const condition = options.condition ?? 'checks_complete';
  const repoSlug = `${parsed.owner}/${parsed.repo}`;

  // 1. 优先尝试本机已认证的只读 gh CLI（shell: false）
  try {
    if (parsed.kind === 'pr') {
      const data = (await runGhJson(
        [
          'pr',
          'view',
          String(parsed.prNumber),
          '-R',
          repoSlug,
          '--json',
          'state,mergedAt,statusCheckRollup',
        ],
        options.envFrom,
      )) as {
        state?: string;
        mergedAt?: string | null;
        statusCheckRollup?: Array<{ status?: string; state?: string; conclusion?: string | null }>;
      };
      const checks = (data.statusCheckRollup ?? []).map((item) => ({
        status: item.status ?? item.state ?? 'queued',
        conclusion: item.conclusion ?? (item.state === 'FAILURE' ? 'failure' : null),
      }));
      return evaluateCiWatchChecks({
        condition,
        prMerged: data.state === 'MERGED' || Boolean(data.mergedAt),
        checks,
      });
    }
    const data = (await runGhJson(
      ['run', 'view', parsed.runId, '-R', repoSlug, '--json', 'status,conclusion'],
      options.envFrom,
    )) as { status?: string; conclusion?: string | null };
    return evaluateCiWatchChecks({
      condition,
      checks: [{ status: data.status ?? 'queued', conclusion: data.conclusion ?? null }],
    });
  } catch {
    // gh 未安装或未登录时回退到显式白名单环境变量驱动的 GitHub REST API。
  }

  const tokenName = options.envFrom ?? (process.env.GITHUB_TOKEN ? 'GITHUB_TOKEN' : 'GH_TOKEN');
  const token = isAllowedCiEnvName(tokenName) ? process.env[tokenName] : undefined;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'kapibala-ci-watch',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  if (parsed.kind === 'run') {
    const res = await fetch(
      `https://api.github.com/repos/${repoSlug}/actions/runs/${parsed.runId}`,
      { headers },
    );
    if (res.status === 403 || res.status === 429) {
      return { matched: false, backoffMs: computeRateLimitBackoffMs(res.headers) };
    }
    if (!res.ok) return { matched: false };
    const run = (await res.json()) as { status?: string; conclusion?: string | null };
    return evaluateCiWatchChecks({
      condition,
      checks: [{ status: run.status ?? 'queued', conclusion: run.conclusion ?? null }],
    });
  }

  const prRes = await fetch(`https://api.github.com/repos/${repoSlug}/pulls/${parsed.prNumber}`, {
    headers,
  });
  if (prRes.status === 403 || prRes.status === 429) {
    return { matched: false, backoffMs: computeRateLimitBackoffMs(prRes.headers) };
  }
  if (!prRes.ok) return { matched: false };
  const pr = (await prRes.json()) as { merged?: boolean; head?: { sha?: string } };
  if (condition === 'pr_merged') {
    return evaluateCiWatchChecks({ condition, prMerged: Boolean(pr.merged), checks: [] });
  }
  const sha = pr.head?.sha;
  if (!sha) return { matched: false };

  const checks: Array<{ status: string; conclusion?: string | null }> = [];
  for (let page = 1; page <= 5; page++) {
    const crRes = await fetch(
      `https://api.github.com/repos/${repoSlug}/commits/${sha}/check-runs?per_page=100&page=${page}`,
      { headers },
    );
    if (crRes.status === 403 || crRes.status === 429) {
      return { matched: false, backoffMs: computeRateLimitBackoffMs(crRes.headers) };
    }
    if (!crRes.ok) break;
    const body = (await crRes.json()) as {
      check_runs?: Array<{ status?: string; conclusion?: string | null }>;
    };
    const items = body.check_runs ?? [];
    for (const item of items) {
      checks.push({ status: item.status ?? 'queued', conclusion: item.conclusion ?? null });
    }
    if (items.length < 100) break;
  }

  const stRes = await fetch(`https://api.github.com/repos/${repoSlug}/commits/${sha}/status`, {
    headers,
  });
  if (stRes.ok) {
    const body = (await stRes.json()) as { statuses?: Array<{ state?: string }> };
    for (const s of body.statuses ?? []) {
      const state = s.state ?? 'pending';
      checks.push({
        status: state === 'pending' ? 'in_progress' : 'completed',
        conclusion:
          state === 'error' || state === 'failure'
            ? 'failure'
            : state === 'success'
              ? 'success'
              : null,
      });
    }
  }
  return evaluateCiWatchChecks({ condition, prMerged: Boolean(pr.merged), checks });
}
