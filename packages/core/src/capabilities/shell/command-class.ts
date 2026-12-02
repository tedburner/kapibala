import path from 'node:path';
import { isEscapeClassPath } from '../security/escape-paths.js';
import type { ShellScope } from '../security/permissions.js';
import { isProtectedWorkspacePath } from '../security/sandbox.js';
import type { ShellCommandSafety } from './command-safety.js';

/**
 * 内部风险类别：替代「程序是否在只读表」的粗粒度判断，供权限策略按「能力上限 × 询问策略」
 * 两轴裁决。七值只在本层使用，公开的 `ShellCommandSafety` 仍保持三值（见 `toShellCommandSafety`）。
 *
 * 边界：
 * - 纯函数、不做 IO；`rootDir` 只用于词法越界判定，路径存在性与脚本清洁度由宿主在执行前另行确认。
 * - 类别是启发式结果，不是安全边界；无法静态判读一律 `unknown`，由上层 fail-closed 询问。
 */
export type ShellCommandClass =
  | 'read'
  | 'workspace-write'
  | 'vcs-write'
  | 'network'
  | 'destructive'
  | 'escape'
  | 'unknown';

/** 只读且会读取文件参数的程序；只有这些程序需要做参数路径越界检查。 */
const READ_PATH_PROGRAMS = new Set([
  'cat',
  'cmp',
  'column',
  'comm',
  'cut',
  'diff',
  'du',
  'file',
  'find',
  'grep',
  'head',
  'ls',
  'md5sum',
  'nl',
  'od',
  'paste',
  'readlink',
  'realpath',
  'rg',
  'sha1sum',
  'sha256sum',
  'sort',
  'stat',
  'strings',
  'tail',
  'tree',
  'uniq',
  'wc',
]);

/** 无条件只读程序：不会写入、不会联网、不会执行仓库内代码。 */
const READ_PROGRAMS = new Set([
  'basename',
  'cat',
  'cmp',
  'column',
  'comm',
  'cut',
  'date',
  'df',
  'diff',
  'dirname',
  'du',
  'echo',
  'false',
  'file',
  'grep',
  'groups',
  'head',
  'hostname',
  'id',
  'locale',
  'ls',
  'md5sum',
  'nl',
  'od',
  'paste',
  'printenv',
  'printf',
  'pwd',
  'readlink',
  'realpath',
  'rg',
  'seq',
  'sha1sum',
  'sha256sum',
  'sleep',
  'sort',
  'stat',
  'strings',
  'tail',
  'test',
  'tr',
  'tree',
  'true',
  'tty',
  'uname',
  'uniq',
  'wc',
  'which',
  'whoami',
]);

/** 在 workspace 内构建 / 测试 / 格式化的程序：执行的是仓库内代码，不涉及外部下载。 */
const WORKSPACE_PROGRAMS = new Set([
  'biome',
  'eslint',
  'make',
  'prettier',
  'tsc',
  'tsup',
  'vitest',
]);

/** 明确破坏性、提权或不可逆的程序。 */
const DESTRUCTIVE_PROGRAMS = new Set([
  'chmod',
  'chown',
  'dd',
  'doas',
  'fdisk',
  'halt',
  'kill',
  'killall',
  'mkfs',
  'mv',
  'pkill',
  'poweroff',
  'reboot',
  'rm',
  'rmdir',
  'su',
  'sudo',
]);

/** 出站连接或执行外部代码的程序。 */
const NETWORK_PROGRAMS = new Set([
  'apt',
  'apt-get',
  'brew',
  'curl',
  'ftp',
  'nc',
  'netcat',
  'rsync',
  'scp',
  'ssh',
  'telnet',
  'wget',
]);

/** 解释器：目标脚本在 workspace 内为 `workspace-write`，`-c` / `-e` / 标准输入无法判读。 */
const INTERPRETER_PROGRAMS = new Set([
  'bash',
  'deno',
  'node',
  'python',
  'python3',
  'sh',
  'tsx',
  'zsh',
]);

/** 包管理器的本地执行类子命令。 */
const PACKAGE_WORKSPACE_SUBCOMMANDS = new Set([
  'build',
  'format',
  'lint',
  'run',
  'test',
  'typecheck',
]);

/** 包管理器的下载 / 发布类子命令。 */
const PACKAGE_NETWORK_SUBCOMMANDS = new Set([
  'add',
  'ci',
  'install',
  'link',
  'publish',
  'remove',
  'uninstall',
  'update',
  'upgrade',
]);

/** 取值型包管理器选项：跳过它和它的值，避免把选项值误认成子命令。 */
const PACKAGE_VALUE_FLAGS = new Set([
  '--dir',
  '--filter',
  '--loglevel',
  '--prefix',
  '--reporter',
  '--workspace',
  '-C',
  '-F',
  '-w',
]);

/** 会切换包管理器执行目录的选项：取值必须留在工作区内且指向受检 `package.json`。 */
const PACKAGE_DIR_FLAGS = new Set(['-C', '--dir', '--prefix']);

/** git 只读子命令。 */
const GIT_READ_SUBCOMMANDS = new Set([
  'blame',
  'cat-file',
  'describe',
  'diff',
  'grep',
  'ls-files',
  'log',
  'merge-base',
  'range-diff',
  'reflog',
  'rev-parse',
  'shortlog',
  'show',
  'status',
]);

/** 需要按参数区分读写的 git 子命令；其余子命令按写或未知处理。 */
const GIT_READ_FLAGS: Record<string, ReadonlySet<string>> = {
  branch: new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--show-current', '--list']),
  config: new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatches', '-l', '--list']),
  remote: new Set(['-v', '--verbose']),
  stash: new Set(['list', 'show']),
  tag: new Set(['-l', '-n', '--list']),
};

/** git 网络子命令。 */
const GIT_NETWORK_SUBCOMMANDS = new Set(['clone', 'fetch', 'pull', 'push', 'submodule']);

/** PowerShell 只读 cmdlet（小写，含常用别名）。 */
const POWERSHELL_READ = new Set([
  'cat',
  'compare-object',
  'echo',
  'get-childitem',
  'get-command',
  'get-content',
  'get-date',
  'get-filehash',
  'get-help',
  'get-host',
  'get-item',
  'get-itemproperty',
  'get-location',
  'get-member',
  'get-process',
  'get-psdrive',
  'get-service',
  'get-variable',
  'gci',
  'gi',
  'gl',
  'ls',
  'measure-object',
  'out-string',
  'pwd',
  'select-string',
  'sls',
  'test-path',
  'write-host',
  'write-output',
]);

/**
 * PowerShell 路径型读 cmdlet（小写，含常用别名）：与 POSIX 侧 `READ_PATH_PROGRAMS` 同款，
 * 显式路径参数解析到 workspace 外时升为 `escape`。
 */
const POWERSHELL_READ_PATH = new Set([
  'get-content',
  'get-childitem',
  'get-item',
  'get-itemproperty',
  'select-string',
  'get-filehash',
  'gc',
  'gci',
  'gi',
  'gp',
  'sls',
]);

/** PowerShell 出站网络 cmdlet 与别名。 */
const POWERSHELL_NETWORK = new Set([
  'curl',
  'invoke-restmethod',
  'invoke-webrequest',
  'irm',
  'iwr',
  'wget',
]);

/** PowerShell 破坏性 cmdlet 与别名。 */
const POWERSHELL_DESTRUCTIVE = new Set([
  'del',
  'enter-pssession',
  'erase',
  'invoke-command',
  'mi',
  'move',
  'move-item',
  'rd',
  'remove-item',
  'ren',
  'rename-item',
  'ri',
  'rm',
  'rmdir',
  'rni',
  'set-executionpolicy',
  'start-process',
  'stop-process',
]);

/** PowerShell 写文件 cmdlet（含别名）：参数路径越界升级为 `escape`。 */
const POWERSHELL_WRITE = new Set([
  'ac',
  'add-content',
  'new-item',
  'ni',
  'out-file',
  'sc',
  'set-content',
  'tee',
  'tee-object',
]);

/** PowerShell 复制 cmdlet（含别名）：源与目标均须留在工作区内，目标走敏感路径分级。 */
const POWERSHELL_COPY = new Set(['copy', 'copy-item', 'cp', 'cpi']);

