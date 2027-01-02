/**
 * 本地分支与发布编排。远端推送永远由用户手动执行。
 *
 *   pnpm flow branch [vX.Y.Z|name]          先快进同步本地 main，再创建并切换分支（省略参数时自动推演下一版本 vX.Y.Z）
 *   pnpm flow feat|fix|chore|docs [topic]   先快进同步本地 main，再按前缀切出主题分支并切换
 *   pnpm flow release [version] [--dry-run] [--yes] [--scaffold] [--skip-mobile]
 *                                           版本推进 → pnpm verify → 移动端类型检查 → 发布提交 → 打 tag
 *
 * tag 推送到远端后由 Actions 完成验证、npm 发布与 GitHub Release（见 .github/workflows/release.yml）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  checkRemoteBranchVerify,
  formatBranchVerifyFailure,
  planReleaseBranch,
} from './flow-release-gate.js';
import { resolvePnpmCommand, toolchainEnv } from './process-env.mjs';
import {
  STABLE_VERSION_PATTERN,
  nextVersion,
  readWorkspaceVersion,
  validateReleaseNotes,
  versionManifestFiles,
} from './release.js';

const BRANCH_PREFIXES = ['feat', 'fix', 'chore', 'docs'] as const;
type BranchPrefix = (typeof BRANCH_PREFIXES)[number];
const CLI_VERSION_FILE = 'packages/cli/src/version.ts';

// ---------- 纯函数（可单测） ----------

/** 清洗分支主题：仅保留字母数字（含中文）、点与连字符；拒绝空结果与 .lock 后缀。 */
export function sanitizeTopic(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}.-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 60);
  if (!cleaned || cleaned.endsWith('.lock')) throw new Error(`Invalid branch topic: ${input}`);
  return cleaned;
}

/** 校验显式给出的完整分支名（可含一段路径分隔）。 */
export function sanitizeBranchName(input: string): string {
  const cleaned = input
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^[.\-/]+/, '');
  if (
    !/^[\p{L}\p{N}][\p{L}\p{N}./_-]*$/u.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.lock')
  ) {
    throw new Error(`Invalid branch name: ${input}`);
  }
  return cleaned;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** 开发分支命名：有 topic 用 topic，否则用「日期-时分」兜底。 */
