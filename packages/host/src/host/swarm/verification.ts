import { createHash, randomUUID } from 'node:crypto';
import { type CommandResult, isSamePath } from '@kiturone/kapibala';
import type { SwarmIsolation } from './isolation.js';
import type { SwarmRecord, SwarmService } from './service.js';

/** 只存放固定命令、统计、摘要与耗时。任意测试输出可能携带凭据或控制字符，不放进运行账本。 */
export interface SwarmCheck {
  id: string;
  digest: string;
  command: string;
  status:
    | 'running'
    | 'passed'
    | 'failed'
    | 'incomplete'
    | 'timeout'
    | 'blocked'
    | 'stale'
    | 'cancelled';
  startedAt: number;
  pid: number;
  elapsedMs?: number;
  exitCode?: number | null;
  outputDigest?: string;
  total?: number;
  passed?: number;
  cases?: Array<{
    file: string;
    status: SwarmCheck['status'];
    outputDigest: string;
    total?: number;
    passed?: number;
  }>;
}

/** 识别 Node 测试运行器对空文件/无用例文件生成的隐式文件级 TAP 条目，防止零用例被误判通过。 */
function isNodeFileLevelTest(label: string, testPath: string): boolean {
  const unescaped = label.replace(/\\\\/g, '\\').trim();
  if (!unescaped) return true;
  try {
    if (isSamePath(unescaped, testPath)) return true;
  } catch {
    // 非本地路径名时继续做归一化相对路径比对。
  }
  const normLabel = unescaped.replace(/\\/g, '/').replace(/^\.\//, '');
  const normPath = testPath.replace(/\\/g, '/');
  const compareLabel = process.platform === 'win32' ? normLabel.toLowerCase() : normLabel;
  const comparePath = process.platform === 'win32' ? normPath.toLowerCase() : normPath;
  return comparePath === compareLabel || comparePath.endsWith(`/${compareLabel}`);
}

/** 只接受具有完整汇总的单次运行，零测试、跳过、截断或计数矛盾一律不放行。 */
export function summarizeCheck(
  result: CommandResult,
  engine: string,
  testPath: string,
): Pick<SwarmCheck, 'status' | 'total' | 'passed'> {
  if (result.sandboxDenied) return { status: 'blocked' };
  if (result.exitCode === null) return { status: 'incomplete' };
  if (result.exitCode !== 0) return { status: 'failed' };
  if (result.outputTruncated || result.outputFileTruncated || result.status === 'running')
    return { status: 'incomplete' };
  try {
    let total: number;
    let passed: number;
    if (engine === 'node') {
      const lines = result.output.split(/\r?\n/);
      const count = (key: string) => {
        const hits = lines.filter((l) => l.startsWith(`# ${key} `));
        if (hits.length !== 1 || !/^# [a-z]+ \d+$/.test(hits[0]!)) throw new Error('INVALID_TAP');
        return Number(hits[0]!.split(' ')[2]);
      };
      total = count('tests');
      passed = count('pass');
      const suitesHits = lines.filter((l) => l.startsWith('# suites '));
      const suites =
        suitesHits.length === 1 && /^# suites \d+$/.test(suitesHits[0]!)
          ? Number(suitesHits[0]!.split(' ')[2])
          : 0;
      const topOk = lines
        .map((line) => /^ok \d+ - (.+)$/.exec(line)?.[1])
        .filter((label): label is string => typeof label === 'string');
      const allOk = lines
        .map((line) => /^\s*ok \d+ - (.+)$/.exec(line)?.[1])
        .filter((label): label is string => typeof label === 'string');
      if (
        !result.output.startsWith('TAP version 13') ||
        !/^1\.\.\d+\s*$/m.test(result.output) ||
        /^not ok /m.test(result.output) ||
        ['fail', 'skipped', 'cancelled', 'todo'].some((k) => count(k) !== 0) ||
        allOk.length < total ||
        (suites === 0 &&
          total === 1 &&
          topOk.length === 1 &&
          isNodeFileLevelTest(topOk[0]!, testPath))
      )
        return { status: 'incomplete', total, passed };
    } else {
      const summary = JSON.parse(result.output);
      total = summary.numTotalTests;
      passed = summary.numPassedTests;
      if (
        summary.success !== true ||
        summary.numFailedTests !== 0 ||
        summary.numPendingTests !== 0 ||
        summary.numTodoTests !== 0 ||
        summary.testResults.length !== 1 ||
        summary.testResults[0].status !== 'passed' ||
        !isSamePath(summary.testResults[0].name, testPath) ||
        summary.testResults[0].assertionResults.length !== total ||
        !summary.testResults[0].assertionResults.every(
          (r: { status: string }) => r.status === 'passed',
        )
      )
        return { status: 'incomplete' };
    }
    if (!Number.isSafeInteger(total) || total < 1 || passed !== total)
      return { status: 'incomplete' };
    return { status: 'passed', total, passed };
  } catch {
    return { status: 'incomplete' };
  }
}

/** 结合 PID 存活与租约时效判断原宿主是否仍在运行；EPERM（其他用户复用 PID）或超过运行上限视为已失效。 */
export function isOwnerAlive(pid: number, updatedAt: number, now = Date.now()) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ESRCH' && code !== 'EPERM';
  }
  return now - updatedAt <= 3_600_000;
}

