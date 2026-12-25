/**
 * @fileoverview 基于 Shadow Git 侧挂裸仓的脱敏审查包构建器与快照 GC 引用保护。
 *
 * 核心约束：强制 `-c submodule.recurse=false` 与非交互环境（`GIT_TERMINAL_PROMPT=0`、`GIT_LFS_SKIP_SMUDGE=1`）；
 * 将 `B` 与各轮 `Si` 锚定到 `refs/kpbl/collaborations/<safeRunId>/round-<i>` 防 `prune()` 误 GC；
 * 源码上下文仅通过 `git cat-file blob` 从侧挂库读取；全量经 `redactText` 过滤并登记 `coverageGaps`。
 */

import path from 'node:path';
import {
  type RunGitResult,
  runGit,
  splitNulStrings,
  toSafeRefSegment,
  truncateUtf8Safe,
} from '../checkpoint/git-exec.js';
import {
  type CapturedTreeSnapshot,
  type HostGitRepoInfo,
  anchorTreeRef,
  captureWorkingTree,
  ensureSideRepo,
} from '../checkpoint/repo.js';
import { redactText } from '../redaction.js';
import type * as T from './review-types.js';
import {
  COLLABORATION_REF_PREFIX,
  CollaborationError,
  REVIEW_DATA_HEADER,
} from './review-types.js';

/** Git 标准空树对象 OID。 */
export const GIT_EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** Git LFS 指针最大探测字节上限（`< 1024 B`）。 */
export const MAX_LFS_POINTER_BYTES = 1024;
/** 默认累计补丁 `B -> Si` 字节上限（256 KiB）。 */
export const DEFAULT_MAX_CUMULATIVE_PATCH_BYTES = 256 * 1024;
/** 默认增量补丁 `Si-1 -> Si` 字节上限（128 KiB）。 */
export const DEFAULT_MAX_INCREMENTAL_PATCH_BYTES = 128 * 1024;
/** 默认源码上下文总字节上限（128 KiB）。 */
export const DEFAULT_MAX_SOURCE_CONTEXT_BYTES = 128 * 1024;
/** 默认单文件源码上下文字节上限（24 KiB）。 */
export const DEFAULT_MAX_SINGLE_FILE_CONTEXT_BYTES = 24 * 1024;

const SENSITIVE_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|\.(?:npmrc|netrc|pypirc|aws\/credentials)|(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?|(?:secrets?|credentials?)\.(?:json|ya?ml|toml|ini|env)|\.(?:git|kapibala)(?:\/|$))|\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const LFS_VERSION_RE = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/;
const LFS_OID_RE = /^oid sha256:[0-9a-f]{64}\r?$/m;
const LFS_SIZE_RE = /^size \d+\r?$/m;
const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_LFS_SKIP_SMUDGE: '1',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
};

interface GitCtx {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** 锚定协作审查快照防 GC 引用的入参（`round = 0` 为基线 `B`，`1..n` 为各轮 `Si`）。 */
export interface AnchorCollaborationRefOptions extends GitCtx {
  readonly sideGitDir: string;
  readonly runId: string;
  readonly round: number;
  readonly treeOid: string;
  readonly parentCommitOid?: string;
  readonly message?: string;
}

/** 清理协作审查防 GC 引用的入参。 */
export interface CleanupCollaborationRefsOptions extends GitCtx {
  readonly sideGitDir: string;
  readonly runId: string;
}

/** 捕获当前工作区侧挂树快照的入参。 */
export interface CaptureCollaborationSnapshotOptions extends GitCtx {
  readonly sideGitDir: string;
  readonly executionRoot: string;
  readonly projectRoot: string;
  readonly persistIndex?: boolean;
  readonly homeDir?: string;
}

/** 构建 Git 快照审查包的入参。 */
export interface BuildReviewPackageOptions extends GitCtx {
  readonly sideGitDir: string;
  readonly baselineTree: string;
  readonly snapshotTree: string;
  readonly previousSnapshotTree?: string;
  readonly skippedUntrackedFiles?: readonly string[];
  readonly taskSummary: string;
  readonly checks?: readonly T.CollaborationCheckResult[];
  readonly openFindings?: readonly T.CollaborationFinding[];
  readonly knownSecrets?: readonly string[];
  readonly maxCumulativePatchBytes?: number;
  readonly maxIncrementalPatchBytes?: number;
  readonly maxSourceContextBytes?: number;
  readonly maxSingleFileContextBytes?: number;
}

/** 无 Git 方案评审（`reply_advisory`）审查包构建入参。 */
export interface BuildAdvisoryReviewPackageOptions {
  readonly taskSummary: string;
  readonly replyText: string;
  readonly checks?: readonly T.CollaborationCheckResult[];
  readonly openFindings?: readonly T.CollaborationFinding[];
  readonly knownSecrets?: readonly string[];
}

interface RawDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly newOid: string;
  readonly status: string;
  readonly path: string;
}