export function developmentBranchName(
  prefix: string,
  topic: string | undefined,
  now = new Date(),
): string {
  if (!(BRANCH_PREFIXES as readonly string[]).includes(prefix)) {
    throw new Error(`Unknown branch prefix: ${prefix}`);
  }
  const slug = topic
    ? sanitizeTopic(topic)
    : `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `${prefix}/${slug}`;
}

/** 比较已通过格式校验的稳定版本；按整数段判断，避免多位版本被字典序或浮点精度误判。 */
export function isGreaterVersion(a: string, b: string): boolean {
  const left = a.split('.').map((part) => BigInt(part));
  const right = b.split('.').map((part) => BigInt(part));
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

/** 解析目标版本：缺省用 nextVersion 推演；显式版本允许带 v 前缀，必须大于当前版本。 */
export function parseTargetVersion(arg: string | undefined, current: string): string {
  if (!arg) return nextVersion(current);
  const candidate = arg.replace(/^v/, '');
  if (!STABLE_VERSION_PATTERN.test(candidate)) throw new Error(`Invalid target version: ${arg}`);
  if (!isGreaterVersion(candidate, current)) {
    throw new Error(`Target version ${candidate} must be greater than current ${current}`);
  }
  return candidate;
}

/**
 * 解析 `pnpm flow branch [arg]` 的目标分支名，兼顾默认版本分支工作流与显式自定义分支。
 *
 * 前置约束与失败边界：
 * - 省略参数时按当前工作区版本自动推演下一版本分支 `v<nextVersion>`（满 20 自动进位，如 `0.1.20 → v0.2.0`）；
 * - 传入裸版本号（如 `0.1.7`）或 `v` 前缀版本号（如 `v0.1.7`）时统一规范为 `v<version>`，
 *   并强制要求版本号严格大于当前工作区已发布版本（拦截在已发版本上重复建同名分支）；
 * - 形如 `v<数字...>` 但含前导零或段数非法的畸形版本号直接抛错，不退化为普通分支名；
 * - 其余非版本形态（如 `hotfix/urgent`）走通用分支名清洗校验。
 */
export function resolveTargetBranchName(arg: string | undefined, currentVersion: string): string {
  const trimmed = arg?.trim();
  if (!trimmed) {
    return `v${nextVersion(currentVersion)}`;
  }
  if (STABLE_VERSION_PATTERN.test(trimmed)) {
    return `v${parseTargetVersion(trimmed, currentVersion)}`;
  }
  if (/^v\d/.test(trimmed)) {
    return `v${parseTargetVersion(trimmed, currentVersion)}`;
  }
  return sanitizeBranchName(trimmed);
}

/** 本地 `main` 与远端 `origin/main` 的同步观测快照。 */
export interface MainSyncState {
  readonly fetched: boolean;
  readonly hasLocalMain: boolean;
  readonly hasOriginMain: boolean;
  readonly currentBranch: string;
  readonly ahead: number;
  readonly behind: number;
}

/** 切分支前对本地 `main` 的同步动作与最终切出基线决策。 */
export interface MainSyncPlan {
  readonly action: 'ff_merge' | 'ff_ref' | 'create_local_main' | 'none';
  readonly base: 'main' | 'origin/main';
  readonly warning?: 'offline' | 'ahead';
}

/**
 * 计算切新分支前如何同步本地 `main`，杜绝本地 `main` 长期滞后或误从落后的 `origin/main` 切分支。
 *
 * 设计取舍与失败边界：
 * - 联网且本地 `main` 落后于 `origin/main`（`behind > 0 && ahead === 0`）时自动快进本地 `main`：
 *   当前就在 `main` 时走 `git merge --ff-only`，在其它分支时走无检出引用快进（`ff_ref`）；
 * - 本地 `main` 领先 `origin/main`（如刚完成本地 release 尚未推送）时必须保留并以本地 `main` 为基线；
 * - 双向分叉（`ahead > 0 && behind > 0`）时立即抛错中止，拒绝静默丢弃任一侧提交；
 * - 离线时优先信任本地 `main`，不使用可能陈旧的 `origin/main`。
 */
export function planMainSync(state: MainSyncState): MainSyncPlan {
  if (!state.hasLocalMain && !state.hasOriginMain) {
    throw new Error('Cannot locate local branch main or remote tracking ref origin/main');
  }
  if (!state.fetched) {
    return {
      action: 'none',
      base: state.hasLocalMain ? 'main' : 'origin/main',
      warning: 'offline',
    };
  }
  if (!state.hasOriginMain) {
    return { action: 'none', base: 'main' };
  }
  if (!state.hasLocalMain) {
    return { action: 'create_local_main', base: 'main' };
  }
  if (state.ahead > 0 && state.behind > 0) {
    throw new Error(
      `本地 main 与 origin/main 已分叉（领先 ${state.ahead}，落后 ${state.behind}），请先手动对齐后再创建分支`,
    );
  }
  if (state.behind > 0) {
    return {
      action: state.currentBranch === 'main' ? 'ff_merge' : 'ff_ref',
      base: 'main',
    };
  }
  if (state.ahead > 0) {
    return { action: 'none', base: 'main', warning: 'ahead' };
  }
  return { action: 'none', base: 'main' };
}

/**
 * 现役 package.json 的版本字段推进。
 * 只对版本字段做定点文本替换，其余字节原样保留：整份 JSON.stringify 重序列化会把
 * biome 期望保持单行的短数组（如 "files": ["dist"]）展开成多行，让 lint 门禁在发布路径上失败。
 */
export function bumpPackageJson(content: string, version: string): string {
  const manifest = JSON.parse(content) as { version?: string };
  if (typeof manifest.version !== 'string') throw new Error('Manifest is missing a version field');
  const updated = content.replace(
    /("version"\s*:\s*")([^"]+)(")/,
    (_match, quoteOpen: string, _current: string, quoteClose: string) =>
      `${quoteOpen}${version}${quoteClose}`,
  );
  // 未命中或写回后语义不一致都要显式失败，避免把未升版的清单当作成功继续发布。
  if (updated === content || (JSON.parse(updated) as { version?: string }).version !== version) {
    throw new Error('Version field replacement did not take effect');
  }
  return updated;
}

/** CLI 展示版本推进；找不到声明即失败，避免静默漏改。 */
export function bumpCliVersionSource(content: string, version: string): string {
  const updated = content.replace(/(CLI_VERSION\s*=\s*['"])([^'"]+)(['"])/, `$1${version}$3`);
  if (updated === content) throw new Error('CLI_VERSION declaration not found');
  return updated;
}

interface VersionChange {
  file: string;
  original: string;
  updated: string;
}

/** 先计算所有版本文件的新内容；任何源文件无效时均不写入。 */
export function prepareVersionBump(root: string, version: string): VersionChange[] {
  const changes: VersionChange[] = versionManifestFiles(root).map((file) => {
    const original = fs.readFileSync(path.join(root, file), 'utf8');
    return { file, original, updated: bumpPackageJson(original, version) };
  });
  const original = fs.readFileSync(path.join(root, CLI_VERSION_FILE), 'utf8');
  changes.push({
    file: CLI_VERSION_FILE,
    original,
    updated: bumpCliVersionSource(original, version),
  });
  return changes;
}

/** 仅恢复仍保持脚本写入内容的文件，避免覆盖运行期间的其他修改。 */
export function restoreVersionBump(root: string, changes: VersionChange[]): string[] {
  const conflicts: string[] = [];
  for (const { file, original, updated } of changes) {
    const full = path.join(root, file);
    try {
      const current = fs.readFileSync(full, 'utf8');
      if (current === updated) fs.writeFileSync(full, original);
      else if (current !== original) conflicts.push(file);
    } catch {
      conflicts.push(file);
    }
  }
  return conflicts;
}

/**
 * 生成中英双语（English 在前、简体中文在后）的 `Added / Changed / Fixed` 三分类发布说明骨架。
 *
 * 前置约束与设计取舍：
 * - 抬头采用 `assets/icon.png` 相对路径以兼顾本地预览与仓库阅读，发布时由 `createReleaseNotes` 自动钉死到对应标签的 `raw.githubusercontent.com` 地址；
 * - 抬头不放 `#english` / `#简体中文` 页内锚点跳转，因为 GitHub Release 渲染页不会生成可生效的同页标题锚点；
 * - 所有占位符均受 `validateReleaseNotes` 门禁拦截，必须在打 tag 前替换为真实内容并删掉无变更的空小节。
 */
export function releaseNotesSkeleton(tag: string, previousTag = '<上一版本标签>'): string {
  const version = tag.slice(1);
  return `<div align="center">
  <img src="../../assets/icon.png" alt="Kapibala Logo" width="96" height="96" />
  <h1>Kapibala ${tag}</h1>
  <p><em>心如止水，稳定如初 —— AI Agent Harness</em></p>
</div>

<!-- 发布前请补全双语条目并删除本注释及无变更的空小节；模块前缀参考：desktop / workbench / composer / cli / core / host / external / mcp / worktree / checkpoint / sandbox；仅写用户与 SDK 调用者可感知的变化，不堆内部类名 -->

---

## English

### ✨ Added
- **<scope>** <User-facing addition in one sentence>

### 🔄 Changed
- **<scope>** <User-facing change in one sentence>

### 🐛 Fixed
- **<scope>** <User-facing fix in one sentence>

---

## 简体中文

### ✨ 新增
- **<模块>** <一句话说明面向用户的新增能力>

### 🔄 变更
- **<模块>** <一句话说明面向用户的行为变更>

### 🐛 修复
- **<模块>** <一句话说明面向用户的缺陷修复>

---

<details>
<summary>📦 Install & Verification / 安装与校验</summary>

\`\`\`bash
npx @kiturone/kapibala-cli@${version}
npm install -g @kiturone/kapibala-cli@${version}
npm install @kiturone/kapibala@${version}
\`\`\`

- Desktop installers are attached under **Assets**; verify them against the single \`SHA256SUMS.txt\` ([Desktop Release Guide](../desktop-release.md)).
- 桌面安装包请从下方 **Assets** 下载并核对同一份 \`SHA256SUMS.txt\`（未签名包首次打开方式见 [桌面发布说明](../desktop-release.md)）。

</details>

**Full Changelog**: https://github.com/tedburner/kapibala/compare/${previousTag}...${tag}
`;
}

// ---------- Git 与命令执行 ----------

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function git(args: string[], capture: boolean, timeout?: number): RunResult {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    timeout,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** 执行并返回裁剪后的 stdout；非零退出即抛错。 */
function gitOut(args: string[], timeout?: number): string {
  const result = git(args, true, timeout);
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.status}`);
  }
  return result.stdout.trim();
}

/** 静默探测：退出码为零返回 true。 */
function gitOk(args: string[], timeout?: number): boolean {
  return git(args, true, timeout).status === 0;
}

/** 交给用户看的 git 操作（add/commit/tag/switch），输出透传。 */
function gitRun(args: string[]): void {
  const result = git(args, false);
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed with exit code ${result.status}`);
  }
}