/** 静默计时器推进：首次提醒协调者，下一轮仍无进展则转人工处理。 */
export function applyStallCheck(
  current: SwarmRecord | undefined,
  id: string,
  owner: string,
  seq: number,
  alerted: boolean,
  closed: boolean,
) {
  if (
    current?.id !== id ||
    current.owner !== owner ||
    current.state.status !== 'running' ||
    current.state.posts.length !== seq ||
    closed
  )
    return;
  if (alerted) {
    current.state.status = 'needs_user';
    current.state.reason = 'STALLED';
  } else {
    const chain = current.state.tasks
      .filter((t) => t.waitingFor)
      .map((t) => `${t.member} → ${t.waitingFor}`);
    current.state.posts.push({
      seq: seq + 1,
      from: 'monitor',
      to: 'coordinator',
      kind: 'notice',
      text: `成员等待中 ${chain.join('，')}`,
    });
  }
  return current;
}

/** 中断不重放。仅已确认退出的原进程可以由用户重新发起验证。 */
export function checkRunning(run: SwarmRecord, now = Date.now()) {
  if (run.check?.status !== 'running') return false;
  return isOwnerAlive(run.check.pid, run.check.startedAt, now);
}

type Change = (update: (run: SwarmRecord | undefined) => SwarmRecord) => SwarmRecord | undefined;

/** 先保存待执行状态并清空旧预览，测试回执只可结算同一次检查。失败后禁止换简单命令覆盖失败。 */
export async function verifySwarm(
  isolation: SwarmIsolation,
  change: Change,
  id: string,
  digest: string,
  engine: string,
  input: string | string[],
  signal: AbortSignal,
) {
  const files = typeof input === 'string' ? [input] : [...input];
  if (
    !['node', 'vitest'].includes(engine) ||
    files.length < 1 ||
    files.length > 12 ||
    new Set(files.map((f) => f.toLowerCase())).size !== files.length ||
    files.some(
      (file) =>
        !/^\w[\w./-]*\.[cm]?[jt]sx?$/.test(file) ||
        file.includes('..') ||
        file.includes('//') ||
        file.includes('/./') ||
        file.length > 240,
    )
  )
    throw new Error('SWARM_INVALID_TEST');
  const prefix =
    engine === 'node' ? 'node --test --test-reporter=tap' : 'pnpm exec vitest run --reporter=json';
  const command = [prefix, ...files.map((f) => `./${f}`)].join(' ');
  const check: SwarmCheck = {
    command,
    id: randomUUID(),
    digest,
    status: 'running',
    startedAt: Date.now(),
    pid: process.pid,
  };
  const run = change((current) => {
    if (
      !current?.isolation ||
      current.id !== id ||
      current.state.status !== 'ready_for_review' ||
      current.application ||
      current.previewDigest !== digest ||
      !digest
    )
      throw new Error('SWARM_PREVIEW_REQUIRED');
    if (checkRunning(current) || (current.check && current.check.command !== command))
      throw new Error('SWARM_CHECK_LOCKED');
    for (const file of files) isolation.assertTestFile(current, digest, file);
    current.previewDigest = undefined;
    current.check = check;
    return current;
  })!;
  try {
    // 每个文件单独审批、执行、校验。首个失败即停，任何前缀的成功都不能代表整套通过。
    const cases: NonNullable<SwarmCheck['cases']> = [];
    check.cases = cases;
    for (const file of files) {
      const { result, testPath } = await isolation.test(
        run,
        file,
        `${prefix} ./${file}`,
        digest,
        signal,
      );
      const summary = summarizeCheck(result, engine, testPath);
      cases.push({
        file,
        ...summary,
        outputDigest: createHash('sha256').update(result.output).digest('hex'),
      });
      check.exitCode = result.exitCode;
      check.status = summary.status;
      if (summary.status !== 'passed') break;
    }
    check.outputDigest =
      files.length === 1
        ? cases[0]!.outputDigest
        : createHash('sha256').update(JSON.stringify(cases)).digest('hex');
    if (
      cases.length === files.length &&
      cases.every((c) => c.total !== undefined && c.passed !== undefined)
    ) {
      check.total = cases.reduce((sum, c) => sum + c.total!, 0);
      check.passed = cases.reduce((sum, c) => sum + c.passed!, 0);
      if (!Number.isSafeInteger(check.total)) check.status = 'incomplete';
    }
  } catch (error) {
    const code = (error as Error)?.message;
    check.status = signal.aborted
      ? 'cancelled'
      : code === 'SWARM_TIMEOUT'
        ? 'timeout'
        : code === 'SWARM_CHECK_BLOCKED' || code === 'SWARM_SHELL_DENIED'
          ? 'blocked'
          : 'stale';
  }
  check.elapsedMs = Date.now() - check.startedAt;
  change((current) => {
    if (current?.id !== id || current.check?.id !== check.id) throw new Error('STALE_PLAN');
    current.check = check;
    current.previewDigest = undefined;
    return current;
  });
  return check;
}