/** 统一执行协作审查只读 Git 命令：强制 `-c submodule.recurse=false` 与非交互环境变量。 */
export async function runReadOnlyCollaborationGit(
  options: GitCtx & {
    readonly cwd: string;
    readonly args: readonly string[];
    readonly input?: Buffer | string;
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
    readonly allowedExitCodes?: readonly number[];
    readonly maxStdoutBytes?: number;
  },
): Promise<RunGitResult> {
  return runGit({
    ...options,
    args: ['-c', 'submodule.recurse=false', ...options.args],
    envOverrides: { ...NON_INTERACTIVE_ENV, ...options.envOverrides },
  });
}

/** 构造防 GC 协作快照引用名 `refs/kpbl/collaborations/<safeRunId>/round-<i>`。 */
export function buildCollaborationRefName(runId: string, round: number): string {
  if (!Number.isInteger(round) || round < 0) {
    throw new CollaborationError('COLLABORATION_INVALID_INPUT', `Invalid ref round: ${round}`);
  }
  return `${COLLABORATION_REF_PREFIX}/${toSafeRefSegment(runId)}/round-${round}`;
}

/** 将基线 `B` 或各轮快照 `Si` 锚定到独立协作引用，防 `CheckpointService.prune()` 误 GC。 */
export async function anchorCollaborationSnapshotRef(
  o: AnchorCollaborationRefOptions,
): Promise<{ readonly refName: string; readonly commitOid: string }> {
  const refName = buildCollaborationRefName(o.runId, o.round);
  const commitOid = await anchorTreeRef({
    ...o,
    refName,
    message: o.message ?? `collaboration ${o.runId} round ${o.round}`,
    parentCommitOids: o.parentCommitOid ? [o.parentCommitOid] : undefined,
    baseEnv: { ...o.baseEnv, ...NON_INTERACTIVE_ENV },
  });
  return { refName, commitOid };
}

/** 批量删除指定 `runId` 下的全部 `refs/kpbl/collaborations/<safeRunId>/*` 防 GC 引用（幂等）。 */
export async function cleanupCollaborationSnapshotRefs(
  options: CleanupCollaborationRefsOptions,
): Promise<{ readonly deletedRefs: readonly string[] }> {
  const { sideGitDir, runId } = options;
  const prefix = `${COLLABORATION_REF_PREFIX}/${toSafeRefSegment(runId)}/`;
  const gd = ['--git-dir', sideGitDir];
  const res = await runReadOnlyCollaborationGit({
    ...options,
    cwd: sideGitDir,
    args: [...gd, 'for-each-ref', '--format=%(refname)', prefix],
  });
  const refs = res.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
  if (refs.length === 0) return { deletedRefs: [] };
  await runReadOnlyCollaborationGit({
    ...options,
    cwd: sideGitDir,
    args: [...gd, 'update-ref', '--stdin', '-z'],
    input: Buffer.from(refs.map((r) => `delete ${r}\0\0`).join(''), 'utf8'),
  });
  return { deletedRefs: refs };
}

/** 使用 Shadow Git 侧挂仓捕获工作区实时树快照，复用 `checkpoint/repo.ts` 零污染临时索引与三层预算。 */
export async function captureCollaborationSnapshot(
  options: CaptureCollaborationSnapshotOptions,
): Promise<CapturedTreeSnapshot & { readonly hostRepo?: HostGitRepoInfo }> {
  const baseEnv = { ...options.baseEnv, ...NON_INTERACTIVE_ENV };
  const { hostRepo } = await ensureSideRepo({ ...options, baseEnv });
  const cap = await captureWorkingTree({
    ...options,
    hostRepo,
    persistIndex: options.persistIndex ?? false,
    baseEnv,
  });
  return { ...cap, hostRepo };
}

