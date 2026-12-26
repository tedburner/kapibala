import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toNativePhysicalPath } from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { CheckpointService, toSafeRefSegment } from '../src/host/checkpoint/index.js';
import { ensureSideRepo } from '../src/host/checkpoint/repo.js';
import {
  type CollaborationAgentRef,
  CollaborationError,
  CollaborationReviewLedger,
  type CollaborationReviewReport,
  CollaborationReviewService,
  type CollaborationUpdateEvent,
  anchorCollaborationSnapshotRef,
  applyMainAgentFindingUpdates,
  applyUserFindingDispositions,
  buildReviewPackage,
  captureCollaborationSnapshot,
  cleanupCollaborationSnapshotRefs,
  computeFindingFingerprint,
  parseReviewReport,
  prepareInitialCollaborationSnapshots,
  reconcileFindingsAcrossRounds,
  renderReviewPackagePrompt,
  runReadOnlyCollaborationGit,
} from '../src/host/collaboration/index.js';
import { createInitialCollaborationRun } from '../src/host/collaboration/review-types.js';

const tempDirs: string[] = [];

const EXECUTOR: CollaborationAgentRef = { kind: 'native', id: 'gpt-5', label: 'GPT-5' };
const REVIEWER: CollaborationAgentRef = {
  kind: 'external',
  id: 'claude-sonnet',
  label: 'Claude Sonnet',
};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return toNativePhysicalPath(dir);
}

function gitIn(cwd: string, args: readonly string[]): string {
  const fullArgs =
    process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : [...args];
  return execFileSync('git', fullArgs, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function initGitRepo(): string {
  const repo = makeTempDir('kpbl-collab-repo-');
  gitIn(repo, ['init', '-b', 'main']);
  gitIn(repo, ['config', 'core.autocrlf', 'false']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'base.ts'), 'export const base = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'dirty-staged.ts'), 'export const s = 0;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'dirty-unstaged.ts'), 'export const u = 0;\n', 'utf8');
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-m', 'init']);
  return repo;
}