/** PowerShell 无法静态判读的 cmdlet。 */
const POWERSHELL_UNKNOWN = new Set(['iex', 'invoke-expression']);

/** 看起来像可执行脚本的扩展名；只用于直引脚本路径与 `scriptTrust` 门控对齐。 */
const SCRIPT_EXTENSION = /\.(?:bash|cjs|cts|js|jsx|ksh|mjs|mts|php|pl|ps1|py|rb|sh|ts|tsx|zsh)$/i;

/** 解释器预加载选项：取值模块先于主脚本执行，必须检查工作区越界与脚本清洁度。 */
const INTERPRETER_PRELOAD_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--import-map',
]);

/** 工作区工具自定义配置文件的选项名。 */
const WORKSPACE_CONFIG_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  make: new Set(['-f', '--file', '--makefile']),
  eslint: new Set(['-c', '--config']),
  vitest: new Set(['-c', '--config']),
  tsup: new Set(['--config']),
  prettier: new Set(['--config']),
  biome: new Set(['--config-path']),
  tsc: new Set(['-p', '--project']),
};

/** 前导环境变量中可劫持搜索路径、动态链接或运行时入口的高危键名。 */
const DANGEROUS_ENV_KEYS = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PYTHONHOME',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'IFS',
  'CDPATH',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
]);

/** 解释器在主脚本前允许放行的纯布尔无参开关；其余未知选项可能消费后继文件名参数或注入配置，一律归 `unknown`。 */
const INTERPRETER_SAFE_BOOLEAN_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set(['--no-warnings', '--enable-source-maps', '--expose-gc', '--preserve-symlinks']),
  tsx: new Set(['--no-warnings', '--enable-source-maps']),
  python: new Set(['-u', '-B', '-E', '-s', '-S', '-O', '-OO', '-I', '-q']),
  python3: new Set(['-u', '-B', '-E', '-s', '-S', '-O', '-OO', '-I', '-q']),
  bash: new Set(['-u', '-x']),
  sh: new Set(['-u', '-x']),
  zsh: new Set(['-u', '-x']),
  deno: new Set(['-q', '--quiet', '--no-check', '--no-lock', '--no-npm', '--no-remote']),
};

/** 工作区工具可执行任意外部命令或加载未受检模块的危险开关。 */
const WORKSPACE_UNSAFE_FLAGS = new Set([
  '--plugin',
  '--rulesdir',
  '--require',
  '-r',
  '--import',
  '--onSuccess',
  '--onFailure',
  '--inject',
  '--esbuildOptions',
  '--globalSetup',
  '--setupFiles',
  '--setupFilesAfterEnv',
  '--browser',
  '--environment',
]);

/**
 * 判断命令的风险类别。
 *
 * 判定顺序：cwd 越界 → 单脚本摘要 → 逐段分类（escape → destructive → network →
 * unknown → workspace-write → vcs-write → read），多段取最严。含变量、命令替换、
 * heredoc 与未闭合引号时返回 `unknown`，由上层询问；不读取文件系统，也不修改任何状态。
 *
 * 脚本类命令（直引脚本 / 解释器脚本参数 / package.json 脚本）额外受 `shell.scriptTrust`
 * 约束：只有 `clean` 才保持 `workspace-write`，`dirty` / `unknown` / 缺省一律降为 `unknown`，
 * 以免 Auto 自动执行模型刚写出、用户尚未审阅的脚本。
 */
export function classifyShellCommandClass(shell: ShellScope, rootDir: string): ShellCommandClass {
  if (!isWithinRoot(shell.cwd, rootDir)) return 'escape';
  if (shell.scriptDigest !== undefined)
    return shell.scriptTrust === 'clean' ? 'workspace-write' : 'unknown';
  const isPowerShell = shell.interpreter === 'pwsh' || shell.interpreter === 'powershell';
  const segments = splitSegments(shell.command, isPowerShell);
  if (segments === undefined || segments.length === 0) return 'unknown';
  if (segments.some((segment) => segment.hadSubshell)) return 'unknown';
  let effectiveCwd = shell.cwd;
  let cwdUnknown = false;
  const classes: ShellCommandClass[] = [];
  for (const segment of segments) {
    if (cwdUnknown) {
      classes.push('unknown');
      continue;
    }
    if (!isWithinRoot(effectiveCwd, rootDir)) {
      classes.push('escape');
      continue;
    }
    const cls = isPowerShell
      ? classifyPowerShellSegment(segment, effectiveCwd, rootDir, shell.scriptTrust)
      : classifyPosixSegment(segment, effectiveCwd, rootDir, shell.scriptTrust);
    classes.push(cls);
    const nextCwd = advanceSegmentCwd(segment.text, effectiveCwd, isPowerShell);
    if (nextCwd === 'unknown') cwdUnknown = true;
    else if (nextCwd !== undefined) effectiveCwd = nextCwd;
  }
  return aggregate(classes);
}

/** 类别到公开三值的单向映射；`workspace-write` / `vcs-write` 在 Auto 下等价于放行。 */
export function toShellCommandSafety(cls: ShellCommandClass): ShellCommandSafety {
  switch (cls) {
    case 'read':
    case 'workspace-write':
    case 'vcs-write':
      return 'safe';
    case 'unknown':
      return 'unknown';
    default:
      return 'unsafe';
  }
}

/**
 * 找出命令中可静态识别、且命中硬禁区的写入目标（workspace 相对路径）。
 *
 * 用途：`run_command` 不经过 PathSandbox，必须由权限层把可识别的 shell 写入
 * （重定向 / `tee` / `cp` / `mv` / `sed -i` / `find -delete` / PowerShell 写 cmdlet）
 * 接回同一份硬禁区清单，命中即 `PERMISSION_DENIED`，不进入审批。
 *
 * 边界：只做词法与静态解析；变量、命令替换、`eval` 等不可解析写法返回空数组，
 * 由类别判定归 `unknown` 并询问。返回空数组不代表命令安全。
 */