/** 解析指定提交的父树与当前树 OID，供 `target.kind === 'commit'` 复用快照审查包流水线。 */
export async function resolveCommitTrees(
  options: GitCtx & {
    readonly sideGitDir: string;
    readonly commitSha: string;
    readonly parentSha?: string;
  },
): Promise<{ readonly baselineTree: string; readonly snapshotTree: string }> {
  const { sideGitDir, commitSha, parentSha } = options;
  const gd = ['--git-dir', sideGitDir];
  const snap = await runReadOnlyCollaborationGit({
    ...options,
    cwd: sideGitDir,
    args: [...gd, 'rev-parse', '--verify', `${commitSha}^{tree}`],
  });
  const parentExpr = parentSha ? `${parentSha}^{tree}` : `${commitSha}^^{tree}`;
  const parent = await runReadOnlyCollaborationGit({
    ...options,
    cwd: sideGitDir,
    args: [...gd, 'rev-parse', '--verify', parentExpr],
    allowedExitCodes: [0, 128],
  });
  return {
    baselineTree:
      parent.exitCode === 0 ? parent.stdout.toString('utf8').trim() : GIT_EMPTY_TREE_OID,
    snapshotTree: snap.stdout.toString('utf8').trim(),
  };
}

/** 解析启动目标对应的基线树 `B` 与首轮快照 `S1`，校验零变更并锚定防 GC 引用。 */
export async function prepareInitialCollaborationSnapshots(
  runId: string,
  input: T.StartCollaborationRunInput,
  captureLiveTree: T.LiveTreeCapturer,
) {
  const { sideGitDir, projectRoot, executionRoot, target } = input;
  if (target.kind === 'reply_advisory')
    return { skipped: [] as readonly string[], refs: [] as string[] };
  let baselineTree: string | undefined;
  let snapshotTree: string | undefined;
  let skipped: readonly string[] = [];

  const ensure = () =>
    ensureSideRepo({
      sideGitDir: sideGitDir!,
      executionRoot: executionRoot!,
      projectRoot: projectRoot ?? executionRoot!,
      baseEnv: NON_INTERACTIVE_ENV,
    });
  if (target.kind === 'commit') {
    if (!sideGitDir)
      throw new CollaborationError('COLLABORATION_INVALID_INPUT', 'sideGitDir required');
    if (executionRoot) await ensure();
    ({ baselineTree, snapshotTree } = await resolveCommitTrees({
      sideGitDir,
      commitSha: target.commitSha,
      parentSha: target.parentSha,
    }));
  } else {
    ({ baselineTree, snapshotTree } = target);
    skipped = target.skippedUntrackedFiles ?? [];
    if (!baselineTree && sideGitDir && executionRoot) {
      await ensure();
      const res = await runReadOnlyCollaborationGit({
        cwd: executionRoot,
        args: ['rev-parse', '--verify', 'HEAD^{tree}'],
        allowedExitCodes: [0, 128],
      });
      baselineTree = res.exitCode === 0 ? res.stdout.toString('utf8').trim() : GIT_EMPTY_TREE_OID;
    }
    if (!snapshotTree && sideGitDir && projectRoot && executionRoot) {
      const live = await captureLiveTree({
        projectRoot,
        executionRoot,
        sideGitDir,
        persistIndex: true,
      });
      snapshotTree = live.treeOid;
      skipped = live.skippedUntrackedFiles;
    }
  }
  if (baselineTree && snapshotTree && baselineTree === snapshotTree) {
    throw new CollaborationError('COLLABORATION_ZERO_CHANGES', 'No code changes to review');
  }
  const refs: string[] = [];
  if (sideGitDir && baselineTree && snapshotTree) {
    const b = await anchorCollaborationSnapshotRef({
      sideGitDir,
      runId,
      round: 0,
      treeOid: baselineTree,
    });
    const s = await anchorCollaborationSnapshotRef({
      sideGitDir,
      runId,
      round: 1,
      treeOid: snapshotTree,
      parentCommitOid: b.commitOid,
    });
    refs.push(b.refName, s.refName);
  }
  return { baselineTree, snapshotTree, skipped, refs };
}