async function listCollabRefs(sideGitDir: string, runId: string): Promise<string[]> {
  const res = await runReadOnlyCollaborationGit({
    cwd: sideGitDir,
    args: [
      '--git-dir',
      sideGitDir,
      'for-each-ref',
      '--format=%(refname)',
      `refs/kpbl/collaborations/${toSafeRefSegment(runId)}/`,
    ],
  });
  return res.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function makeJsonReport(overrides: Partial<CollaborationReviewReport> = {}): string {
  return JSON.stringify({
    verdict: 'approved',
    coverage: 'complete',
    coverageGaps: [],
    summary: 'All checks look good.',
    findings: [],
    checks: [{ name: 'typecheck', status: 'passed', exitCode: 0 }],
    ...overrides,
  });
}

function makeBlockerFinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    severity: 'blocker',
    confidenceScore: 0.92,
    path: 'src/feature.ts',
    side: 'new',
    lineRange: { start: 2, end: 4 },
    category: 'security',
    title: 'Missing input validation',
    body: 'User input is passed directly without validation.',
    evidence: 'const out = eval(input);',
    suggestion: 'Validate and sanitize input before processing.',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('review-package: real Git repo net-delta snapshot, coverageGaps, redaction & ref anchoring', () => {
  it('computes net-delta B->S1 excluding pre-existing dirty files, S1->S2 incremental diff, and reads context from side repo (no live disk drift)', async () => {
    const repo = initGitRepo();
    const homeDir = makeTempDir('kpbl-collab-home-');
    const sideGitDir = path.join(homeDir, 'side.git');

    // Pre-existing user dirty changes BEFORE baseline B: one staged, one unstaged.
    fs.writeFileSync(path.join(repo, 'src', 'dirty-staged.ts'), 'export const s = 999;\n', 'utf8');
    gitIn(repo, ['add', 'src/dirty-staged.ts']);
    fs.writeFileSync(
      path.join(repo, 'src', 'dirty-unstaged.ts'),
      'export const u = 888;\n',
      'utf8',
    );

    // Capture baseline B (includes pre-existing dirty workspace).
    const baseSnap = await captureCollaborationSnapshot({
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      homeDir,
    });

    // Agent makes turn changes in src/feature.ts (including a secret to verify redaction).
    const fakeSecret = ['sk', 'ant', 'api03', 'A'.repeat(52)].join('-');
    fs.writeFileSync(
      path.join(repo, 'src', 'feature.ts'),
      `export const token = "${fakeSecret}";\nexport const feature = 1;\n`,
      'utf8',
    );

    const s1 = await captureCollaborationSnapshot({
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      homeDir,
    });
    expect(s1.treeOid).not.toBe(baseSnap.treeOid);

    // Anchor B and S1 refs, then run CheckpointService.prune() to confirm refs survive GC.
    await anchorCollaborationSnapshotRef({
      sideGitDir,
      runId: 'run-net-delta',
      round: 0,
      treeOid: baseSnap.treeOid,
    });
    await anchorCollaborationSnapshotRef({
      sideGitDir,
      runId: 'run-net-delta',
      round: 1,
      treeOid: s1.treeOid,
    });
    const ckptService = new CheckpointService({ homeDir });
    await ckptService.prune({
      projectRoot: repo,
      executionRoot: repo,
      maxSessions: 0,
      maxBytes: 0,
    });
    expect(await listCollabRefs(sideGitDir, 'run-net-delta')).toHaveLength(2);

    // Mutate live disk AFTER S1 capture to verify review-package never reads live disk.
    fs.writeFileSync(
      path.join(repo, 'src', 'feature.ts'),
      'export const DRIFTED_ON_LIVE_DISK = true;\n',
      'utf8',
    );

    const pkg1 = await buildReviewPackage({
      sideGitDir,
      baselineTree: baseSnap.treeOid,
      snapshotTree: s1.treeOid,
      taskSummary: 'Add feature',
      knownSecrets: [fakeSecret],
    });

    // Pre-existing dirty files must NOT appear in B -> S1 net delta.
    expect(pkg1.changedPaths).toEqual(['src/feature.ts']);
    expect(pkg1.cumulativePatch).toContain('src/feature.ts');
    expect(pkg1.cumulativePatch).not.toContain('dirty-staged.ts');
    expect(pkg1.cumulativePatch).not.toContain('dirty-unstaged.ts');
    // Context must come from S1 side-repo blob, NOT live disk drift, and secrets must be redacted.
    expect(pkg1.sourceContexts).toHaveLength(1);
    expect(pkg1.sourceContexts[0]?.content).toContain('export const feature = 1;');
    expect(pkg1.sourceContexts[0]?.content).not.toContain('DRIFTED_ON_LIVE_DISK');
    expect(pkg1.sourceContexts[0]?.content).not.toContain(fakeSecret);
    expect(pkg1.cumulativePatch).not.toContain(fakeSecret);

    // Capture S2 and verify both cumulative B->S2 and incremental S1->S2 patches.
    fs.writeFileSync(
      path.join(repo, 'src', 'feature.ts'),
      'export const feature = 2;\nexport const fixed = true;\n',
      'utf8',
    );
    const s2 = await captureCollaborationSnapshot({
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      homeDir,
    });
    const pkg2 = await buildReviewPackage({
      sideGitDir,
      baselineTree: baseSnap.treeOid,
      previousSnapshotTree: s1.treeOid,
      snapshotTree: s2.treeOid,
      taskSummary: 'Fix feature',
    });
    expect(pkg2.incrementalPatch).toBeDefined();
    expect(pkg2.incrementalPatch).toContain('export const fixed = true;');
    expect(pkg2.cumulativePatch).toContain('export const feature = 2;');

    const prompt = renderReviewPackagePrompt(pkg2, 2);
    expect(prompt).toContain('Incremental Diff');
    expect(prompt).toContain('Cumulative Diff');

    // Cleanup refs and verify they are deleted.
    const removed = await cleanupCollaborationSnapshotRefs({ sideGitDir, runId: 'run-net-delta' });
    expect(removed.deletedRefs).toHaveLength(2);
    expect(await listCollabRefs(sideGitDir, 'run-net-delta')).toEqual([]);
  });

  it('detects coverageGaps: skippedUntracked, binary, LFS pointer, 160000 gitlink, sensitive path, escaping symlink & budget truncation', async () => {
    const repo = initGitRepo();
    const homeDir = makeTempDir('kpbl-collab-gaps-');
    const sideGitDir = path.join(homeDir, 'side.git');
    await ensureSideRepo({ sideGitDir, executionRoot: repo, projectRoot: repo });
    const baseSnap = await captureCollaborationSnapshot({
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      homeDir,
    });

    // 1. Binary file (contains NUL byte)
    fs.mkdirSync(path.join(repo, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'assets', 'icon.bin'), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    // 2. LFS pointer (<1024B matching spec/v1)
    fs.writeFileSync(
      path.join(repo, 'assets', 'weights.bin'),
      'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n',
      'utf8',
    );
    // 3. Large file to trigger diff/context budget truncation
    fs.writeFileSync(
      path.join(repo, 'src', 'big.ts'),
      `export const big = "${'x'.repeat(3000)}";\n`,
      'utf8',
    );

    const headCommit = gitIn(repo, ['rev-parse', 'HEAD']);
    const s1 = await captureCollaborationSnapshot({
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      homeDir,
    });

    // Build synthetic tree derived from s1.treeOid adding 160000 gitlink, 120000 escaping symlink, and .env.
    const tmpIndex = path.join(makeTempDir('kpbl-idx-'), 'index');
    const envWithIdx = {
      ...process.env,
      GIT_DIR: sideGitDir,
      GIT_INDEX_FILE: tmpIndex,
      GIT_TERMINAL_PROMPT: '0',
    };
    execFileSync('git', ['read-tree', s1.treeOid], { env: envWithIdx, windowsHide: true });
    const symlinkBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      input: '../../outside/secret.txt',
      encoding: 'utf8',
      env: envWithIdx,
      windowsHide: true,
    }).trim();
    execFileSync(
      'git',
      ['update-index', '--add', '--cacheinfo', `120000,${symlinkBlob},bad-link`],
      {
        env: envWithIdx,
        windowsHide: true,
      },
    );
    execFileSync(
      'git',
      ['update-index', '--add', '--cacheinfo', `160000,${headCommit},vendor/submod`],
      { env: envWithIdx, windowsHide: true },
    );
    const envBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      input: 'SECRET=12345\n',
      encoding: 'utf8',
      env: envWithIdx,
      windowsHide: true,
    }).trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${envBlob},.env`], {
      env: envWithIdx,
      windowsHide: true,
    });
    const syntheticTree = execFileSync('git', ['write-tree'], {
      encoding: 'utf8',
      env: envWithIdx,
      windowsHide: true,
    }).trim();

    const pkg = await buildReviewPackage({
      sideGitDir,
      baselineTree: baseSnap.treeOid,
      snapshotTree: syntheticTree,
      taskSummary: 'Check gaps',
      skippedUntrackedFiles: ['huge-untracked.dump'],
      maxCumulativePatchBytes: 200,
      maxSourceContextBytes: 200,
    });

    const kinds = new Set(pkg.coverageGaps.map((g) => g.kind));
    expect(pkg.coverage).toBe('partial');
    expect(kinds.has('skipped_untracked')).toBe(true);
    expect(kinds.has('binary_file')).toBe(true);
    expect(kinds.has('lfs_pointer')).toBe(true);
    expect(kinds.has('submodule_gitlink')).toBe(true);
    expect(kinds.has('excluded_or_sensitive')).toBe(true);
    expect(kinds.has('symlink_rejected')).toBe(true);
    expect(kinds.has('truncated_budget')).toBe(true);
    expect(pkg.cumulativePatch).not.toContain('SECRET=12345');
  });

  it('supports commit target snapshot preparation', async () => {
    const repo = initGitRepo();
    const homeDir = makeTempDir('kpbl-collab-commit-');
    const sideGitDir = path.join(homeDir, 'side.git');
    fs.writeFileSync(path.join(repo, 'src', 'committed.ts'), 'export const c = 1;\n', 'utf8');
    gitIn(repo, ['add', 'src/committed.ts']);
    gitIn(repo, ['commit', '-m', 'add committed']);
    const sha = gitIn(repo, ['rev-parse', 'HEAD']);

    const prepared = await prepareInitialCollaborationSnapshots(
      'run-commit',
      {
        projectKey: 'p-commit',
        sessionId: 's-commit',
        projectRoot: repo,
        executionRoot: repo,
        sideGitDir,
        executor: EXECUTOR,
        reviewer: REVIEWER,
        target: { kind: 'commit', commitSha: sha },
        taskSummary: 'Review commit',
      },
      (i) => captureCollaborationSnapshot({ ...i, homeDir }),
    );
    expect(prepared.baselineTree).toBeDefined();
    expect(prepared.snapshotTree).toBeDefined();
    expect(prepared.baselineTree).not.toBe(prepared.snapshotTree);

    const pkg = await buildReviewPackage({
      sideGitDir,
      baselineTree: prepared.baselineTree!,
      snapshotTree: prepared.snapshotTree!,
      taskSummary: 'Review commit',
    });
    expect(pkg.changedPaths).toEqual(['src/committed.ts']);
  });
});

describe('review-ledger: atomic persistence, cursor pagination & startup crash reconciliation', () => {
  it('persists run.json, ledger.jsonl intent/outcome pairs, paginated round-<n>.json, and reconciles dangling intents on startup without replaying fixes', async () => {
    const homeDir = makeTempDir('kpbl-ledger-home-');
    const ledger = new CollaborationReviewLedger({ homeDir });

    const created = createInitialCollaborationRun({
      runId: 'run-crash-1',
      input: {
        projectKey: 'proj-alpha',
        sessionId: 'sess-1',
        executor: EXECUTOR,
        reviewer: REVIEWER,
        target: { kind: 'uncommitted_changes' },
        taskSummary: 'Crash recovery test',
      },
      snapshotRefs: [],
      now: Date.now(),
    });
    ledger.saveRun(created);
    expect(ledger.readRun('proj-alpha', 'run-crash-1')?.version).toBe(1);

    // Save a round report with 3 findings and read via cursor pagination.
    const report: CollaborationReviewReport = {
      verdict: 'changes_requested',
      coverage: 'complete',
      coverageGaps: [],
      summary: '3 findings',
      findings: [1, 2, 3].map((n) => ({
        id: `f-${n}`,
        severity: 'medium',
        confidenceScore: 0.8,
        path: `src/f${n}.ts`,
        side: 'new',
        title: `Issue ${n}`,
        body: `Body ${n}`,
        evidence: `ev-${n}`,
        fingerprint: `fp-${n}`,
        disposition: 'open',
      })),
      checks: [],
    };
    const file = ledger.writeRoundReport('proj-alpha', 'run-crash-1', 1, report);
    expect(file).toBe('round-1.json');

    const page1 = ledger.readRoundReport('proj-alpha', 'run-crash-1', 1, { cursor: 0, limit: 2 });
    expect(page1?.findingsPage.map((f) => f.id)).toEqual(['f-1', 'f-2']);
    expect(page1?.nextCursor).toBe(2);
    expect(page1?.totalFindings).toBe(3);

    const page2 = ledger.readRoundReport('proj-alpha', 'run-crash-1', 1, { cursor: 2, limit: 2 });
    expect(page2?.findingsPage.map((f) => f.id)).toEqual(['f-3']);
    expect(page2?.nextCursor).toBeUndefined();

    // Simulate a crash mid-fix: write intent without outcome, and leave run in 'fixing' status.
    ledger.recordIntent({
      projectKey: 'proj-alpha',
      runId: 'run-crash-1',
      round: 1,
      phase: 'dispatch_fix',
      snapshotId: 'tree-abc',
    });
    ledger.commitTransition(created, {
      status: 'fixing',
      phase: 'dispatch_fix',
      currentRound: 1,
    });

    // Restart reconciliation must move run to awaiting_confirmation, never auto-replay fix.
    const res1 = ledger.reconcileOnStartup();
    expect(res1.reconciledRuns).toHaveLength(1);
    expect(res1.reconciledRuns[0]?.status).toBe('awaiting_confirmation');
    expect(res1.reconciledRuns[0]?.pendingAction).toBe('confirm_reconciled_step');

    const entries = ledger.readLedgerEntries('proj-alpha', 'run-crash-1');
    expect(entries.some((e) => e.entryType === 'intent' && e.phase === 'dispatch_fix')).toBe(true);
    expect(
      entries.some(
        (e) => e.entryType === 'outcome' && e.outcomeStatus === 'reconciled_awaiting_confirmation',
      ),
    ).toBe(true);

    // Second reconcileOnStartup is idempotent.
    const res2 = ledger.reconcileOnStartup();
    expect(res2.reconciledRuns).toEqual([]);
  });
});

describe('review-parser: anti-fake-green parsing, cross-round fingerprinting & disposition transitions', () => {
  it('parses strict JSON and markdown-fenced JSON containing braces inside strings', () => {
    const fenced = [
      'Here is my review:',
      '```json',
      makeJsonReport({
        verdict: 'changes_requested',
        findings: [makeBlockerFinding({ evidence: 'if (x) { return "{ok}"; }' }) as never],
      }),
      '```',
      'End of report.',
    ].join('\n');

    const res = parseReviewReport(fenced, { round: 1 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.verdict).toBe('changes_requested');
      expect(res.report.findings).toHaveLength(1);
      expect(res.report.findings[0]?.disposition).toBe('open');
    }
  });

  it('rejects truncated or schema-invalid output without ever degrading to empty-finding approval', () => {
    const secret = ['sk', 'ant', 'api03', 'B'.repeat(52)].join('-');
    const unclosed = `\`\`\`json\n{"verdict":"approved","summary":"leaked ${secret}`;
    const r1 = parseReviewReport(unclosed, { knownSecrets: [secret] });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.reason).toBe('truncated');
      expect(r1.rawRedacted).not.toContain(secret);
    }

    const badSchema = JSON.stringify({
      verdict: 'lgtm',
      coverage: 'complete',
      summary: 'ok',
      findings: [],
    });
    const r2 = parseReviewReport(badSchema);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('report_invalid');

    const proseOnly = 'Looks great to me, no issues found!';
    const r3 = parseReviewReport(proseOnly);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe('report_invalid');
  });

  it('matches findings across rounds despite line shift, enforces main-agent disposition boundaries, and detects blocking disagreement', () => {
    const fp1 = computeFindingFingerprint({
      path: './src\\feature.ts',
      category: 'Security',
      evidence: 'const out =   eval(input);',
    });
    const fp2 = computeFindingFingerprint({
      path: 'src/feature.ts',
      category: 'security',
      evidence: 'const out = eval(input);',
    });
    expect(fp1).toBe(fp2);

    const parsed1 = parseReviewReport(
      makeJsonReport({
        verdict: 'changes_requested',
        findings: [
          makeBlockerFinding({ id: 'f-fix', evidence: 'eval(a)' }) as never,
          makeBlockerFinding({
            id: 'f-reject',
            evidence: 'eval(b)',
            title: 'Second blocker',
          }) as never,
        ],
      }),
      { round: 1 },
    );
    expect(parsed1.ok).toBe(true);
    if (!parsed1.ok) return;

    // Main agent cannot set verified or dismissed_by_user directly.
    expect(() =>
      applyMainAgentFindingUpdates(parsed1.report.findings, [
        { findingId: 'f-fix', disposition: 'verified' as never },
      ]),
    ).toThrow(CollaborationError);

    const afterMain = applyMainAgentFindingUpdates(parsed1.report.findings, [
      { findingId: 'f-fix', disposition: 'fixed_claimed' },
      { findingId: 'f-reject', disposition: 'rejected' },
    ]);

    // Round 2 independent review: f-fix is gone -> verified; f-reject still reported at shifted line -> disputed blocker!
    const parsed2 = parseReviewReport(
      makeJsonReport({
        verdict: 'changes_requested',
        findings: [
          makeBlockerFinding({
            id: 'r2-new-id',
            lineRange: { start: 20, end: 25 },
            evidence: 'eval(b)',
            title: 'Second blocker',
          }) as never,
        ],
      }),
      { round: 2 },
    );
    expect(parsed2.ok).toBe(true);
    if (!parsed2.ok) return;

    const recon = reconcileFindingsAcrossRounds(afterMain, parsed2.report.findings, 2);
    const fixedItem = recon.mergedFindings.find((f) => f.id === 'f-fix');
    const rejectedItem = recon.mergedFindings.find((f) => f.id === 'f-reject');
    expect(fixedItem?.disposition).toBe('verified');
    expect(recon.newlyVerifiedIds).toEqual(['f-fix']);
    expect(rejectedItem?.disputed).toBe(true);
    expect(rejectedItem?.lineRange).toEqual({ start: 20, end: 25 });
    expect(recon.hasBlockingDisagreement).toBe(true);
  });
});