/** 复核者必须先指出具体责任人。仅用户明确开启返工时跟踪本次检查，重启、暂停或其他检查不会继承自动复测授权。 */
export function claimForRepair(
  run: SwarmRecord | undefined,
  id: string,
  check: SwarmCheck,
  owner: string,
  closed: boolean,
  now: number,
) {
  if (
    !run ||
    run.id !== id ||
    run.application ||
    run.check?.id !== check.id ||
    run.check?.digest !== check.digest ||
    run.check?.status !== 'failed' ||
    run.state.status !== 'ready_for_review'
  )
    throw new Error('STALE_PLAN');
  if (closed) throw new Error('SWARM_CLOSED');
  if (run.syncPending) throw new Error('SWARM_SYNC_REQUIRED');
  if (run.owner && run.owner !== owner && run.pid && isOwnerAlive(run.pid, run.updatedAt, now))
    throw new Error('SWARM_OTHER_OWNER');
  run.owner = owner;
  run.pid = process.pid;
  return run;
}

/** 复核者必须先指出具体责任人。仅用户明确开启返工时跟踪本次检查，重启、暂停或其他检查不会继承自动复测授权。 */
export function repairFailure(
  service: SwarmService,
  change: Change,
  id: string,
  check: SwarmCheck,
  engine: string,
  files: string[],
  rounds: number,
) {
  const failed = check.cases?.at(-1);
  if (!failed || check.status !== 'failed' || rounds < 1) return false;
  const run = change((current) => {
    if (
      !current ||
      current.id !== id ||
      current.application ||
      current.check?.id !== check.id ||
      current.state.status !== 'ready_for_review'
    )
      throw new Error('STALE_PLAN');
    const verifier = current.state.tasks.find((t) => t.role === 'verifier')!;
    verifier.phase = 'pending';
    verifier.result = undefined;
    current.state.status = 'running';
    current.state.posts.push({
      seq: current.state.posts.length + 1,
      from: 'monitor',
      to: verifier.member,
      kind: 'notice',
      text: `SWARM_TEST_FAILURE · ${failed.file} · 退出码 ${check.exitCode} · 组合 ${check.digest} · 输出摘要 ${failed.outputDigest}。读取失败测试和变更，确认原因后用 reject 指定唯一原作者及修复要求。证据不足时说明未通过原因，不能宣称测试成功。`,
    });
    return current;
  })!;
  const retries = run.state.tasks.reduce((n, t) => n + t.retries, 0);
  const off = service.subscribe((next) => {
    if (next.id !== id || next.check?.id !== check.id || next.state.status !== 'running') {
      off();
      if (
        next.id !== id ||
        next.check?.id !== check.id ||
        next.state.status !== 'ready_for_review' ||
        next.state.tasks.reduce((n, t) => n + t.retries, 0) <= retries
      )
        return;
      // 仅对同一批文件重新请求工具审批。重新核验失败时保留失败回执，应用仍被阻止。
      void service
        .diff(id)
        .then(({ artifact }) => {
          if (service.snapshot()?.check?.id !== check.id) return;
          return service.verify(id, artifact.digest, engine, files, rounds > 1 ? 1 : 0);
        })
        .catch(() => {
          /* 保留失败证据，不重放命令。 */
        });
    }
  });
  return true;
}
