import { spawnSync } from 'node:child_process';

/** 发布来源分支判定结果：支持直接从开发/版本分支发起，或兼容已在 main 上发版。 */
export type ReleaseBranchPlan =
  | { readonly mode: 'on-main' }
  | { readonly mode: 'from-dev-branch'; readonly sourceBranch: string };

/** GitHub Actions `verify.yml` 单次运行摘要。 */
export interface BranchVerifyRun {
  readonly databaseId: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headSha: string;
  readonly url?: string;
}

/** 开发分支远端 CI Verify 门禁评估结果。 */
export type BranchVerifyVerdict =
  | { readonly ok: true; readonly runId: number; readonly url?: string }
  | { readonly ok: false; readonly reason: 'missing' }
  | {
      readonly ok: false;
      readonly reason: 'pending';
      readonly status: string;
      readonly url?: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'failed';
      readonly conclusion: string;
      readonly url?: string;
    };

/**
 * 判定 `pnpm release` 在当前分支上的执行模式。
 * 前置约束：
 * - 在 `main` 上保持既有直接发版路径；
 * - 在开发分支（如 `v0.1.11` 或 `feat/...`）上走「本地 verify → 校验开发分支 CI verify → 合并 main 发版」三段式；
 * - 若当前处于形如 `vX.Y.Z` 的版本分支但与目标标签不一致，立即拒绝，防止发错版本。
 */
export function planReleaseBranch(currentBranch: string, targetTag: string): ReleaseBranchPlan {
  const branch = currentBranch.trim();
  if (!branch || branch === 'HEAD') {
    throw new Error('当前处于分离 HEAD 状态，请先切换到目标版本分支或 main');
  }
  if (branch === 'main') return { mode: 'on-main' };
  if (/^v\d/.test(branch) && branch !== targetTag) {
    throw new Error(
      `当前版本分支 ${branch} 与目标发布标签 ${targetTag} 不一致，请确认版本号或切换分支`,
    );
  }
  return { mode: 'from-dev-branch', sourceBranch: branch };
}

/**
 * 评估指定提交 `headSha` 在远端 `verify.yml` 工作流的执行结论。
 * 失败边界：只认可 `headSha` 精确匹配且 `status === 'completed'`、`conclusion === 'success'` 的运行，
 * 绝不把旧提交的绿灯误当成当前提交通过。
 */
export function evaluateBranchVerifyRuns(
  runs: readonly BranchVerifyRun[],
  headSha: string,
): BranchVerifyVerdict {
  const matched = runs.filter((run) => run.headSha === headSha);
  if (matched.length === 0) return { ok: false, reason: 'missing' };
  const passed = matched.find((run) => run.status === 'completed' && run.conclusion === 'success');
  if (passed) {
    return { ok: true, runId: passed.databaseId, ...(passed.url ? { url: passed.url } : {}) };
  }
  const active = matched.find((run) => run.status !== 'completed');
  if (active) {
    return {
      ok: false,
      reason: 'pending',
      status: active.status,
      ...(active.url ? { url: active.url } : {}),
    };
  }
  const latest = matched[0];
  return {
    ok: false,
    reason: 'failed',
    conclusion: latest.conclusion ?? 'failure',
    ...(latest.url ? { url: latest.url } : {}),
  };
}

/**
 * 调用 GitHub CLI 查询开发分支当前提交的 `verify.yml` 远端门禁结果。
 * 失败边界：未安装 `gh`、未登录或网络不可达时返回明确错误信息，由调用方阻断合并（或按 `--skip-ci-verify` 显式放行）。
 */
export function checkRemoteBranchVerify(branch: string, headSha: string): BranchVerifyVerdict {
  const result = spawnSync(
    'gh',
    [
      'run',
      'list',
      '--workflow',
      'verify.yml',
      '--branch',
      branch,
      '--commit',
      headSha,
      '--json',
      'databaseId,status,conclusion,headSha,url',
      '--limit',
      '10',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.error?.message || '').trim().split(/\r?\n/)[0] ?? '';
    throw new Error(
      `无法查询开发分支 ${branch} 的远端 Verify 状态（需安装并登录 gh CLI${detail ? `：${detail}` : ''}）；确认已人工核对可传 --skip-ci-verify`,
    );
  }
  const runs = JSON.parse(result.stdout || '[]') as BranchVerifyRun[];
  return evaluateBranchVerifyRuns(runs, headSha);
}

/** 将未通过的远端 CI Verify 评估结论格式化为可操作的中止提示。 */
export function formatBranchVerifyFailure(
  branch: string,
  headSha: string,
  verdict: Exclude<BranchVerifyVerdict, { readonly ok: true }>,
): string {
  const shortSha = headSha.slice(0, 8);
  if (verdict.reason === 'missing') {
    return [
      `开发分支 ${branch}（${shortSha}）尚未在远端运行 Verify 工作流，禁止合并 main 发版。`,
      `请先推送分支或手动触发：git push origin ${branch} && gh workflow run verify.yml --ref ${branch}`,
    ].join('\n');
  }
  if (verdict.reason === 'pending') {
    return [
      `开发分支 ${branch}（${shortSha}）的远端 Verify 仍在执行中（status=${verdict.status}），请等待全部通过后再发版。`,
      ...(verdict.url ? [`查看进度：${verdict.url}`] : []),
    ].join('\n');
  }
  return [
    `开发分支 ${branch}（${shortSha}）的远端 Verify 未通过（conclusion=${verdict.conclusion}），已中止合并 main。`,
    ...(verdict.url ? [`查看失败日志：${verdict.url}`] : []),
  ].join('\n');
}