describe('review-runner (CollaborationReviewService): full state machine branches', () => {
  function createHarness() {
    const homeDir = makeTempDir('kpbl-svc-home-');
    const sideGitDir = path.join(homeDir, 'side.git');
    const events: CollaborationUpdateEvent[] = [];
    const ledger = new CollaborationReviewLedger({ homeDir });
    return { homeDir, sideGitDir, events, ledger };
  }

  it('approves immediately on round 1 and cleans up collaboration snapshot refs', async () => {
    const repo = initGitRepo();
    const { homeDir, sideGitDir, events, ledger } = createHarness();
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const ok = true;\n', 'utf8');

    const service = new CollaborationReviewService({
      homeDir,
      ledger,
      onUpdate: (e) => events.push(e),
      runReviewer: async () => ({
        status: 'completed',
        rawOutput: makeJsonReport({ verdict: 'approved' }),
      }),
    });

    const run = await service.startRun({
      projectKey: 'p1',
      sessionId: 's1',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      target: { kind: 'uncommitted_changes' },
      taskSummary: 'Approve immediately',
      autoFix: true,
    });

    expect(run.status).toBe('approved');
    expect(run.validRoundsCompleted).toBe(1);
    expect(events.at(-1)?.status).toBe('approved');
    expect(await listCollabRefs(sideGitDir, run.runId)).toEqual([]);
  });

  it('enforces bounded 3-round loop (3 reviews, 2 fixes; round 3 is final verification only)', async () => {
    const repo = initGitRepo();
    const { homeDir, sideGitDir, ledger } = createHarness();
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const v = 1;\n', 'utf8');

    let reviewCalls = 0;
    let fixCalls = 0;
    const service = new CollaborationReviewService({
      homeDir,
      ledger,
      runReviewer: async (req) => {
        reviewCalls += 1;
        expect(req.round).toBe(reviewCalls);
        return {
          status: 'completed',
          rawOutput: makeJsonReport({
            verdict: 'changes_requested',
            findings: [makeBlockerFinding({ evidence: `issue-v${reviewCalls}` }) as never],
          }),
        };
      },
      dispatchFix: async (req) => {
        fixCalls += 1;
        fs.writeFileSync(
          path.join(repo, 'src', 'feature.ts'),
          `export const v = ${fixCalls + 1};\n`,
          'utf8',
        );
        return {
          status: 'completed',
          findingUpdates: req.selectedFindings.map((f) => ({
            findingId: f.id,
            disposition: 'fixed_claimed',
          })),
        };
      },
    });

    const run = await service.startRun({
      projectKey: 'p2',
      sessionId: 's2',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      maxRounds: 99,
      autoFix: true,
      target: { kind: 'uncommitted_changes' },
      taskSummary: '3-round bounded loop',
    });

    expect(run.maxRounds).toBe(3);
    expect(reviewCalls).toBe(3);
    expect(fixCalls).toBe(2);
    expect(run.validRoundsCompleted).toBe(3);
    expect(run.status).toBe('completed_with_findings');
  });

  it('does not consume validRoundsCompleted on invalid/truncated/sandbox_violation and retries same round', async () => {
    const repo = initGitRepo();
    const { homeDir, sideGitDir, ledger } = createHarness();
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const x = 1;\n', 'utf8');

    let attempt = 0;
    const service = new CollaborationReviewService({
      homeDir,
      ledger,
      runReviewer: async () => {
        attempt += 1;
        if (attempt === 1) return { status: 'completed', rawOutput: 'not valid json at all' };
        if (attempt === 2) return { status: 'sandbox_violation', reason: 'write denied' };
        return { status: 'completed', rawOutput: makeJsonReport({ verdict: 'approved' }) };
      },
    });

    const r1 = await service.startRun({
      projectKey: 'p3',
      sessionId: 's3',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      target: { kind: 'uncommitted_changes' },
      taskSummary: 'Retry invalid round',
      autoFix: true,
    });
    expect(r1.status).toBe('report_invalid');
    expect(r1.validRoundsCompleted).toBe(0);
    expect(r1.pendingAction).toBe('retry_or_abort_round');

    const r2 = await service.resumeRun({
      projectKey: 'p3',
      runId: r1.runId,
      action: 'retry_invalid_round',
      expectedVersion: r1.version,
    });
    expect(r2.status).toBe('review_failed');
    expect(r2.validRoundsCompleted).toBe(0);

    const r3 = await service.resumeRun({
      projectKey: 'p3',
      runId: r1.runId,
      action: 'retry_invalid_round',
      expectedVersion: r2.version,
    });
    expect(r3.status).toBe('approved');
    expect(r3.validRoundsCompleted).toBe(1);
  });

  it('detects snapshot_stale before fix dispatch and supports both send_fix_on_latest_tree and re_review_latest_tree', async () => {
    const repo = initGitRepo();
    const { homeDir, sideGitDir, ledger } = createHarness();
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const a = 1;\n', 'utf8');

    let fixCalls = 0;
    let reviewCalls = 0;
    const service = new CollaborationReviewService({
      homeDir,
      ledger,
      runReviewer: async () => {
        reviewCalls += 1;
        if (reviewCalls === 1) {
          return {
            status: 'completed',
            rawOutput: makeJsonReport({
              verdict: 'changes_requested',
              findings: [makeBlockerFinding() as never],
            }),
          };
        }
        return { status: 'completed', rawOutput: makeJsonReport({ verdict: 'approved' }) };
      },
      dispatchFix: async () => {
        fixCalls += 1;
        fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const a = 3;\n', 'utf8');
        return { status: 'completed', findingUpdates: [] };
      },
    });

    const paused = await service.startRun({
      projectKey: 'p4',
      sessionId: 's4',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      autoFix: false,
      target: { kind: 'uncommitted_changes' },
      taskSummary: 'Stale test A',
    });
    expect(paused.status).toBe('awaiting_fix_confirmation');

    // User edits workspace while waiting -> snapshot becomes stale!
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const a = 2;\n', 'utf8');

    const stale = await service.resumeRun({
      projectKey: 'p4',
      runId: paused.runId,
      action: 'send_fix',
      expectedVersion: paused.version,
    });
    expect(stale.status).toBe('snapshot_stale');
    expect(fixCalls).toBe(0);

    // Path A: send_fix_on_latest_tree refreshes snapshot and dispatches fix -> round 2 approves.
    const recoveredA = await service.resumeRun({
      projectKey: 'p4',
      runId: paused.runId,
      action: 'send_fix_on_latest_tree',
      expectedVersion: stale.version,
    });
    expect(fixCalls).toBe(1);
    expect(recoveredA.status).toBe('approved');

    // Path B: test re_review_latest_tree on a second run.
    reviewCalls = 0;
    fixCalls = 0;
    const paused2 = await service.startRun({
      projectKey: 'p4',
      sessionId: 's4b',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      autoFix: false,
      target: { kind: 'uncommitted_changes' },
      taskSummary: 'Stale test B',
    });
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const a = 4;\n', 'utf8');
    const stale2 = await service.resumeRun({
      projectKey: 'p4',
      runId: paused2.runId,
      action: 'send_fix',
      expectedVersion: paused2.version,
    });
    expect(stale2.status).toBe('snapshot_stale');

    const recoveredB = await service.resumeRun({
      projectKey: 'p4',
      runId: paused2.runId,
      action: 're_review_latest_tree',
      expectedVersion: stale2.version,
    });
    expect(fixCalls).toBe(0);
    expect(reviewCalls).toBe(2);
    expect(recoveredB.status).toBe('approved');
  });

  it('supports updateFindingDispositions, optimistic lock conflict detection, and idempotent cancel dropping late reviewer results', async () => {
    const repo = initGitRepo();
    const { homeDir, sideGitDir, ledger } = createHarness();
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const z = 1;\n', 'utf8');

    let resolveLateReview: ((val: { status: 'completed'; rawOutput: string }) => void) | undefined;
    let callCount = 0;
    const service = new CollaborationReviewService({
      homeDir,
      ledger,
      runReviewer: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            status: 'completed',
            rawOutput: makeJsonReport({
              verdict: 'changes_requested',
              findings: [makeBlockerFinding({ id: 'f-user-1' }) as never],
            }),
          };
        }
        return await new Promise((resolve) => {
          resolveLateReview = resolve;
        });
      },
    });

    const paused = await service.startRun({
      projectKey: 'p5',
      sessionId: 's5',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      autoFix: false,
      target: { kind: 'uncommitted_changes' },
      taskSummary: 'Dispositions & cancel',
    });

    // Wrong expectedVersion must throw COLLABORATION_VERSION_CONFLICT.
    await expect(
      service.updateFindingDispositions({
        projectKey: 'p5',
        runId: paused.runId,
        expectedVersion: paused.version + 99,
        updates: [{ findingId: 'f-user-1', action: 'dismiss' }],
      }),
    ).rejects.toMatchObject({ code: 'COLLABORATION_VERSION_CONFLICT' });

    const updated = await service.updateFindingDispositions({
      projectKey: 'p5',
      runId: paused.runId,
      expectedVersion: paused.version,
      updates: [{ findingId: 'f-user-1', action: 'dismiss', userNote: 'False positive' }],
    });
    expect(updated.findings[0]?.disposition).toBe('dismissed_by_user');
    expect(updated.findings[0]?.userNote).toBe('False positive');

    // Start a second run whose reviewer hangs; cancel mid-flight and resolve late result.
    let earlyErr: unknown;
    const pendingPromise = service
      .startRun({
        projectKey: 'p5',
        sessionId: 's5-late',
        projectRoot: repo,
        executionRoot: repo,
        sideGitDir,
        executor: EXECUTOR,
        reviewer: REVIEWER,
        autoFix: true,
        target: { kind: 'uncommitted_changes' },
        taskSummary: 'Cancel in flight',
      })
      .catch((err) => {
        earlyErr = err;
        throw err;
      });

    const deadline = Date.now() + 5000;
    while (!resolveLateReview && !earlyErr && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    if (earlyErr) throw earlyErr;
    expect(resolveLateReview).toBeDefined();
    const runs = ledger.listRuns('p5');
    const inFlight = runs.find((r) => r.sessionId === 's5-late')!;
    const cancelled1 = await service.cancelRun('p5', inFlight.runId);
    const cancelled2 = await service.cancelRun('p5', inFlight.runId);
    expect(cancelled1.status).toBe('cancelled');
    expect(cancelled2.status).toBe('cancelled');

    resolveLateReview?.({
      status: 'completed',
      rawOutput: makeJsonReport({ verdict: 'approved' }),
    });
    const finalRun = await pendingPromise;
    expect(finalRun.status).toBe('cancelled');
    expect(ledger.readRun('p5', inFlight.runId)?.status).toBe('cancelled');
  });

  it('runs fixedSnapshotMultiReview with 3 independent fresh contexts and aggregates consensus vs divergent findings', async () => {
    const repo = initGitRepo();
    const { homeDir, sideGitDir, ledger } = createHarness();
    fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const m = 1;\n', 'utf8');

    let idx = 0;
    const service = new CollaborationReviewService({
      homeDir,
      ledger,
      runReviewer: async () => {
        idx += 1;
        const findings = [makeBlockerFinding({ evidence: 'shared-bug()' })];
        if (idx === 2) {
          findings.push(
            makeBlockerFinding({ severity: 'medium', evidence: 'only-r2()', title: 'Divergent' }),
          );
        }
        return {
          status: 'completed',
          rawOutput: makeJsonReport({ verdict: 'changes_requested', findings: findings as never }),
        };
      },
    });

    const run = await service.fixedSnapshotMultiReview({
      projectKey: 'p6',
      sessionId: 's6',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      target: { kind: 'uncommitted_changes' },
      taskSummary: 'Multi-review consensus',
      multiReviewCount: 3,
    });

    expect(run.status).toBe('completed_with_findings');
    expect(run.multiReviewSummary?.reviewerCount).toBe(3);
    expect(run.multiReviewSummary?.completedCount).toBe(3);
    expect(run.multiReviewSummary?.consensusFindings).toHaveLength(1);
    expect(run.multiReviewSummary?.divergentFindings).toHaveLength(1);
    expect(run.multiReviewSummary?.divergentFindings[0]?.agreedBy).toEqual([2]);
  });

  it('rejects zero-change snapshots with COLLABORATION_ZERO_CHANGES and supports reply_advisory without Git diff', async () => {
    const repo = initGitRepo();
    const { homeDir, sideGitDir, ledger } = createHarness();

    const service = new CollaborationReviewService({
      homeDir,
      ledger,
      runReviewer: async () => ({
        status: 'completed',
        rawOutput: makeJsonReport({ verdict: 'approved' }),
      }),
    });

    await expect(
      service.startRun({
        projectKey: 'p7',
        sessionId: 's7',
        projectRoot: repo,
        executionRoot: repo,
        sideGitDir,
        executor: EXECUTOR,
        reviewer: REVIEWER,
        autoFix: true,
        target: { kind: 'uncommitted_changes' },
        taskSummary: 'No changes',
      }),
    ).rejects.toMatchObject({ code: 'COLLABORATION_ZERO_CHANGES' });

    const advisory = await service.startRun({
      projectKey: 'p7',
      sessionId: 's7-adv',
      executor: EXECUTOR,
      reviewer: REVIEWER,
      autoFix: true,
      target: { kind: 'reply_advisory', replyText: 'We should migrate to OAuth2.' },
      taskSummary: 'Advisory review',
    });
    expect(advisory.status).toBe('approved');
    expect(advisory.validRoundsCompleted).toBe(1);
  });

  it('handles escaped quotes in fenced JSON, adopt->accepted disposition, sessionId on update events, and restart context recovery', async () => {
    const fencedWithEscapedQuotes = [
      'Review output:',
      '```json',
      JSON.stringify({
        verdict: 'changes_requested',
        coverage: 'complete',
        summary: 'Found issue with "quotes" and ```code``` block',
        findings: [
          {
            id: 'f-esc',
            severity: 'high',
            confidenceScore: 0.9,
            path: 'src/a.ts',
            side: 'new',
            lineRange: { start: 1, end: 2 },
            title: 'Quote handling',
            body: 'Contains escaped "quotes" and {braces}',
            evidence: 'const x = "{a}"; // ```ts',
          },
        ],
        checks: [],
      }),
      '```',
    ].join('\n');
    const parsed = parseReviewReport(fencedWithEscapedQuotes, { round: 1 });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.report.findings).toHaveLength(1);
      const adopted = applyUserFindingDispositions(parsed.report.findings, [
        { findingId: 'f-esc', action: 'adopt', userNote: 'Fix in next pass' },
      ]);
      expect(adopted[0]?.disposition).toBe('accepted');
      expect(adopted[0]?.userNote).toBe('Fix in next pass');
    }

    const repo = initGitRepo();
    const { homeDir, sideGitDir } = createHarness();
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const seenSessionIds: string[] = [];
    const svc1 = new CollaborationReviewService({
      homeDir,
      onUpdate: (ev) => {
        seenSessionIds.push(ev.sessionId);
      },
      runReviewer: async () => ({
        status: 'completed',
        rawOutput: fencedWithEscapedQuotes,
      }),
    });
    const r1 = await svc1.startRun({
      projectKey: 'p-restart',
      sessionId: 'sess-restart',
      projectRoot: repo,
      executionRoot: repo,
      sideGitDir,
      executor: EXECUTOR,
      reviewer: REVIEWER,
      autoFix: false,
      target: { kind: 'uncommitted_changes' },
      taskSummary: 'Restart recovery',
    });
    expect(seenSessionIds.length).toBeGreaterThan(0);
    expect(seenSessionIds.every((id) => id === 'sess-restart')).toBe(true);
    expect(r1.status).toBe('awaiting_fix_confirmation');

    // Simulate process restart with fresh service instance + resolveProjectContext
    const svc2 = new CollaborationReviewService({
      homeDir,
      resolveProjectContext: (pk) =>
        pk === 'p-restart'
          ? { projectRoot: repo, executionRoot: repo, sideGitDir, knownSecrets: [] }
          : undefined,
      runReviewer: async () => ({
        status: 'completed',
        rawOutput: JSON.stringify({
          verdict: 'approved',
          coverage: 'complete',
          summary: 'Verified after restart',
          findings: [],
          checks: [],
        }),
      }),
    });
    const r2 = await svc2.resumeRun({
      projectKey: 'p-restart',
      runId: r1.runId,
      expectedVersion: r1.version,
      action: 're_review_latest_tree',
    });
    expect(r2.status).toBe('approved');
  });
});