export function findProtectedShellTargets(shell: ShellScope, rootDir: string): readonly string[] {
  if (!isWithinRoot(shell.cwd, rootDir)) return [];
  const isPowerShell = shell.interpreter === 'pwsh' || shell.interpreter === 'powershell';
  const segments = splitSegments(shell.command, isPowerShell);
  if (segments === undefined) return [];
  const root = path.resolve(rootDir);
  const found = new Set<string>();
  let effectiveCwd = shell.cwd;
  for (const segment of segments) {
    const cleanedSegment = segment.text.trim().replace(/^[()]+|[()]+$/g, '');
    const scan = scanRedirections(cleanedSegment, isPowerShell);
    // 进程替换的目标可以是任意命令，无法静态归因；分类器侧已按 unknown 询问。
    if (scan.processSubstitution) continue;
    const rawWords = splitWords(scan.command, isPowerShell);
    if (rawWords === undefined) continue;
    const words = isPowerShell ? expandPowerShellColonArgs(rawWords) : rawWords;
    const candidates = scan.hasOutput ? [...scan.targets] : [];
    let index = 0;
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index++;
    if (words[index] === 'time') index++;
    if (words[index] === 'command') index++;
    const cmdWords = words.slice(index);
    const program = baseName(cmdWords[0]);
    const args = cmdWords.slice(1).filter((word) => !word.startsWith('-'));
    if (
      program === 'tee' ||
      program === 'tee-object' ||
      program === 'touch' ||
      program === 'mkdir' ||
      program === 'rm' ||
      program === 'rmdir' ||
      program === 'unlink' ||
      program === 'remove-item' ||
      program === 'ri' ||
      program === 'del' ||
      program === 'erase' ||
      program === 'rd'
    ) {
      candidates.push(...args);
    }
    if (
      program === 'cp' ||
      program === 'mv' ||
      program === 'install' ||
      program === 'ln' ||
      program === 'copy-item' ||
      program === 'cpi' ||
      program === 'copy' ||
      program === 'move-item' ||
      program === 'mi' ||
      program === 'move' ||
      program === 'rename-item' ||
      program === 'rni' ||
      program === 'ren'
    ) {
      // GNU `-t DIR` 或 PowerShell `-Destination` 的取值优先为写入目标；否则取末位位置参数。
      // `mv`/`move`/`rename` 还会移除/改名源文件，因此源路径同样须受硬禁区守卫。
      const isMoveOp =
        program === 'mv' ||
        program === 'move-item' ||
        program === 'mi' ||
        program === 'move' ||
        program === 'rename-item' ||
        program === 'rni' ||
        program === 'ren';
      if (isMoveOp) {
        candidates.push(...args);
      }
      const psDestination = isPowerShell
        ? extractPowerShellNamedTargets(cmdWords.slice(1), ['-destination', '-newname'])
        : [];
      const targetDirectory = gnuTargetDirectory(cmdWords);
      if (targetDirectory.present && targetDirectory.value === undefined) continue;
      if (psDestination.length > 0) {
        candidates.push(...psDestination);
      } else {
        const destination = targetDirectory.present
          ? targetDirectory.value!
          : args[args.length - 1];
        if (destination !== undefined) candidates.push(destination);
      }
    }
    if (program === 'git') {
      for (const out of extractGitOutputTargets(cmdWords.slice(1)).values) candidates.push(out);
    }
    // `-i` 必须按前缀匹配：GNU/BSD 的后缀形态 `-i.bak`（甚至 BSD 的独立 `-i ''`）同样是原地改写；
    // 多文件 `sed -i 's/a/b/' .env safe.txt` 必须检查全部位置文件参数，不能只看末参。
    if (
      program === 'sed' &&
      cmdWords.some((word) => word.startsWith('-i') || word.startsWith('--in-place'))
    ) {
      candidates.push(...args);
    }
    if (program === 'sort') {
      for (const out of extractSortOutputTargets(cmdWords.slice(1))) candidates.push(out);
    }
    if (program === 'find') {
      if (cmdWords.includes('-delete')) candidates.push(...args);
      for (const out of extractFindOutputTargets(cmdWords.slice(1))) candidates.push(out);
    }
    if (
      program === 'set-content' ||
      program === 'sc' ||
      program === 'add-content' ||
      program === 'ac' ||
      program === 'out-file' ||
      program === 'new-item' ||
      program === 'ni'
    ) {
      const named = extractPowerShellNamedTargets(cmdWords.slice(1), [
        '-path',
        '-literalpath',
        '-filepath',
      ]);
      candidates.push(...(named.length > 0 ? named : args));
    }
    for (const candidate of candidates) {
      if (candidate.includes('$') || candidate.includes('`') || candidate.startsWith('~')) continue;
      // glob 元字符会让 bash 先展开再写入，字面路径不代表真实目标，无法静态归因（分类器侧归 unknown）。
      if (containsGlobMeta(candidate)) continue;
      const resolved = resolveCommandPath(effectiveCwd, candidate, isPowerShell);
      if (!isWithinRoot(resolved, root)) continue;
      const relative = path.relative(root, resolved).replace(/\\/g, '/');
      if (isProtectedWorkspacePath(relative)) found.add(relative);
    }
    const nextCwd = advanceSegmentCwd(cleanedSegment, effectiveCwd, isPowerShell);
    if (nextCwd !== undefined && nextCwd !== 'unknown') effectiveCwd = nextCwd;
  }
  return [...found];
}

/** 多段聚合：先取明确高危，再让 `unknown` 压过所有可判读的放行类。 */
function aggregate(classes: readonly ShellCommandClass[]): ShellCommandClass {
  if (classes.includes('escape')) return 'escape';
  if (classes.includes('destructive')) return 'destructive';
  if (classes.includes('network')) return 'network';
  if (classes.includes('unknown')) return 'unknown';
  if (classes.includes('workspace-write')) return 'workspace-write';
  if (classes.includes('vcs-write')) return 'vcs-write';
  return 'read';
}

/**
 * 解析命令参数路径：PowerShell（含 Linux/macOS 上的跨平台 `pwsh`）与 Windows 宿主都把 `\`
 * 视为目录分隔符，因此在交给 `path.resolve` 前先将 `\` 归一为 `/`；非 win32 主机遇到盘符绝对路径
 * （如 `C:\outside`）时返回根外哨兵，避免被 `path.posix.resolve` 当成相对子目录拼入工作区。
 */
function resolveCommandPath(cwd: string, target: string, powershell = false): string {
  if (powershell || process.platform === 'win32') {
    const normalizedCwd = cwd.replace(/\\/g, '/');
    const normalizedTarget = target.replace(/\\/g, '/');
    if (process.platform !== 'win32' && /^[A-Za-z]:\//.test(normalizedTarget)) {
      return `/__kpbl_win32_drive__/${normalizedTarget}`;
    }
    return path.resolve(normalizedCwd, normalizedTarget);
  }
  return path.resolve(cwd, target);
}

/** 工作区包含判定；`path.relative` 在 win32 上按大小写不敏感比较，越界一律拒绝。 */
function isWithinRoot(candidate: string, rootDir: string): boolean {
  const relative = path.relative(path.resolve(rootDir), path.resolve(candidate));
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith('../') &&
      !relative.startsWith('..\\') &&
      !path.isAbsolute(relative))
  );
}

/** 解析后的绝对路径转 workspace 相对 POSIX 路径，供硬禁区与 escape 清单匹配。 */
function toRelativePosix(resolved: string, rootDir: string): string {
  return path.relative(path.resolve(rootDir), resolved).replace(/\\/g, '/');
}

/**
 * 目标含 glob 元字符（`*` `?` `[`）时 bash 会先展开再重定向/写入，
 * 字面路径比对结果不代表真实写入目标，只能视为无法静态归因。
 */
function containsGlobMeta(word: string): boolean {
  return /[*?[]/.test(word);
}

interface TargetDirectoryOption {
  /** 是否出现 `-t` / `--target-directory` 选项。 */
  present: boolean;
  /** 选项取值；缺省、空串或以 `-` 开头（无法与后续选项区分）视为未提供。 */
  value?: string;
}

/**
 * 解析 GNU `cp` / `mv` / `install` 的目标目录选项：`-t 值`、`-t值`（短选项连写）、
 * `--target-directory 值`、`--target-directory=值` 四态；重复出现取最后一次（与 GNU 语义一致）。
 */
function gnuTargetDirectory(words: readonly string[]): TargetDirectoryOption {
  let result: TargetDirectoryOption = { present: false };
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word === '--') break;
    if (word === '-t' || word === '--target-directory') {
      const value = words[index + 1];
      result =
        value === undefined || value === '' || value.startsWith('-')
          ? { present: true }
          : { present: true, value };
      if (result.value !== undefined) index++;
    } else if (word.startsWith('--target-directory=')) {
      const value = word.slice('--target-directory='.length);
      result = value === '' ? { present: true } : { present: true, value };
    } else if (word.length > 2 && word.startsWith('-t') && !word.startsWith('--')) {
      const value = word.slice(2);
      result = value === '' ? { present: true } : { present: true, value };
    }
  }
  return result;
}

/** 提取 `sort -o <file>` / `-o<file>` / `--output=<file>` 写入目标路径。 */
function extractSortOutputTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === '--') break;
    if (word === '-o' || word === '--output') {
      const next = args[i + 1];
      if (next) {
        targets.push(next);
        i++;
      }
    } else if (word.startsWith('--output=')) {
      const val = word.slice('--output='.length);
      if (val) targets.push(val);
    } else if (word.length > 2 && word.startsWith('-o') && !word.startsWith('--')) {
      targets.push(word.slice(2));
    }
  }
  return targets;
}

/** 提取 `find -fprint` / `-fprint0` / `-fprintf` / `-fls` 写入目标路径。 */
function extractFindOutputTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === '-fprint' || word === '-fprint0' || word === '-fprintf' || word === '-fls') {
      const next = args[i + 1];
      if (next) {
        targets.push(next);
        i++;
      }
    }
  }
  return targets;
}