function runPnpm(args: string[], root: string): number {
  const env = toolchainEnv(process.env, root);
  const resolved = resolvePnpmCommand(args, env);
  const result = spawnSync(resolved.command, resolved.args, {
    cwd: root,
    encoding: 'utf8',
    stdio: 'inherit',
    env,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function repoRoot(): string {
  const topLevel = git(['rev-parse', '--show-toplevel'], true);
  if (topLevel.status === 0 && topLevel.stdout.trim()) {
    return fs.realpathSync.native(topLevel.stdout.trim());
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function currentBranch(): string {
  return gitOut(['rev-parse', '--abbrev-ref', 'HEAD']);
}

function dirtyFiles(): string[] {
  return gitOut(['status', '--porcelain'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 尽力同步远端引用；网络不可用时降级为本地判断。 */
function fetchOrigin(): boolean {
  return gitOk(['fetch', 'origin', '--quiet'], 30_000);
}

/** 远端获取失败时不使用可能过期的 origin/main 引用。 */
export function chooseBranchBase(fetched: boolean, hasOriginMain: boolean): 'origin/main' | 'main' {
  return fetched && hasOriginMain ? 'origin/main' : 'main';
}

// ---------- 流程 ----------

/**
 * 同步本地 `main` 到最新远端状态并返回切分支基线。
 * 先快进同步再读取工作区版本号，确保 `pnpm flow branch` 无参推演始终基于最新已发布版本。
 */
function syncMainForBranching(): 'main' | 'origin/main' {
  const fetched = fetchOrigin();
  const hasLocalMain = gitOk(['show-ref', '--verify', '--quiet', 'refs/heads/main']);
  const hasOriginMain = gitOk(['rev-parse', '--verify', '--quiet', 'origin/main']);
  const active = currentBranch();
  let ahead = 0;
  let behind = 0;
  if (fetched && hasLocalMain && hasOriginMain) {
    behind = Number(gitOut(['rev-list', '--count', 'main..origin/main']));
    ahead = Number(gitOut(['rev-list', '--count', 'origin/main..main']));
  }
  const plan = planMainSync({
    fetched,
    hasLocalMain,
    hasOriginMain,
    currentBranch: active,
    ahead,
    behind,
  });
  if (plan.warning === 'offline') {
    console.log(`⚠️ 无法连接远端，基于本地 ${plan.base} 创建分支。`);
  } else if (plan.warning === 'ahead') {
    console.log(`ℹ️ 本地 main 领先 origin/main ${ahead} 个未推送提交，基于最新本地 main 创建分支。`);
  }
  if (plan.action === 'create_local_main') {
    gitRun(['branch', '--track', 'main', 'origin/main']);
    console.log('✅ 已从 origin/main 初始化本地 main 分支');
  } else if (plan.action === 'ff_merge') {
    gitRun(['merge', '--ff-only', 'origin/main']);
    console.log(`✅ 已将本地 main 快进同步至 origin/main（+${behind} 个提交）`);
  } else if (plan.action === 'ff_ref') {
    gitRun(['fetch', '.', 'refs/remotes/origin/main:refs/heads/main']);
    console.log(`✅ 已在后台将本地 main 快进同步至 origin/main（+${behind} 个提交）`);
  }
  return plan.base;
}

function assertBranchAvailable(name: string): void {
  if (gitOk(['show-ref', '--verify', '--quiet', `refs/heads/${name}`])) {
    throw new Error(`Branch ${name} already exists`);
  }
  if (gitOk(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${name}`])) {
    throw new Error(`Remote branch origin/${name} already exists`);
  }
  if (
    name.startsWith('v') &&
    STABLE_VERSION_PATTERN.test(name.slice(1)) &&
    gitOk(['rev-parse', '-q', '--verify', `refs/tags/${name}`])
  ) {
    throw new Error(`Tag ${name} already exists; refuse to create colliding version branch`);
  }
}

/**
 * 从指定 Git 引用（如已快进同步的 `main` / `origin/main`）读取根 `package.json` 版本号；
 * 确保在旧开发分支执行 `pnpm flow branch` 时不会误用当前工作区过期版本号推演下一版本。
 */
function readVersionFromGitRef(ref: string): string {
  const result = git(['show', `${ref}:package.json`], true);
  if (result.status === 0) {
    const parsed = JSON.parse(result.stdout) as { version?: unknown };
    if (typeof parsed.version === 'string' && STABLE_VERSION_PATTERN.test(parsed.version)) {
      return parsed.version;
    }
  }
  return readWorkspaceVersion(repoRoot());
}

function createAndSwitchFromSyncedMain(
  resolveName: (base: 'main' | 'origin/main') => string,
): void {
  const base = syncMainForBranching();
  const name = resolveName(base);
  assertBranchAvailable(name);
  const dirty = dirtyFiles();
  if (dirty.length) {
    console.log(`⚠️ 工作区有未提交改动，将随切换带入新分支：\n  ${dirty.join('\n  ')}`);
  }
  gitRun(['switch', '--no-track', '-c', name, base]);
  console.log(`✅ 已创建并切换到 ${name}（基于最新 ${base}，无上游误绑）`);
  console.log(`开发完成后合并回主干：git switch main && git merge --no-ff ${name}`);
}

function startBranch(prefix: BranchPrefix, topic: string | undefined): void {
  const name = developmentBranchName(prefix, topic);
  createAndSwitchFromSyncedMain(() => name);
}

interface ReleaseOptions {
  target?: string;
  dryRun: boolean;
  yes: boolean;
  scaffold: boolean;
  /** 显式跳过移动端类型检查；仅限移动端本次未改动且其依赖未安装时使用。 */
  skipMobile: boolean;
  /** 显式跳过开发分支远端 CI Verify 门禁查询（离线或应急时使用）。 */
  skipCiVerify: boolean;
  /** 即使开发分支远端 CI Verify 已通过当前 HEAD，也强制在本地重跑完整 pnpm verify。 */
  forceLocalVerify: boolean;
}

/** 本地校验档位：`fast` 仅在同 HEAD 远端 CI Verify 已通过时跳过重复全量单测，`full` 执行完整 `pnpm verify`。 */
export type LocalVerificationMode = 'full' | 'fast';

/**
 * 推导发版前本地校验的档位。
 * 前置约束：仅在 `from-dev-branch` 且同 HEAD 的远端 Verify CI 已确认通过、未显式传入 `--force-local-verify` 时启用 `fast`；
 * 失败边界：直接在 `main` 发布、使用 `--skip-ci-verify` 或显式强制本地校验时一律回退到 `full`，不削弱门禁覆盖。
 */
export function planLocalVerificationMode(
  branchMode: 'on-main' | 'from-dev-branch',
  remoteCiVerified: boolean,
  forceLocalVerify: boolean,
): LocalVerificationMode {
  if (branchMode === 'from-dev-branch' && remoteCiVerified && !forceLocalVerify) return 'fast';
  return 'full';
}

/** 移动端类型检查在发版流程中的处置结果；移动端不进根工作区，根门禁不会自动覆盖它。 */
export type MobileTypecheckPlan = 'run' | 'skip' | 'not-installed';

/**
 * 推导发版时如何处理 `apps/mobile` 的类型检查。
 * 前置约束：移动端依赖独立安装，根 `pnpm verify` 的 typecheck 不包含它。
 * 失败边界：`--skip-mobile` 返回 `skip`；依赖未安装时返回 `not-installed`，由调用方决定报错而非静默放过。
 */
export function planMobileTypecheck(root: string, skip: boolean): MobileTypecheckPlan {
  if (skip) return 'skip';
  return fs.existsSync(path.join(root, 'apps', 'mobile', 'node_modules')) ? 'run' : 'not-installed';
}

async function release(root: string, options: ReleaseOptions): Promise<void> {
  if (options.scaffold) {
    const current = readWorkspaceVersion(root);
    const tag = `v${parseTargetVersion(options.target, current)}`;
    const notesPath = path.join(root, 'docs/releases', `${tag}.md`);
    if (fs.existsSync(notesPath))
      throw new Error(`Release notes already exist: docs/releases/${tag}.md`);
    fs.mkdirSync(path.dirname(notesPath), { recursive: true });
    fs.writeFileSync(notesPath, releaseNotesSkeleton(tag, `v${current}`));
    console.log(`✅ 已生成发布说明骨架：docs/releases/${tag}.md`);
    console.log('请补全内容并手动提交，然后重新运行 pnpm release 完成发布。');
    return;
  }

  const branch = currentBranch();
  const dirty = dirtyFiles();
  if (dirty.length) {
    throw new Error(`工作区存在未提交改动，请先提交或暂存：\n  ${dirty.join('\n  ')}`);
  }
  const current = readWorkspaceVersion(root);
  const version = parseTargetVersion(options.target, current);
  const tag = `v${version}`;
  const branchPlan = planReleaseBranch(branch, tag);
  if (gitOk(['rev-parse', '-q', '--verify', `refs/tags/${tag}`])) {
    throw new Error(`Tag ${tag} already exists`);
  }
  const notesFile = `docs/releases/${tag}.md`;
  if (!fs.existsSync(path.join(root, notesFile))) {
    throw new Error(
      `缺少发布说明 ${notesFile}；请先撰写内容（可运行 pnpm flow release --scaffold 生成骨架）并提交。`,
    );
  }
  validateReleaseNotes(fs.readFileSync(path.join(root, notesFile), 'utf8'));

  if (branchPlan.mode === 'on-main') {
    if (fetchOrigin()) {
      const behind = Number(gitOut(['rev-list', '--count', 'main..origin/main']));
      if (behind > 0)
        throw new Error(`本地 main 落后 origin/main ${behind} 个提交，请先 git pull --ff-only`);
      const ahead = Number(gitOut(['rev-list', '--count', 'origin/main..main']));
      if (ahead > 0) console.log(`提示：本地 main 领先远端 ${ahead} 个提交，发布后需一并推送。`);
    } else {
      console.log('⚠️ 无法连接远端，跳过远端同步检查。');
    }
  }

  if (options.dryRun) {
    const localMode = planLocalVerificationMode(
      branchPlan.mode,
      branchPlan.mode === 'from-dev-branch' && !options.skipCiVerify,
      options.forceLocalVerify,
    );
    console.log(`[dry-run] 版本：${current} → ${version}（标签 ${tag}）`);
    if (branchPlan.mode === 'from-dev-branch') {
      console.log(
        `[dry-run] 三段式发版：1) ${branchPlan.sourceBranch} 远端 CI Verify（${options.skipCiVerify ? '按 --skip-ci-verify 跳过' : '校验当前 HEAD 通过'}）→ 2) ${branchPlan.sourceBranch} 本地校验（${localMode === 'fast' ? '快速 typecheck + lint，因远端 CI 已验同 HEAD' : '完整 pnpm verify'}）→ 3) 合并 main 后升版打标`,
      );
    }
    console.log(
      `[dry-run] 版本推进：${[...versionManifestFiles(root), CLI_VERSION_FILE].join(', ')}`,
    );
    console.log(`[dry-run] 发布说明：${notesFile}（要求已存在）`);
    console.log(
      `[dry-run] 校验：${localMode === 'fast' ? 'pnpm typecheck + pnpm lint（可用 --force-local-verify 强制全量 pnpm verify）' : 'pnpm verify（失败自动回滚版本改动）'}`,
    );
    console.log(
      `[dry-run] 校验：移动端类型检查（${
        planMobileTypecheck(root, options.skipMobile) === 'run'
          ? 'pnpm --dir apps/mobile typecheck'
          : options.skipMobile
            ? '按 --skip-mobile 跳过'
            : '依赖未安装，正式发布会在此中止'
      }）`,
    );
    console.log(`[dry-run] 提交：:bookmark: 发布 ${tag}`);
    console.log(`[dry-run] 标签：git tag -a ${tag} -m "Kapibala ${tag}"`);
    console.log(`[dry-run] 后续手动推送：git push origin main && git push origin refs/tags/${tag}`);
    return;
  }

  // 非交互环境必须显式 --yes 才允许创建提交与标签。
  if (!options.yes && !process.stdin.isTTY) {
    throw new Error('非交互环境需要显式传入 --yes 才会创建提交与标签');
  }

  const runLocalVerification = (mode: LocalVerificationMode): void => {
    if (mode === 'fast') {
      console.log('远端 CI Verify 已通过当前 HEAD，执行快速本地校验（typecheck + lint）...');
      if (runPnpm(['typecheck'], root) !== 0) throw new Error('pnpm typecheck 未通过');
      if (runPnpm(['lint'], root) !== 0) throw new Error('pnpm lint 未通过');
    } else {
      console.log('运行 pnpm verify（typecheck → test → lint）...');
      if (runPnpm(['verify'], root) !== 0) throw new Error('pnpm verify 未通过');
    }
    const mobilePlan = planMobileTypecheck(root, options.skipMobile);
    if (mobilePlan === 'skip') {
      console.log('⚠️ 已按 --skip-mobile 跳过移动端类型检查。');
    } else if (mobilePlan === 'not-installed') {
      throw new Error(
        '移动端依赖未安装（apps/mobile/node_modules 不存在），无法执行类型检查：请先运行 pnpm --dir apps/mobile install，或确认本次未改动移动端后显式传入 --skip-mobile。',
      );
    } else {
      console.log('运行移动端类型检查（pnpm --dir apps/mobile typecheck）...');
      if (runPnpm(['--dir', 'apps/mobile', 'typecheck'], root) !== 0)
        throw new Error('移动端类型检查未通过');
    }
  };

  if (branchPlan.mode === 'from-dev-branch') {
    const src = branchPlan.sourceBranch;
    const headSha = gitOut(['rev-parse', 'HEAD']);
    let remoteCiVerified = false;
    if (options.skipCiVerify) {
      console.log('⚠️ [1/3] 已按 --skip-ci-verify 跳过开发分支远端 CI Verify 校验。');
    } else {
      console.log(`[1/3] 校验开发分支 ${src}（${headSha.slice(0, 8)}）远端 CI Verify 状态...`);
      if (fetchOrigin()) {
        const remoteRef = `refs/remotes/origin/${src}`;
        const remoteSha = gitOk(['rev-parse', '-q', '--verify', remoteRef])
          ? gitOut(['rev-parse', remoteRef])
          : '';
        if (remoteSha !== headSha) {
          throw new Error(
            `开发分支 ${src} 本地 HEAD（${headSha.slice(0, 8)}）尚未推送到远端，请先执行 git push origin ${src} 并等待 Verify 通过后再发版`,
          );
        }
      }
      const verdict = checkRemoteBranchVerify(src, headSha);
      if (!verdict.ok) throw new Error(formatBranchVerifyFailure(src, headSha, verdict));
      remoteCiVerified = true;
      console.log(
        `✅ 开发分支远端 Verify 已通过（run #${verdict.runId}${verdict.url ? ` · ${verdict.url}` : ''}）。`,
      );
    }
    const localMode = planLocalVerificationMode(
      branchPlan.mode,
      remoteCiVerified,
      options.forceLocalVerify,
    );
    console.log(
      `[2/3] 在开发分支 ${src} 执行本地${localMode === 'fast' ? '快速校验（typecheck + lint）' : '完整 verify'}（不触碰 main）...`,
    );
    runLocalVerification(localMode);
    if (!options.yes) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await rl.question(
          `[3/3] 本地与开发分支 Verify 均已通过，确认合并 ${src} 到 main 并打标签 ${tag}？[y/N] `,
        );
        if (answer.trim().toLowerCase() !== 'y') {
          console.log('已取消，未合并 main。');
          return;
        }
      } finally {
        rl.close();
      }
    }
    syncMainForBranching();
    gitRun(['switch', 'main']);
    gitRun([
      'merge',
      '--no-ff',
      src,
      '-m',
      `:twisted_rightwards_arrows: 合并 ${src} 准备发布 ${tag}`,
    ]);
  }

  const changes = prepareVersionBump(root, version);
  const rollback = (): void => {
    const conflicts = restoreVersionBump(root, changes);
    if (conflicts.length) {
      throw new Error(`版本文件在校验期间发生其他修改，未覆盖：${conflicts.join(', ')}`);
    }
  };
  let cancelled = false;
  try {
    for (const { file, updated } of changes) fs.writeFileSync(path.join(root, file), updated);
    if (branchPlan.mode === 'on-main') {
      runLocalVerification('full');
      if (!options.yes) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answer = await rl.question(`确认创建发布提交并打标签 ${tag}？[y/N] `);
          cancelled = answer.trim().toLowerCase() !== 'y';
        } finally {
          rl.close();
        }
      }
    }
  } catch (error) {
    try {
      rollback();
    } catch (rollbackError) {
      const reason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw new AggregateError([error, rollbackError], `发布中断，版本文件未能完全恢复：${reason}`);
    }
    throw error;
  }
  if (cancelled) {
    rollback();
    console.log('已取消，版本改动已回滚。');
    return;
  }

  gitRun(['add', '--', ...changes.map(({ file }) => file), notesFile]);
  gitRun(['commit', '-m', `:bookmark: 发布 ${tag}`]);
  try {
    gitRun(['tag', '-a', tag, '-m', `Kapibala ${tag}`]);
  } catch (error) {
    console.error('发布提交已创建，但标签创建失败，请手动处理后再推送。');
    throw error;
  }

  console.log(`✅ 已创建发布提交并打上标签 ${tag}（未推送）。`);
  console.log('后续请手动推送；tag 推送将触发 Actions 自动完成 npm 发布与 GitHub Release：');
  console.log('  git push origin main');
  console.log(`  git push origin refs/tags/${tag}`);
}