/** 判定文件内容是否为 Git LFS v1 指针文本（严格要求 `< 1024 B` 且匹配 `spec/v1` 字段）。 */
export function isGitLfsPointer(content: Buffer | string): boolean {
  const bytes = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.length;
  if (bytes === 0 || bytes >= MAX_LFS_POINTER_BYTES) return false;
  const text = typeof content === 'string' ? content : content.toString('utf8');
  return LFS_VERSION_RE.test(text) && LFS_OID_RE.test(text) && LFS_SIZE_RE.test(text);
}

/** 判定符号链接目标是否逃逸出工作区根目录（绝对路径、Windows 盘符或向上越界 `..`）。 */
export function isEscapingSymlinkTarget(entryPosixPath: string, rawTarget: string): boolean {
  const target = rawTarget.trim();
  if (!target) return false;
  if (/^(?:[\\/]|[A-Za-z]:[\\/])/.test(target)) return true;
  const dir = path.posix.dirname(entryPosixPath.replaceAll('\\', '/'));
  const rel = target.replaceAll('\\', '/');
  const norm = path.posix.normalize(dir === '.' ? rel : `${dir}/${rel}`);
  return norm === '..' || norm.startsWith('../');
}

const isBinaryBuffer = (buf: Buffer): boolean => buf.subarray(0, 8192).includes(0);

async function readDiffEntries(sideGitDir: string, start: string, end: string, ctx: GitCtx) {
  if (start === end) return { entries: [] as RawDiffEntry[], binaryPaths: new Set<string>() };
  const gd = ['--git-dir', sideGitDir];
  const [rawRes, statRes] = await Promise.all([
    runReadOnlyCollaborationGit({
      ...ctx,
      cwd: sideGitDir,
      args: [...gd, 'diff-tree', '-r', '-z', '--no-renames', '--raw', start, end],
    }),
    runReadOnlyCollaborationGit({
      ...ctx,
      cwd: sideGitDir,
      args: [...gd, 'diff', '--no-renames', '--numstat', '-z', start, end],
    }),
  ]);
  const tokens = splitNulStrings(rawRes.stdout);
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i];
    const fp = tokens[i + 1];
    if (!meta?.startsWith(':') || !fp) continue;
    const p = meta.slice(1).split(' ');
    if (p.length >= 5)
      entries.push({ oldMode: p[0]!, newMode: p[1]!, newOid: p[3]!, status: p[4]!, path: fp });
  }
  const binaryPaths = new Set<string>();
  for (const tok of splitNulStrings(statRes.stdout)) {
    const a = tok.indexOf('\t');
    const b = tok.indexOf('\t', a + 1);
    const fp = b >= 0 ? tok.slice(b + 1) : '';
    if (a >= 0 && fp && (tok.slice(0, a) === '-' || tok.slice(a + 1, b) === '-'))
      binaryPaths.add(fp);
  }
  return { entries, binaryPaths };
}

async function readSideBlob(sideGitDir: string, oid: string, maxBytes: number, ctx: GitCtx) {
  const res = await runReadOnlyCollaborationGit({
    ...ctx,
    cwd: sideGitDir,
    args: ['--git-dir', sideGitDir, 'cat-file', 'blob', oid],
    maxStdoutBytes: maxBytes + 4,
  });
  return { buffer: res.stdout, truncated: res.stdoutTruncated };
}

async function generateBoundedDiff(
  sideGitDir: string,
  start: string,
  end: string,
  paths: readonly string[],
  maxBytes: number,
  ctx: GitCtx,
) {
  if (start === end || paths.length === 0) return { text: '', truncated: false };
  const flags = [
    '--no-renames',
    '--no-ext-diff',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
  ];
  const res = await runReadOnlyCollaborationGit({
    ...ctx,
    cwd: sideGitDir,
    args: [
      '--literal-pathspecs',
      '--git-dir',
      sideGitDir,
      'diff',
      ...flags,
      start,
      end,
      '--',
      ...paths,
    ],
    envOverrides: { GIT_LITERAL_PATHSPECS: '1' },
    maxStdoutBytes: maxBytes + 4,
  });
  const sliced = truncateUtf8Safe(res.stdout, maxBytes);
  return { text: sliced.text, truncated: res.stdoutTruncated || sliced.truncated };
}