/** 检查 `sed` 脚本是否包含 GNU 写文件（`w`/`W`）或执行外部命令（`e`）动作。 */
function sedHasWriteOrExecAction(args: readonly string[]): boolean {
  let sawExpression = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === '--') break;
    if (
      word === '-f' ||
      word === '--file' ||
      word.startsWith('--file=') ||
      (word.startsWith('-f') && word.length > 2)
    ) {
      // 外部脚本文件内容未知，保守视为不可判读
      return true;
    }
    let expr: string | undefined;
    if (word === '-e' || word === '--expression') {
      expr = args[i + 1];
      i++;
      sawExpression = true;
    } else if (word.startsWith('--expression=')) {
      expr = word.slice('--expression='.length);
      sawExpression = true;
    } else if (!word.startsWith('-') && !sawExpression) {
      expr = word;
      sawExpression = true;
    }
    if (expr !== undefined) {
      // 检查 sed 命令中可能触发文件写入（w/W 或 s///w）或 shell 执行（e 或 s///e）的模式
      if (/(?:^|[;\n\s0-9$,/!])(?:[wW]\s+\S|e(?:\s|$|;))/.test(expr)) return true;
      if (/\/[a-zA-Z0-9]*[wWe][a-zA-Z0-9]*(?:\s|$|;)/.test(expr)) return true;
    }
  }
  return false;
}

/** 取最后一个非选项词（GNU cp/mv 目标参数惯例；`-t` 存在时不适用）。 */
function lastNonOptionWord(words: readonly string[]): string | undefined {
  for (let index = words.length - 1; index >= 0; index--) {
    const word = words[index]!;
    if (!word.startsWith('-')) return word;
  }
  return undefined;
}

/** 引号与转义感知分段后的单个命令片段元数据。 */
export type ShellCommandSegment = {
  text: string;
  hadSubstitution: boolean;
  hadDollar: boolean;
  hadSubshell: boolean;
};

type Segment = ShellCommandSegment;

/**
 * 引号与转义感知分段：按引号外的 `&&` `||` `;` `|` `&` 拆分，并检测命令替换、子 shell 与变量展开。
 * POSIX 处理 `\` 转义（`'` 内不转义），PowerShell 处理反引号 `` ` `` 与双写引号转义，防止 `\"'` 类失步绕过。
 * 遇到未闭合引号、悬挂转义或命令/进程替换时返回 `undefined`（fail-closed）。
 */
export function splitSegments(
  command: string,
  powershell = false,
): ShellCommandSegment[] | undefined {
  const segments: ShellCommandSegment[] = [];
  let current = '';
  let hadDollar = false;
  let hadSubshell = false;
  let quote: '"' | "'" | undefined;
  let hasContent = false;
  const flush = (): void => {
    if (!hasContent && current.trim() === '' && !hadDollar && !hadSubshell) return;
    segments.push({ text: current, hadSubstitution: false, hadDollar, hadSubshell });
    current = '';
    hadDollar = false;
    hadSubshell = false;
    hasContent = false;
  };
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (quote === "'") {
      if (powershell && character === "'" && command[index + 1] === "'") {
        current += "''";
        index++;
        continue;
      }
      if (character === "'") quote = undefined;
      current += character;
      continue;
    }
    if (quote === '"') {
      if (!powershell && character === '\\') {
        const next = command[index + 1];
        if (next === undefined) return undefined;
        current += character + next;
        index++;
        continue;
      }
      if (powershell && character === '`') {
        const next = command[index + 1];
        if (next === undefined) return undefined;
        current += character + next;
        index++;
        continue;
      }
      if (powershell && character === '"' && command[index + 1] === '"') {
        current += '""';
        index++;
        continue;
      }
      if (character === '"') {
        quote = undefined;
        current += character;
        continue;
      }
      if (!powershell && character === '`') return undefined;
      if (character === '$') {
        const next = command[index + 1];
        if (next === '(' || (!powershell && next === '{')) return undefined;
        hadDollar = true;
      }
      current += character;
      continue;
    }
    if (!powershell && character === '\\') {
      const next = command[index + 1];
      if (next === undefined) return undefined;
      current += character + next;
      hasContent = true;
      index++;
      continue;
    }
    if (powershell && character === '`') {
      const next = command[index + 1];
      if (next === undefined) return undefined;
      current += character + next;
      hasContent = true;
      index++;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      hasContent = true;
      continue;
    }
    if (character === '$') {
      const next = command[index + 1];
      if (next === '(' || next === '{') return undefined;
      hadDollar = true;
      current += character;
      hasContent = true;
      continue;
    }
    // 进程替换 `<(` / `>(` 的内容不在本进程词法可判读范围（写端可以是任意命令），按 unknown 询问。
    if (
      character === '`' ||
      (character === '<' && command[index + 1] === '(') ||
      (character === '>' && command[index + 1] === '(')
    )
      return undefined;
    // 子 shell 分组 `(` / `)` 或花括号块会改变作用域边界，分类器侧按 hadSubshell 归 unknown，
    // 但保留分段正文供 findProtectedShellTargets 继续提取可识别的硬禁区写目标。
    if (character === '(' || character === ')') {
      hadSubshell = true;
      current += character;
      hasContent = true;
      continue;
    }
    if (character === '>' || character === '<') {
      current += character;
      hasContent = true;
      while (index + 1 < command.length && /[<>&0-9]/.test(command[index + 1]!))
        current += command[++index];
      continue;
    }
    if (character === '&' && command[index + 1] === '&') {
      flush();
      index++;
      continue;
    }
    if (character === '|' && command[index + 1] === '|') {
      flush();
      index++;
      continue;
    }
    if (character === ';' || character === '|' || character === '&' || character === '\n') {
      flush();
      continue;
    }
    if (character !== ' ' && character !== '\t') hasContent = true;
    current += character;
  }
  if (quote !== undefined) return undefined;
  flush();
  return segments;
}

/** 追踪段间 `cd` / `pushd` / `popd` / `Set-Location` 导致的当前目录漂移；未改变目录返回 undefined。 */
function advanceSegmentCwd(
  segmentText: string,
  currentCwd: string,
  powershell = false,
): string | 'unknown' | undefined {
  const scan = scanRedirections(segmentText, powershell);
  const rawWords = splitWords(scan.command, powershell);
  const words = rawWords && powershell ? expandPowerShellColonArgs(rawWords) : rawWords;
  if (!words || words.length === 0) return undefined;
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index++;
  const raw = words[index];
  if (!raw || raw.includes('/') || raw.includes('\\')) return undefined;
  const program = baseName(raw);
  if (program === 'popd') return 'unknown';
  if (program !== 'cd' && program !== 'pushd' && program !== 'set-location' && program !== 'sl')
    return undefined;
  const rest = words.slice(index + 1);
  if (rest.length !== 1) return 'unknown';
  const target = rest[0]!;
  if (
    target === '' ||
    target.startsWith('-') ||
    target.startsWith('~') ||
    target.includes('$') ||
    target.includes('`') ||
    containsGlobMeta(target)
  ) {
    return 'unknown';
  }
  return resolveCommandPath(currentCwd, target, powershell);
}