function printUsage(): void {
  console.log(`Kapibala 分支与发布流程

用法：
  pnpm flow branch [vX.Y.Z|name]          先快进同步本地 main，再创建并切换分支
                                          省略参数时自动推演下一版本分支（如 v0.1.7；满 20 进一：0.1.20 → v0.2.0）
  pnpm flow feat|fix|chore|docs [topic]   先快进同步本地 main，再按前缀创建并切换主题分支
                                          topic 省略时自动生成「日期-时分」分支名
  pnpm flow release [version] [--dry-run] [--yes] [--scaffold] [--skip-mobile] [--skip-ci-verify] [--force-local-verify]
                                          开发分支远端 CI Verify → 本地校验（远端已过时快速 typecheck+lint）→ 合并 main → 升版打 tag（兼容在 main 直接执行）
  pnpm release [version]                  等价于 pnpm flow release

说明：
  - 新版本立项（含梳理规划、编写 docs/design/ 技术方案与编码）一律先运行 pnpm flow branch 切出版本分支，不在 main 直接落盘
  - 默认按「满 20 升一级」递增：0.1.9 → 0.1.10 … → 0.1.19 → 0.1.20 → 0.2.0；亦可显式传参提前跨越次/主版本
  - 发布前必须先写好 docs/releases/vX.Y.Z.md（--scaffold 可生成骨架）
  - 发布前会额外执行移动端类型检查（移动端不在根工作区内）；其依赖未安装时会中止，确认本次未改动移动端可传 --skip-mobile
  - 本工具从不推送远端：git push origin main && git push origin refs/tags/vX.Y.Z 由你手动执行
  - tag 推送后 Actions 自动完成 verify、npm 发布与 GitHub Release`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
  const unknown = [...flags].filter(
    (flag) =>
      ![
        '--dry-run',
        '--yes',
        '--scaffold',
        '--skip-mobile',
        '--skip-ci-verify',
        '--force-local-verify',
        '--help',
      ].includes(flag),
  );
  if (unknown.length) throw new Error(`Unknown options: ${unknown.join(' ')}`);
  const [command] = argv;
  if (!command || flags.has('--help') || command === 'help') {
    printUsage();
    return;
  }
  const root = repoRoot();
  if (command === 'release') {
    const rest = argv.slice(1).filter((arg) => !arg.startsWith('--'));
    if (rest.length > 1) throw new Error('release 只接受一个可选版本参数');
    await release(root, {
      target: rest[0],
      dryRun: flags.has('--dry-run'),
      yes: flags.has('--yes'),
      scaffold: flags.has('--scaffold'),
      skipMobile: flags.has('--skip-mobile'),
      skipCiVerify: flags.has('--skip-ci-verify'),
      forceLocalVerify: flags.has('--force-local-verify'),
    });
    return;
  }
  if ((BRANCH_PREFIXES as readonly string[]).includes(command)) {
    const disallowed = [...flags].filter((flag) => flag !== '--help');
    if (disallowed.length) {
      throw new Error(`${command} 不支持选项: ${disallowed.join(' ')}`);
    }
    const positional = argv.slice(1).filter((arg) => !arg.startsWith('--'));
    if (positional.length > 1)
      throw new Error(`Unexpected arguments: ${positional.slice(1).join(' ')}`);
    startBranch(command as BranchPrefix, positional[0]);
    return;
  }
  if (command === 'branch') {
    const disallowed = [...flags].filter((flag) => flag !== '--help');
    if (disallowed.length) {
      throw new Error(`branch 不支持选项: ${disallowed.join(' ')}`);
    }
    const positional = argv.slice(1).filter((arg) => !arg.startsWith('--'));
    if (positional.length > 1)
      throw new Error(`Unexpected arguments: ${positional.slice(1).join(' ')}`);
    const rawTarget = positional[0];
    createAndSwitchFromSyncedMain((base) =>
      resolveTargetBranchName(rawTarget, readVersionFromGitRef(base)),
    );
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
