/**
 * Shell 命令分类与脚本信任校验共享的静态规则表（单一事实源）。
 *
 * 设计取舍：
 * - 集中维护解释器、包管理器与工作区构建工具的选项/扩展名/危险环境变量表，
 *   消除 `command-class.ts` 与 `script-trust.ts` 之间的双份漂移（如 `dash` 等解释器白名单差异）。
 * - 全部导出为只读集合或字典，调用方只读查询，不做运行时修改。
 */

/** 看起来像可执行脚本的扩展名；用于识别直引脚本路径（如 `./x.sh`）与解释器主脚本参数。 */
export const SCRIPT_EXTENSION =
  /\.(?:bash|cjs|cts|js|jsx|ksh|mjs|mts|php|pl|ps1|py|rb|sh|ts|tsx|zsh)$/i;

/** 取值型包管理器选项：解析子命令时需跳过它和它的取值，避免把选项值误认成子命令。 */
export const PACKAGE_VALUE_FLAGS: ReadonlySet<string> = new Set([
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

/** 会切换包管理器执行目录的选项：取值必须留在工作区内且目标 `package.json` 须从切换后目录解析。 */
export const PACKAGE_DIR_FLAGS: ReadonlySet<string> = new Set(['-C', '--dir', '--prefix']);

/** 会让包管理器在工作区多个子包执行脚本的选项：需一并校验工作区子包的 `package.json`。 */
export const PACKAGE_MULTI_MANIFEST_FLAGS: ReadonlySet<string> = new Set([
  '--filter',
  '-F',
  '--workspace',
  '-w',
  '-r',
  '--recursive',
]);

/** 工作区工具自定义配置文件的选项名：显式指定配置时必须检查越界与 git 清洁度。 */
export const WORKSPACE_CONFIG_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  make: new Set(['-f', '--file', '--makefile']),
  eslint: new Set(['-c', '--config']),
  vitest: new Set(['-c', '--config']),
  tsup: new Set(['--config']),
  prettier: new Set(['--config']),
  biome: new Set(['--config-path']),
  tsc: new Set(['-p', '--project']),
};

/** 解释器预加载/钩子选项：取值模块先于主脚本执行，必须检查工作区越界与脚本清洁度。 */
export const INTERPRETER_PRELOAD_FLAGS: ReadonlySet<string> = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--import-map',
]);

/** 前导环境变量中可劫持搜索路径、动态链接或运行时入口的高危键名。 */
export const DANGEROUS_ENV_KEYS: ReadonlySet<string> = new Set([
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
export const INTERPRETER_SAFE_BOOLEAN_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set(['--no-warnings', '--enable-source-maps', '--expose-gc', '--preserve-symlinks']),
  tsx: new Set(['--no-warnings', '--enable-source-maps']),
  python: new Set(['-u', '-B', '-E', '-s', '-S', '-O', '-OO', '-I', '-q']),
  python3: new Set(['-u', '-B', '-E', '-s', '-S', '-O', '-OO', '-I', '-q']),
  bash: new Set(['-u', '-x']),
  sh: new Set(['-u', '-x']),
  dash: new Set(['-u', '-x']),
  zsh: new Set(['-u', '-x']),
  deno: new Set(['-q', '--quiet', '--no-check', '--no-lock', '--no-npm', '--no-remote']),
};

/** 工作区工具可执行任意外部命令或加载未受检模块的危险开关。 */
export const WORKSPACE_UNSAFE_FLAGS: ReadonlySet<string> = new Set([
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