/** 校验前导 `KEY=VALUE` 环境变量赋值：禁止加载器/PATH 劫持键与路径/脚本类取值自动放行。 */
function isSafeEnvAssignment(assignment: string): boolean {
  const eq = assignment.indexOf('=');
  if (eq <= 0) return false;
  const key = assignment.slice(0, eq);
  const upper = key.toUpperCase();
  const value = assignment.slice(eq + 1);
  if (
    DANGEROUS_ENV_KEYS.has(upper) ||
    upper.startsWith('GIT_') ||
    upper.startsWith('NPM_CONFIG_') ||
    upper.startsWith('YARN_') ||
    upper.startsWith('PNPM_')
  ) {
    return false;
  }
  if (/[\\/~$`{};:<>|&()\s]/.test(value)) return false;
  return true;
}

/** 直引路径程序（含 `./`、`/`、`\`）分级：禁止按 basename 查只读/构建白名单，仅干净脚本归 `workspace-write`。 */
function classifyDirectPathProgram(
  rawProgram: string,
  cwd: string,
  rootDir: string,
  scriptTrust: ShellScope['scriptTrust'],
  powershell = false,
): ShellCommandClass {
  if (
    rawProgram.includes('$') ||
    rawProgram.includes('`') ||
    rawProgram.startsWith('~') ||
    containsGlobMeta(rawProgram)
  ) {
    return 'unknown';
  }
  const resolved = resolveCommandPath(cwd, rawProgram, powershell);
  if (!isWithinRoot(resolved, rootDir)) return 'escape';
  if (SCRIPT_EXTENSION.test(rawProgram) && scriptTrust === 'clean') return 'workspace-write';
  return 'unknown';
}

interface RedirectScan {
  /** 去掉重定向操作符与目标后的命令正文。 */
  readonly command: string;
  /** 重定向目标（不含 fd 复制与空设备）。 */
  readonly targets: readonly string[];
  /** 是否出现 heredoc；内容不可判读。 */
  readonly heredoc: boolean;
  /** 是否出现文件输出重定向；出现时该段至少是 `workspace-write`。 */
  readonly hasOutput: boolean;
  /** 重定向目标是否为进程替换 `>(` / `<(`；写端可以是任意命令，无法静态归因。 */
  readonly processSubstitution: boolean;
}

/**
 * 扫描引号外的重定向，返回命令正文与目标。
 * 目标里的变量、`~`、命令替换由调用方按 `unknown` 处理；这里按解释器规则还原引号与转义。
 */
function scanRedirections(text: string, powershell = false): RedirectScan {
  let command = '';
  const targets: string[] = [];
  let heredoc = false;
  let hasOutput = false;
  let processSubstitution = false;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (quote === "'") {
      if (powershell && character === "'" && text[index + 1] === "'") {
        command += "''";
        index++;
        continue;
      }
      if (character === "'") quote = undefined;
      command += character;
      continue;
    }
    if (quote === '"') {
      if ((!powershell && character === '\\') || (powershell && character === '`')) {
        const next = text[index + 1];
        if (next !== undefined) {
          command += character + next;
          index++;
          continue;
        }
      }
      if (powershell && character === '"' && text[index + 1] === '"') {
        command += '""';
        index++;
        continue;
      }
      if (character === '"') quote = undefined;
      command += character;
      continue;
    }
    if ((!powershell && character === '\\') || (powershell && character === '`')) {
      const next = text[index + 1];
      if (next !== undefined) {
        command += character + next;
        index++;
        continue;
      }
    }
    if (character === '"' || character === "'") {
      quote = character;
      command += character;
      continue;
    }
    if (character !== '>' && character !== '<') {
      command += character;
      continue;
    }
    if (character === '<' && text[index + 1] === '<') {
      heredoc = true;
      index++;
      continue;
    }
    // 吃掉 `>>`、`2>`、`&>`、`>|`，以及 fd 复制 `2>&1` 的操作符部分。
    while (index + 1 < text.length && /[>&|]/.test(text[index + 1]!)) index++;
    // 去掉紧邻操作符的 fd 数字（如 `2>` 的 2）。
    if (/\d$/.test(command) && (command.length === 1 || /\s/.test(command[command.length - 2]!)))
      command = command.slice(0, -1);
    // 操作符与目标之间可以有空白（`> out.txt`）。
    while (index + 1 < text.length && (text[index + 1] === ' ' || text[index + 1] === '\t'))
      index++;
    let target = '';
    let targetQuote: '"' | "'" | undefined;
    while (index + 1 < text.length) {
      const next = text[index + 1]!;
      if (targetQuote === "'") {
        if (powershell && next === "'" && text[index + 2] === "'") {
          target += "'";
          index += 2;
          continue;
        }
        if (next === "'") targetQuote = undefined;
        else target += next;
        index++;
        continue;
      }
      if (targetQuote === '"') {
        if (!powershell && next === '\\') {
          const escaped = text[index + 2];
          if (escaped !== undefined) {
            target += '"\\$`'.includes(escaped) ? escaped : `\\${escaped}`;
            index += 2;
            continue;
          }
        }
        if (powershell && next === '`') {
          const escaped = text[index + 2];
          if (escaped !== undefined) {
            target += escaped;
            index += 2;
            continue;
          }
        }
        if (powershell && next === '"' && text[index + 2] === '"') {
          target += '"';
          index += 2;
          continue;
        }
        if (next === '"') targetQuote = undefined;
        else target += next;
        index++;
        continue;
      }
      if (!powershell && next === '\\') {
        const escaped = text[index + 2];
        if (escaped !== undefined) {
          target += escaped;
          index += 2;
          continue;
        }
      }
      if (powershell && next === '`') {
        const escaped = text[index + 2];
        if (escaped !== undefined) {
          target += escaped;
          index += 2;
          continue;
        }
      }
      if (next === '"' || next === "'") {
        targetQuote = next;
        index++;
        continue;
      }
      if (/[\s|&;<>]/.test(next)) break;
      target += next;
      index++;
    }
    // `2>&1` / `>&2` 是 fd 复制，`/dev/null` 与 `$null` 是空设备，都不构成文件写入。
    const sink = /^(?:>|>>)?(?:nul|\$null|\/dev\/null)$/i.test(target);
    if (target.startsWith('(')) processSubstitution = true;
    if (target !== '' && !target.startsWith('&') && !/^\d+$/.test(target) && !sink) {
      targets.push(target);
      if (character === '>') hasOutput = true;
    }
    command += ' ';
  }
  return { command, targets, heredoc, hasOutput, processSubstitution };
}

/**
 * 校验重定向目标：变量与 `~` 不可判读；glob 元字符与进程替换无法静态归因按 `unknown`；
 * 越界与 escape 类敏感路径按 `escape`；返回 undefined 表示继续分类命令。
 */
function classifyRedirectTargets(
  scan: RedirectScan,
  cwd: string,
  rootDir: string,
  powershell = false,
): ShellCommandClass | undefined {
  if (scan.heredoc || scan.processSubstitution) return 'unknown';
  for (const target of scan.targets) {
    if (target.includes('$') || target.includes('`') || target.startsWith('~')) return 'unknown';
    if (containsGlobMeta(target)) return 'unknown';
    const resolved = resolveCommandPath(cwd, target, powershell);
    if (!isWithinRoot(resolved, rootDir)) return 'escape';
    if (isEscapeClassPath(toRelativePosix(resolved, rootDir))) return 'escape';
  }
  return undefined;
}

/** POSIX 段分级：先校验重定向边界，文件输出至少升到 `workspace-write`。 */
function classifyPosixSegment(
  segment: Segment,
  cwd: string,
  rootDir: string,
  scriptTrust: ShellScope['scriptTrust'],
): ShellCommandClass {
  const scan = scanRedirections(segment.text);
  const redirect = classifyRedirectTargets(scan, cwd, rootDir);
  if (redirect !== undefined) return redirect;
  if (segment.hadDollar) return 'unknown';
  const words = splitWords(scan.command);
  if (words === undefined || words.length === 0) return 'unknown';
  const result = classifyPosixWords(words, cwd, rootDir, scriptTrust);
  return scan.hasOutput && result === 'read' ? 'workspace-write' : result;
}