function redactMeta(
  redact: (v: string) => string,
  checks?: readonly T.CollaborationCheckResult[],
  findings?: readonly T.CollaborationFinding[],
) {
  return {
    checks: (checks ?? []).map((c) =>
      c.summary !== undefined ? { ...c, summary: redact(c.summary) } : c,
    ),
    openFindings: (findings ?? []).map((f) => ({
      ...f,
      title: redact(f.title),
      body: redact(f.body),
      evidence: redact(f.evidence),
      ...(f.suggestion !== undefined ? { suggestion: redact(f.suggestion) } : {}),
      ...(f.userNote !== undefined ? { userNote: redact(f.userNote) } : {}),
    })),
  };
}

/**
 * 构建基于侧挂快照树 `B -> Si`（及可选 `Si-1 -> Si` 增量）的脱敏审查包。
 *
 * 源码上下文经 `git cat-file blob` 从侧挂裸仓读取，绝不触碰实时磁盘；
 * 子模块 `160000`、二进制、LFS 指针、越界符号链接、敏感路径与超预算截断一律计入 `coverageGaps`。
 */
export async function buildReviewPackage(
  options: BuildReviewPackageOptions,
): Promise<T.CollaborationReviewPackage> {
  const { sideGitDir, baselineTree, snapshotTree, previousSnapshotTree } = options;
  const ctx: GitCtx = {
    baseEnv: options.baseEnv,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  };
  const redact = (v: string) => redactText(v, options.knownSecrets ?? []);
  const maxCum = options.maxCumulativePatchBytes ?? DEFAULT_MAX_CUMULATIVE_PATCH_BYTES;
  const maxInc = options.maxIncrementalPatchBytes ?? DEFAULT_MAX_INCREMENTAL_PATCH_BYTES;
  const maxCtx = options.maxSourceContextBytes ?? DEFAULT_MAX_SOURCE_CONTEXT_BYTES;
  const maxSingle = options.maxSingleFileContextBytes ?? DEFAULT_MAX_SINGLE_FILE_CONTEXT_BYTES;

  const gaps: T.CollaborationCoverageGap[] = [];
  const gap = (kind: T.CollaborationCoverageGapKind, p: string, reason: string) =>
    gaps.push({ kind, path: p, reason });
  for (const s of options.skippedUntrackedFiles ?? [])
    gap('skipped_untracked', s, 'Skipped by untracked snapshot budget');

  const { entries, binaryPaths } = await readDiffEntries(
    sideGitDir,
    baselineTree,
    snapshotTree,
    ctx,
  );
  const safeEntries: RawDiffEntry[] = [];
  const blobs = new Map<string, { readonly buffer: Buffer; readonly truncated: boolean }>();

  for (const e of entries) {
    const norm = e.path.replaceAll('\\', '/').replace(/^\.\//, '');
    if (e.oldMode === '160000' || e.newMode === '160000')
      gap('submodule_gitlink', e.path, 'Submodule gitlink (160000)');
    else if (SENSITIVE_RE.test(norm))
      gap('excluded_or_sensitive', e.path, 'Sensitive or excluded path');
    else if (binaryPaths.has(e.path)) gap('binary_file', e.path, 'Binary file omitted');
    else if (e.newMode === '120000' && e.status !== 'D') {
      const link = await readSideBlob(sideGitDir, e.newOid, 4096, ctx);
      if (isEscapingSymlinkTarget(e.path, link.buffer.toString('utf8')))
        gap('symlink_rejected', e.path, 'Escaping symlink');
      else safeEntries.push(e);
    } else if (e.status !== 'D') {
      const blob = await readSideBlob(sideGitDir, e.newOid, maxSingle, ctx);
      if (isBinaryBuffer(blob.buffer)) gap('binary_file', e.path, 'Binary NUL bytes');
      else if (!blob.truncated && isGitLfsPointer(blob.buffer))
        gap('lfs_pointer', e.path, 'Git LFS pointer');
      else {
        blobs.set(e.path, blob);
        safeEntries.push(e);
      }
    } else safeEntries.push(e);
  }

  const safePaths = safeEntries.map((e) => e.path);
  const cum = await generateBoundedDiff(
    sideGitDir,
    baselineTree,
    snapshotTree,
    safePaths,
    maxCum,
    ctx,
  );
  if (cum.truncated) gap('truncated_budget', '<cumulative_patch>', `Exceeded ${maxCum}B`);

  let incrementalPatch: string | undefined;
  if (
    previousSnapshotTree &&
    previousSnapshotTree !== baselineTree &&
    previousSnapshotTree !== snapshotTree
  ) {
    const inc = await generateBoundedDiff(
      sideGitDir,
      previousSnapshotTree,
      snapshotTree,
      safePaths,
      maxInc,
      ctx,
    );
    if (inc.truncated) gap('truncated_budget', '<incremental_patch>', `Exceeded ${maxInc}B`);
    incrementalPatch = redact(inc.text);
  }

  const sourceContexts: T.ReviewPackageSourceContext[] = [];
  let usedBytes = 0;
  for (const e of safeEntries) {
    const blob = e.status !== 'D' && e.newMode !== '120000' ? blobs.get(e.path) : undefined;
    if (!blob) continue;
    const rem = maxCtx - usedBytes;
    if (rem <= 0) {
      gap('truncated_budget', e.path, `Context budget (${maxCtx}B) exhausted`);
      continue;
    }
    const budget = Math.min(maxSingle, rem);
    const sliced = truncateUtf8Safe(blob.buffer, budget);
    const truncated = blob.truncated || sliced.truncated;
    if (truncated) gap('truncated_budget', e.path, `Context truncated to ${budget}B`);
    usedBytes += sliced.byteLength;
    sourceContexts.push({ path: e.path, content: redact(sliced.text), truncated });
  }

  return {
    kind: 'git_snapshot',
    baselineTree,
    snapshotTree,
    ...(previousSnapshotTree ? { previousSnapshotTree } : {}),
    changedPaths: safePaths,
    cumulativePatch: redact(cum.text),
    ...(incrementalPatch !== undefined ? { incrementalPatch } : {}),
    sourceContexts,
    coverage: gaps.length === 0 ? 'complete' : 'partial',
    coverageGaps: gaps,
    taskSummary: redact(options.taskSummary),
    ...redactMeta(redact, options.checks, options.openFindings),
  };
}

/** 构建无 Git 方案评审（`reply_advisory`）的脱敏审查包。 */
export function buildAdvisoryReviewPackage(
  options: BuildAdvisoryReviewPackageOptions,
): T.CollaborationReviewPackage {
  const redact = (v: string) => redactText(v, options.knownSecrets ?? []);
  return {
    kind: 'reply_advisory',
    changedPaths: [],
    cumulativePatch: '',
    sourceContexts: [],
    coverage: 'complete',
    coverageGaps: [],
    taskSummary: redact(options.taskSummary),
    advisoryReplyText: redact(options.replyText),
    ...redactMeta(redact, options.checks, options.openFindings),
  };
}

/** 将脱敏审查包渲染为供独立受限审查者消费的只读提示词，强约束仅输出单个合法 JSON 报告对象。 */
export function renderReviewPackagePrompt(
  pkg: T.CollaborationReviewPackage,
  round: number,
): string {
  const out = [
    REVIEW_DATA_HEADER,
    `Independent restricted review #${round}. Output ONLY one JSON object: {"verdict","coverage","coverageGaps","summary","findings","checks"}.`,
    `## Task\n${pkg.taskSummary}`,
    pkg.kind === 'reply_advisory'
      ? `## Advisory Reply\n${pkg.advisoryReplyText ?? ''}`
      : `## Cumulative Diff (B -> Si)\n${pkg.cumulativePatch || '(empty)'}`,
  ];
  if (pkg.incrementalPatch !== undefined)
    out.push(`## Incremental Diff (Si-1 -> Si)\n${pkg.incrementalPatch || '(empty)'}`);
  if (pkg.sourceContexts.length > 0) {
    const body = pkg.sourceContexts
      .map((c) => `### ${c.path}${c.truncated ? ' (truncated)' : ''}\n${c.content}`)
      .join('\n\n');
    out.push(`## Snapshot Source Context\n${body}`);
  }
  if (pkg.coverageGaps.length > 0)
    out.push(`## Coverage Gaps\n${JSON.stringify(pkg.coverageGaps)}`);
  if (pkg.checks.length > 0) out.push(`## Check Evidence\n${JSON.stringify(pkg.checks)}`);
  if (pkg.openFindings.length > 0)
    out.push(`## Prior Findings\n${JSON.stringify(pkg.openFindings)}`);
  return out.join('\n\n');
}