/** 按首程序分派 POSIX 命令；调用方已完成重定向与变量检查。 */
function classifyPosixWords(
  words: readonly string[],
  cwd: string,
  rootDir: string,
  scriptTrust: ShellScope['scriptTrust'],
): ShellCommandClass {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) {
    if (!isSafeEnvAssignment(words[index]!)) return 'unknown';
    index++;
  }
  if (words[index] === 'time') index++;
  if (words[index] === 'command') index++;
  const rawProgram = words[index];
  if (rawProgram === undefined) return 'unknown';
  // 含路径分隔符的直引调用禁止按 basename 查表（防御自写 `./bin/rg` 或 `./node_modules/.bin/tsc` 伪装）。
  if (rawProgram.includes('/') || rawProgram.includes('\\')) {
    return classifyDirectPathProgram(rawProgram, cwd, rootDir, scriptTrust);
  }
  const program = baseName(rawProgram);
  if (program === undefined) return 'unknown';
  const rest = words.slice(index + 1);

  if (program === 'cd' || program === 'pushd') return classifyChangeDirectory(rest, cwd, rootDir);
  if (program === 'popd') return 'unknown';
  if (program === 'git') return classifyGit(rest, cwd, rootDir);
  if (program === 'find') return classifyFind(rest, cwd, rootDir);
  if (program === 'sed') {
    // `-i.bak` 这类带后缀的原地改写、`-f` 外部脚本及 GNU `e`/`w`/`W` 写/执行动作均不可判读为只读。
    if (
      rest.some((word) => word.startsWith('-i') || word.startsWith('--in-place')) ||
      sedHasWriteOrExecAction(rest)
    ) {
      return 'unknown';
    }
    return classifyReadArguments(rest, cwd, rootDir);
  }
  if (program === 'sort') {
    if (
      rest.some((word) => word === '--compress-program' || word.startsWith('--compress-program='))
    ) {
      return 'unknown';
    }
    const hasOutputFlag = rest.some(
      (word) =>
        word === '-o' ||
        word === '--output' ||
        word.startsWith('--output=') ||
        (word.length > 2 && word.startsWith('-o') && !word.startsWith('--')),
    );
    if (hasOutputFlag) {
      const targets = extractSortOutputTargets(rest);
      if (targets.length === 0) return 'unknown';
      const writeClass = classifyWriteTargets(targets, cwd, rootDir);
      const readClass = classifyReadArguments(rest, cwd, rootDir);
      return aggregate([writeClass, readClass]);
    }
    return classifyReadArguments(rest, cwd, rootDir);
  }
  if (program === 'rg') {
    if (rest.some((word) => word === '--pre' || word.startsWith('--pre='))) {
      return 'unknown';
    }
    return classifyReadArguments(rest, cwd, rootDir);
  }
  if (program === 'tee') return classifyWriteTargets(rest, cwd, rootDir);
  if (program === 'cp') return classifyCopy(rest, cwd, rootDir);
  if (program === 'pnpm' || program === 'npm' || program === 'yarn')
    return classifyPackageManager(rest, cwd, rootDir, scriptTrust);
  if (program === 'npx') return 'network';
  if (program === 'docker') return classifyDocker(rest);
  if (program === 'gh') return 'network';
  if (program === 'eval' || program === 'exec' || program === 'xargs') return 'unknown';
  if (INTERPRETER_PROGRAMS.has(program))
    return classifyInterpreter(program, rest, cwd, rootDir, scriptTrust);
  if (WORKSPACE_PROGRAMS.has(program))
    return classifyWorkspaceProgram(program, rest, cwd, rootDir, scriptTrust);
  if (DESTRUCTIVE_PROGRAMS.has(program)) return 'destructive';
  if (NETWORK_PROGRAMS.has(program)) return 'network';
  if (READ_PROGRAMS.has(program)) {
    return READ_PATH_PROGRAMS.has(program) ? classifyReadArguments(rest, cwd, rootDir) : 'read';
  }
  return 'unknown';
}

/** PowerShell 段分级；变量展开与无法判读的 cmdlet 一律 `unknown`。 */
function classifyPowerShellSegment(
  segment: Segment,
  cwd: string,
  rootDir: string,
  scriptTrust?: ShellScope['scriptTrust'],
): ShellCommandClass {
  const scan = scanRedirections(segment.text, true);
  const redirect = classifyRedirectTargets(scan, cwd, rootDir, true);
  if (redirect !== undefined) return redirect;
  if (segment.hadDollar) return 'unknown';
  const rawWords = splitWords(scan.command, true);
  if (rawWords === undefined || rawWords.length === 0) return 'unknown';
  const words = expandPowerShellColonArgs(rawWords);
  const result = classifyPowerShellWords(words, cwd, rootDir, scriptTrust);
  return scan.hasOutput && result === 'read' ? 'workspace-write' : result;
}

/** 将 PowerShell `-Param:Value` 冒号绑定语法展开为独立选项与参数值，防止路径值因 `-` 前缀漏检。 */
function expandPowerShellColonArgs(words: readonly string[]): string[] {
  const expanded: string[] = [];
  for (const word of words) {
    const colonMatch = /^(-[A-Za-z][A-Za-z0-9-]*):([\s\S]+)$/.exec(word);
    if (colonMatch) {
      expanded.push(colonMatch[1]!, colonMatch[2]!);
    } else {
      expanded.push(word);
    }
  }
  return expanded;
}

/** 提取 PowerShell 命名路径参数（如 `-Destination foo`）的取值列表。 */
function extractPowerShellNamedTargets(
  args: readonly string[],
  names: readonly string[],
): string[] {
  const targetNames = new Set(names.map((name) => name.toLowerCase()));
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const lower = args[i]!.toLowerCase();
    if (targetNames.has(lower) && args[i + 1] && !args[i + 1]!.startsWith('-')) {
      found.push(args[++i]!);
    }
  }
  return found;
}

/** 按 cmdlet 分派 PowerShell 命令；调用方已完成重定向与变量检查。 */
function classifyPowerShellWords(
  words: readonly string[],
  cwd: string,
  rootDir: string,
  scriptTrust?: ShellScope['scriptTrust'],
): ShellCommandClass {
  const rawProgram = words[0];
  if (rawProgram === undefined) return 'unknown';
  if (rawProgram === '&' || rawProgram === '.') return 'unknown';
  if (rawProgram.includes('/') || rawProgram.includes('\\')) {
    return classifyDirectPathProgram(rawProgram, cwd, rootDir, scriptTrust, true);
  }
  const program = baseName(rawProgram);
  if (program === undefined) return 'unknown';
  const rest = words.slice(1);
  if (program === 'cd' || program === 'set-location' || program === 'sl' || program === 'pushd') {
    return classifyChangeDirectory(rest, cwd, rootDir, true);
  }
  if (program === 'popd') return 'unknown';
  if (POWERSHELL_NETWORK.has(program)) return 'network';
  if (POWERSHELL_DESTRUCTIVE.has(program)) return 'destructive';
  if (POWERSHELL_COPY.has(program)) return classifyCopy(rest, cwd, rootDir, true);
  if (POWERSHELL_WRITE.has(program)) return classifyWriteTargets(rest, cwd, rootDir, true);
  if (POWERSHELL_UNKNOWN.has(program)) return 'unknown';
  if (program === 'pnpm' || program === 'npm' || program === 'yarn')
    return classifyPackageManager(rest, cwd, rootDir, scriptTrust, true);
  if (INTERPRETER_PROGRAMS.has(program))
    return classifyInterpreter(program, rest, cwd, rootDir, scriptTrust, true);
  if (WORKSPACE_PROGRAMS.has(program))
    return classifyWorkspaceProgram(program, rest, cwd, rootDir, scriptTrust, true);
  if (POWERSHELL_READ.has(program)) {
    // PowerShell 自有的路径型读 cmdlet 不在 POSIX 的 READ_PATH_PROGRAMS 内，需单独集合；
    // 两者取并集保证 `cat` / `ls` 等跨解释器别名同样受路径越界检查。
    return READ_PATH_PROGRAMS.has(program) || POWERSHELL_READ_PATH.has(program)
      ? classifyReadArguments(rest, cwd, rootDir, true)
      : 'read';
  }
  return 'unknown';
}

/** 只读程序的文件参数越界检查；非路径参数（模式串、选项值）不参与判定。 */
function classifyReadArguments(
  words: readonly string[],
  cwd: string,
  rootDir: string,
  powershell = false,
): ShellCommandClass {
  for (const word of words) {
    if (!looksLikePath(word)) continue;
    if (word.includes('$') || word.includes('`') || word.startsWith('~')) return 'unknown';
    if (!isWithinRoot(resolveCommandPath(cwd, word, powershell), rootDir)) return 'escape';
  }
  return 'read';
}

/** 词法路径判定：只用于把明显像路径的参数送去越界检查，避免误伤普通模式串。 */
function looksLikePath(word: string): boolean {
  if (word === '' || word.startsWith('-')) return false;
  if (word === '..' || word.startsWith('../') || word.startsWith('..\\')) return true;
  if (word.startsWith('~')) return true;
  if (
    word.startsWith('/') ||
    word.startsWith('\\') ||
    word.startsWith('./') ||
    word.startsWith('.\\')
  ) {
    return true;
  }
  if (/^[A-Za-z]:/.test(word) && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) return true;
  return (word.includes('/') || word.includes('\\')) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(word);
}

/**
 * 写目标校验：`tee` 与 PowerShell 写 cmdlet 共用；目标含 glob 或变量按 `unknown` 询问，
 * 越界与命中 escape 类敏感路径 → `escape`，否则 `workspace-write`。
 */
function classifyWriteTargets(
  words: readonly string[],
  cwd: string,
  rootDir: string,
  powershell = false,
): ShellCommandClass {
  let sawTarget = false;
  for (const word of words) {
    if (word.startsWith('-')) continue;
    sawTarget = true;
    if (word.includes('$') || word.includes('`') || word.startsWith('~')) return 'unknown';
    if (containsGlobMeta(word)) return 'unknown';
    const resolved = resolveCommandPath(cwd, word, powershell);
    if (!isWithinRoot(resolved, rootDir)) return 'escape';
    if (isEscapeClassPath(toRelativePosix(resolved, rootDir))) return 'escape';
  }
  return sawTarget ? 'workspace-write' : 'unknown';
}

/**
 * `cp` / `mv` / `install`：源或目标越界都按 `escape`，否则视为工作区内写入。
 * GNU `-t DIR` 的取值才是真实写入目标（最后一个位置参数是源）；选项无值配对无法判读；
 * 目标含 glob 元字符按 `unknown`，命中 escape 类敏感路径按 `escape`。
 */
function classifyCopy(
  words: readonly string[],
  cwd: string,
  rootDir: string,
  powershell = false,
): ShellCommandClass {
  const targetDirectory = gnuTargetDirectory(words);
  if (targetDirectory.present && targetDirectory.value === undefined) return 'unknown';
  for (const word of words) {
    if (word.startsWith('-')) continue;
    if (word.includes('$') || word.includes('`') || word.startsWith('~')) return 'unknown';
    if (!isWithinRoot(resolveCommandPath(cwd, word, powershell), rootDir)) return 'escape';
  }
  const destination = targetDirectory.present ? targetDirectory.value! : lastNonOptionWord(words);
  if (destination === undefined) return 'unknown';
  if (containsGlobMeta(destination)) return 'unknown';
  const resolved = resolveCommandPath(cwd, destination, powershell);
  if (!isWithinRoot(resolved, rootDir)) return 'escape';
  if (isEscapeClassPath(toRelativePosix(resolved, rootDir))) return 'escape';
  return 'workspace-write';
}

/** `find`：删除与执行参数按高危处理；`-fprint*`/`-fls` 按写目标校验；位置参数越界按 `escape`。 */
function classifyFind(words: readonly string[], cwd: string, rootDir: string): ShellCommandClass {
  if (words.some((word) => word === '-delete')) return 'destructive';
  if (words.some((word) => /^(-exec|-execdir|-ok|-okdir)$/.test(word))) return 'unknown';
  const hasFilePrint = words.some((word) => /^(-fprint|-fprint0|-fprintf|-fls)$/.test(word));
  if (hasFilePrint) {
    const targets = extractFindOutputTargets(words);
    if (targets.length === 0) return 'unknown';
    const writeClass = classifyWriteTargets(targets, cwd, rootDir);
    const readClass = classifyReadArguments(words, cwd, rootDir);
    return aggregate([writeClass, readClass]);
  }
  for (const word of words) {
    if (!looksLikePath(word)) continue;
    if (word.includes('$') || word.includes('`') || word.startsWith('~')) return 'unknown';
    if (!isWithinRoot(resolveCommandPath(cwd, word), rootDir)) return 'escape';
  }
  return 'read';
}

/** `cd` 目标必须是 rootDir 内的静态路径；越界按 `escape`。 */
function classifyChangeDirectory(
  rest: readonly string[],
  cwd: string,
  rootDir: string,
  powershell = false,
): ShellCommandClass {
  if (rest.length === 0 || rest.length > 1) return 'unknown';
  const target = rest[0]!;
  if (target.includes('$') || target.startsWith('-')) return 'unknown';
  if (target.startsWith('~')) return 'escape';
  return isWithinRoot(resolveCommandPath(cwd, target, powershell), rootDir) ? 'read' : 'escape';
}

/** 包管理器：校验 `-C`/`--dir`/`--prefix` 目录边界后取首个子命令；`exec` 与 `dlx`/`npx` 同判 `network`。 */
function classifyPackageManager(
  rest: readonly string[],
  cwd: string,
  rootDir: string,
  scriptTrust: ShellScope['scriptTrust'],
  powershell = false,
): ShellCommandClass {
  const parsed = parsePackageManagerInvocation(rest);
  if (parsed === 'unknown') return 'unknown';
  for (const dirTarget of parsed.directories) {
    if (dirTarget.includes('$') || dirTarget.includes('`')) return 'unknown';
    if (dirTarget.startsWith('~')) return 'escape';
    if (containsGlobMeta(dirTarget)) return 'unknown';
    if (!isWithinRoot(resolveCommandPath(cwd, dirTarget, powershell), rootDir)) return 'escape';
  }
  const { subcommand } = parsed;
  if (subcommand === undefined) return 'unknown';
  if (subcommand === 'dlx' || subcommand === 'exec') return 'network';
  if (PACKAGE_NETWORK_SUBCOMMANDS.has(subcommand)) return 'network';
  if (PACKAGE_WORKSPACE_SUBCOMMANDS.has(subcommand))
    return scriptTrust === 'clean' ? 'workspace-write' : 'unknown';
  return 'unknown';
}

/**
 * 构建与检查工具（`make` / `eslint` / `vitest` / `tsc` 等）：
 * - `make` 直接执行 Makefile 脚本，必须显式拿到 `scriptTrust === 'clean'`；
 * - 其余工具若 `scriptTrust` 为 `dirty` / `unknown`（说明对应配置文件或测试文件未入库/已改动）一律归 `unknown`；
 * - 显式配置文件选项需校验工作区边界，插件/钩子注入类选项直接归 `unknown`。
 */
function classifyWorkspaceProgram(
  program: string,
  rest: readonly string[],
  cwd: string,
  rootDir: string,
  scriptTrust: ShellScope['scriptTrust'],
  powershell = false,
): ShellCommandClass {
  const configFlags = WORKSPACE_CONFIG_FLAGS[program];
  let hasExplicitConfig = false;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (!word.startsWith('-')) continue;
    const eq = word.indexOf('=');
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (WORKSPACE_UNSAFE_FLAGS.has(flag)) {
      return 'unknown';
    }
    if (configFlags?.has(flag)) {
      hasExplicitConfig = true;
      const val = eq > 0 ? word.slice(eq + 1) : rest[++i];
      if (!val || val.includes('$') || val.includes('`') || val.startsWith('~')) return 'unknown';
      if (containsGlobMeta(val)) return 'unknown';
      if (!isWithinRoot(resolveCommandPath(cwd, val, powershell), rootDir)) return 'escape';
    }
  }
  if (program === 'make' || hasExplicitConfig) {
    return scriptTrust === 'clean' ? 'workspace-write' : 'unknown';
  }
  if (scriptTrust === 'dirty' || scriptTrust === 'unknown') return 'unknown';
  return 'workspace-write';
}

/** 解析包管理器选项与首个子命令，提取 `-C` / `--dir` / `--prefix` 目录切换目标。 */
function parsePackageManagerInvocation(
  words: readonly string[],
): { subcommand?: string; directories: string[] } | 'unknown' {
  const directories: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word.startsWith('-')) {
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (PACKAGE_DIR_FLAGS.has(flag)) {
        const val = eq > 0 ? word.slice(eq + 1) : words[++index];
        if (!val) return 'unknown';
        directories.push(val);
        continue;
      }
      if (word.startsWith('-C') && word.length > 2) {
        directories.push(word.slice(2));
        continue;
      }
      if (eq === -1 && PACKAGE_VALUE_FLAGS.has(flag)) {
        if (words[index + 1] === undefined) return 'unknown';
        index++;
      }
      continue;
    }
    return { subcommand: word.toLowerCase(), directories };
  }
  return { directories };
}

/** `docker`：只读子命令放行，涉及构建 / 运行 / 仓库的子命令按网络处理。 */
function classifyDocker(rest: readonly string[]): ShellCommandClass {
  const subcommand = rest[0]?.toLowerCase();
  if (subcommand === undefined) return 'unknown';
  if (subcommand === 'ps' || subcommand === 'logs' || subcommand === 'images') return 'read';
  if (
    subcommand === 'build' ||
    subcommand === 'pull' ||
    subcommand === 'push' ||
    subcommand === 'login' ||
    subcommand === 'run' ||
    subcommand === 'compose'
  )
    return 'network';
  return 'unknown';
}

/** 解释器：内联求值、标准输入与未知路径选项不可判读；预加载模块与主脚本越界按 `escape`，不受信按 `unknown`。 */
function classifyInterpreter(
  program: string,
  rest: readonly string[],
  cwd: string,
  rootDir: string,
  scriptTrust: ShellScope['scriptTrust'],
  powershell = false,
): ShellCommandClass {
  let effectiveRest = rest;
  if ((program === 'deno' || program === 'bun') && effectiveRest[0] === 'run') {
    effectiveRest = effectiveRest.slice(1);
  }
  let script: string | undefined;
  for (let i = 0; i < effectiveRest.length; i++) {
    const word = effectiveRest[i]!;
    if (word === '-' || word === '--') return 'unknown';
    if (
      word === '-c' ||
      word.startsWith('-c') ||
      word === '-e' ||
      word.startsWith('-e') ||
      word === '--eval' ||
      word.startsWith('--eval=') ||
      word === '-p' ||
      word.startsWith('-p') ||
      word === '--print' ||
      word.startsWith('--print=') ||
      word === '-m' ||
      word.startsWith('-m')
    ) {
      return 'unknown';
    }
    if (word.startsWith('-')) {
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (INTERPRETER_PRELOAD_FLAGS.has(flag)) {
        const preload = eq > 0 ? word.slice(eq + 1) : effectiveRest[++i];
        if (!preload || preload.includes('$') || preload.includes('`') || preload.startsWith('~'))
          return 'unknown';
        if (containsGlobMeta(preload)) return 'unknown';
        if (!isWithinRoot(resolveCommandPath(cwd, preload, powershell), rootDir)) return 'escape';
        continue;
      }
      if (word.startsWith('-r') && word.length > 2) {
        const preload = word.slice(2);
        if (preload.includes('$') || preload.includes('`') || preload.startsWith('~'))
          return 'unknown';
        if (containsGlobMeta(preload)) return 'unknown';
        if (!isWithinRoot(resolveCommandPath(cwd, preload, powershell), rootDir)) return 'escape';
        continue;
      }
      if (INTERPRETER_SAFE_BOOLEAN_FLAGS[program]?.has(word)) continue;
      // 主脚本前的任何未知解释器选项都可能消费下一个词（如 `node --title clean.mjs -e ...`）或加载外部配置，保守归 unknown。
      return 'unknown';
    }
    script = word;
    break;
  }
  if (script === undefined) return 'unknown';
  if (script.includes('$') || script.includes('`') || script.startsWith('~')) return 'unknown';
  if (containsGlobMeta(script)) return 'unknown';
  if (!isWithinRoot(resolveCommandPath(cwd, script, powershell), rootDir)) return 'escape';
  return scriptTrust === 'clean' ? 'workspace-write' : 'unknown';
}

/** 提取 git 参数中的 `-o <file>` / `--output <file>` / `--output=<file>` 落盘目标。 */
function extractGitOutputTargets(args: readonly string[]): {
  present: boolean;
  missingValue: boolean;
  values: string[];
} {
  let present = false;
  let missingValue = false;
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === '-o' || word === '--output') {
      present = true;
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        missingValue = true;
      } else {
        values.push(next);
        i++;
      }
    } else if (word.startsWith('--output=')) {
      present = true;
      const val = word.slice('--output='.length);
      if (!val) missingValue = true;
      else values.push(val);
    } else if (word.startsWith('-o') && word.length > 2) {
      present = true;
      values.push(word.slice(2));
    }
  }
  return { present, missingValue, values };
}

/** git 子命令分级；破坏性写法优先于普通写操作，只读子命令带 `--output` 时与重定向同权检查边界。 */
function classifyGit(rest: readonly string[], cwd: string, rootDir: string): ShellCommandClass {
  const subcommand = rest[0]?.toLowerCase();
  if (subcommand === undefined) return 'unknown';
  const args = rest.slice(1);
  if (GIT_READ_SUBCOMMANDS.has(subcommand)) {
    if (
      subcommand === 'grep' &&
      args.some(
        (word) =>
          word === '-O' ||
          word.startsWith('-O') ||
          word === '--open-files-in-pager' ||
          word.startsWith('--open-files-in-pager='),
      )
    ) {
      return 'unknown';
    }
    const outputs = extractGitOutputTargets(args);
    if (outputs.present) {
      if (outputs.missingValue || outputs.values.length === 0) return 'unknown';
      for (const target of outputs.values) {
        if (target.includes('$') || target.includes('`')) return 'unknown';
        if (target.startsWith('~')) return 'escape';
        if (containsGlobMeta(target)) return 'unknown';
        const resolved = path.resolve(cwd, target);
        if (!isWithinRoot(resolved, rootDir)) return 'escape';
        if (isEscapeClassPath(toRelativePosix(resolved, rootDir))) return 'escape';
      }
      return 'workspace-write';
    }
    return classifyReadArguments(args, cwd, rootDir);
  }
  const readFlags = GIT_READ_FLAGS[subcommand];
  if (readFlags && args.every((word) => readFlags.has(word.toLowerCase()))) return 'read';
  if (GIT_NETWORK_SUBCOMMANDS.has(subcommand)) {
    return args.some((word) => word === '--force' || word === '-f') ? 'destructive' : 'network';
  }
  if (subcommand === 'reset') return args.includes('--hard') ? 'destructive' : 'vcs-write';
  if (subcommand === 'clean') return 'destructive';
  if (subcommand === 'restore') return 'destructive';
  if (subcommand === 'checkout') {
    if (args.includes('--') || args.includes('-f')) return 'destructive';
    return 'vcs-write';
  }
  if (subcommand === 'stash') {
    if (args.includes('drop') || args.includes('clear')) return 'destructive';
    return 'vcs-write';
  }
  if (subcommand === 'branch') {
    if (args.some((word) => word === '-D' || word === '-d')) return 'destructive';
    return 'vcs-write';
  }
  if (subcommand === 'tag') return args.some((word) => word === '-d') ? 'destructive' : 'vcs-write';
  if (subcommand === 'config' || subcommand === 'remote') return 'destructive';
  if (subcommand === 'add' || subcommand === 'commit' || subcommand === 'switch')
    return 'vcs-write';
  if (subcommand === 'rm' || subcommand === 'mv') return 'destructive';
  return 'unknown';
}

/**
 * 引号与转义感知分词；引号不闭合或尾随孤立转义返回 undefined。
 * 相邻引号与非引号片段拼接为同一单词（如 `"."env` → `.env`），仅在引号外空白处切词。
 */
export function splitWords(text: string, powershell = false): string[] | undefined {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let started = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (quote === "'") {
      if (powershell && character === "'" && text[index + 1] === "'") {
        current += "'";
        started = true;
        index++;
        continue;
      }
      if (character === "'") {
        quote = undefined;
      } else {
        current += character;
        started = true;
      }
      continue;
    }
    if (quote === '"') {
      if (!powershell && character === '\\') {
        const next = text[index + 1];
        if (next === undefined) return undefined;
        current += '"\\$`'.includes(next) ? next : `\\${next}`;
        started = true;
        index++;
        continue;
      }
      if (powershell && character === '`') {
        const next = text[index + 1];
        if (next === undefined) return undefined;
        current += next;
        started = true;
        index++;
        continue;
      }
      if (powershell && character === '"' && text[index + 1] === '"') {
        current += '"';
        started = true;
        index++;
        continue;
      }
      if (character === '"') {
        quote = undefined;
      } else {
        current += character;
        started = true;
      }
      continue;
    }
    if (!powershell && character === '\\') {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      current += next;
      started = true;
      index++;
      continue;
    }
    if (powershell && character === '`') {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      current += next;
      started = true;
      index++;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (character === ' ' || character === '\t') {
      if (started) words.push(current);
      current = '';
      started = false;
      continue;
    }
    current += character;
    started = true;
  }
  if (quote !== undefined) return undefined;
  if (started) words.push(current);
  return words;
}

/** 去掉路径前缀取程序名；空词或以 `-` 开头（缺程序名）返回 undefined。 */
function baseName(word: string | undefined): string | undefined {
  if (word === undefined || word === '' || word.startsWith('-')) return undefined;
  const normalised = word.replace(/\\/g, '/');
  const name = normalised.slice(normalised.lastIndexOf('/') + 1).toLowerCase();
  return name === '' ? undefined : name;
}
