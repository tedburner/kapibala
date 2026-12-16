import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { AbortError, ToolError } from '../../../errors/index.js';

/**
 * 文件树扫描（glob / grep）统一剪枝的依赖、虚拟环境与缓存目录集合：
 * 多仓库工作区（如含数十个 Python `.venv` 或前端 `node_modules`）若不剪枝，单次扫描会遍历数十万第三方文件阻塞 20s+。
 */
export const IGNORED_SCAN_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'dist',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
]);

/** 单次 `rg --files` 最多收集的候选路径数，防止超大仓库重排阶段占用过多内存。 */
const MAX_RG_GLOB_CANDIDATES = 50_000;

/** `rg --version` 探测超时上限（毫秒），避免损坏的二进制或网络挂载卡住工具启动。 */
const RG_PROBE_TIMEOUT_MS = 2_000;

/** 显式禁用 `rg` 的环境变量值集合（大小写不敏感）。 */
const DISABLED_RG_VALUES = new Set(['disabled', '0', 'false', 'off']);

interface RipgrepProbeCache {
  key: string;
  binary: string | null;
}

let probeCache: RipgrepProbeCache | null = null;

/**
 * 清理 `rg` 可用性探测缓存；仅用于单元测试切换 `KAPIBALA_RG_PATH` 或 `PATH` 后强制重探。
 */
export function resetRipgrepCache(): void {
  probeCache = null;
}

/**
 * 探测当前运行环境可用的 `ripgrep` (`rg`) 可执行文件路径。
 *
 * 前置约束与设计取舍：
 * - 优先读取 `process.env.KAPIBALA_RG_PATH`：若为 `disabled`/`0`/`false`/`off` 则显式关闭 `rg` 并返回 `null`；
 * - 探测结果按 `(KAPIBALA_RG_PATH, PATH)` 组合键缓存，避免每次工具调用都产生额外子进程开销；
 * - 任何探测超时、找不到二进制或非零退出码均视为不可用并返回 `null`，由上层无缝降级到纯 Node 实现。
 */
export function resolveRipgrepBinary(): string | null {
  const envPath = process.env.KAPIBALA_RG_PATH?.trim() ?? '';
  const pathEnv = process.env.PATH ?? '';
  const cacheKey = `${envPath}\0${pathEnv}`;

  if (probeCache && probeCache.key === cacheKey) {
    return probeCache.binary;
  }

  if (envPath && DISABLED_RG_VALUES.has(envPath.toLowerCase())) {
    probeCache = { key: cacheKey, binary: null };
    return null;
  }

  const candidate = envPath || 'rg';
  const result = spawnSync(candidate, ['--version'], {
    stdio: 'ignore',
    timeout: RG_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });

  const binary = result.status === 0 && !result.error ? candidate : null;
  probeCache = { key: cacheKey, binary };
  return binary;
}

/**
 * 判断模式是否可安全透传给 `rg --iglob` 做 Rust 侧预剪枝。
 *
 * 失败边界：
 * - 以 `!` 开头的否定模式、或包含 `{ } [ ] ? \` 的模式在不同 glob 引擎间语义存在差异，
 *   一律交由纯 JS `compileSimpleGlob` 在结果层精确过滤，确保跨引擎行为一致。
 */
export function isSafeRgGlob(pattern: string): boolean {
  if (!pattern || pattern.startsWith('!')) return false;
  return !/[{}[\]?\\]/.test(pattern);
}

/** `searchFilesWithRipgrep` 入参。 */
export interface RipgrepGlobOptions {
  readonly searchRoot: string;
  readonly relBase: string;
  readonly pattern: string;
  readonly matchPattern: (str: string) => boolean;
  readonly maxResults: number;
  readonly signal?: AbortSignal;
}

/**
 * 使用 `rg --files` 在 `searchRoot` 下检索匹配 `pattern` 的文件，并按路径深度优先、字典序输出。
 *
 * 前置约束与设计取舍：
 * - 默认 `--no-config` 与 `--no-follow`，防止用户全局 ripgrc 破坏契约或软链接逃逸出沙箱；
 * - 显式保留 `--hidden` 并排除 `IGNORED_SCAN_DIRECTORIES`，与现有纯 Node 遍历范围保持一致；
 * - `rg` 多线程遍历输出顺序不确定，这里收集最多 `MAX_RG_GLOB_CANDIDATES` 条后按 `(depth, relPath)` 重排，
 *   以保留现有浅层优先（BFS）语义；
 * - 当 `rg` 不可用或启动失败时返回 `null`，由调用方回退纯 Node 遍历。
 */
export async function searchFilesWithRipgrep(
  options: RipgrepGlobOptions,
): Promise<string[] | null> {
  if (options.signal?.aborted) {
    throw new AbortError();
  }

  const rgBin = resolveRipgrepBinary();
  if (!rgBin) {
    return null;
  }

  const args: string[] = ['--files', '--no-config', '--hidden', '--no-follow', '--color', 'never'];
  for (const dir of IGNORED_SCAN_DIRECTORIES) {
    args.push('-g', `!${dir}`, '-g', `!${dir}/**`);
  }

  args.push('--', '.');

  return new Promise<string[] | null>((resolve, reject) => {
    const child = spawn(rgBin, args, {
      cwd: options.searchRoot,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const candidates: Array<{ relPath: string; depth: number }> = [];
    let pending = '';
    let stderrText = '';
    let sawOutputLine = false;
    let settled = false;
    let stoppedEarly = false;
    let abortFailure: AbortError | null = null;

    const cleanupAbort = (): void => {
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finishResolve = (value: string[] | null): void => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      resolve(value);
    };

    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    };

    const terminateChild = (): void => {
      try {
        child.kill();
      } catch {
        /* 子进程已退出时忽略 kill 异常 */
      }
    };

    const onAbort = (): void => {
      abortFailure = new AbortError();
      terminateChild();
      finishReject(abortFailure);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const acceptLine = (rawLine: string): void => {
      if (!rawLine || stoppedEarly) return;
      sawOutputLine = true;
      const fullPath = path.resolve(options.searchRoot, rawLine);
      const relFromSearch = path.relative(options.searchRoot, fullPath).replace(/\\/g, '/');
      const relPath = path.relative(options.relBase, fullPath).replace(/\\/g, '/');
      const baseName = path.basename(fullPath);
      if (!options.matchPattern(baseName) && !options.matchPattern(relPath)) {
        return;
      }

      let depth = 0;
      for (let i = 0; i < relFromSearch.length; i++) {
        if (relFromSearch.charCodeAt(i) === 47) depth++;
      }
      candidates.push({ relPath, depth });

      if (candidates.length >= MAX_RG_GLOB_CANDIDATES) {
        stoppedEarly = true;
        terminateChild();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (settled || stoppedEarly) return;
      pending += chunk;
      let newlineIndex = pending.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = pending.slice(0, newlineIndex).replace(/\r$/, '');
        pending = pending.slice(newlineIndex + 1);
        acceptLine(line);
        if (stoppedEarly) break;
        newlineIndex = pending.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderrText.length < 4096) {
        stderrText += chunk;
      }
    });

    child.on('error', () => {
      finishResolve(null);
    });

    child.on('close', (code) => {
      if (abortFailure) {
        finishReject(abortFailure);
        return;
      }
      if (!stoppedEarly && pending.length > 0) {
        acceptLine(pending.replace(/\r$/, ''));
        pending = '';
      }
      if (code === 0 || code === 1 || stoppedEarly || (code === 2 && sawOutputLine)) {
        candidates.sort((a, b) => a.depth - b.depth || a.relPath.localeCompare(b.relPath));
        finishResolve(candidates.slice(0, options.maxResults).map((item) => item.relPath));
        return;
      }
      if (code === 2 && !stderrText.trim()) {
        finishResolve([]);
        return;
      }
      finishResolve(null);
    });
  });
}

/** `grepWithRipgrep` 入参。 */
export interface RipgrepGrepOptions {
  readonly target: string;
  readonly isFile: boolean;
  readonly relBase: string;
  readonly pattern: string;
  readonly includeFilter?: string;
  readonly matchInclude?: (str: string) => boolean;
  readonly maxMatches: number;
  readonly maxLineBytes: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

interface RgJsonTextOrBytes {
  readonly text?: string;
  readonly bytes?: string;
}

interface RgJsonMatchMessage {
  readonly type?: string;
  readonly data?: {
    readonly path?: RgJsonTextOrBytes;
    readonly lines?: RgJsonTextOrBytes;
    readonly line_number?: number;
  };
}

function decodeRgField(field: RgJsonTextOrBytes | undefined): string | null {
  if (!field) return null;
  if (typeof field.text === 'string') return field.text;
  if (typeof field.bytes === 'string') {
    return Buffer.from(field.bytes, 'base64').toString('utf8');
  }
  return null;
}

/**
 * 使用 `rg --json` 执行大小写不敏感的字面量全文搜索。
 *
 * 前置约束与设计取舍：
 * - 固定传 `-e <pattern> -- <target>` 与 `shell: false`，彻底隔离用户输入，防止 `--pre=...` 等参数注入；
 * - 强制 `--fixed-strings --ignore-case --no-config --no-follow`，保持与现有 `grep` 字面量、沙箱边界一致；
 * - 通过流式解析 JSON Lines 精确复现 `maxLineBytes`、`maxOutputBytes` 与 `maxMatches` 预算控制，
 *   任一限制触发或收到 `AbortSignal` 时立即终止子进程；
 * - 当 `rg` 不可用或未产生有效输出即异常退出时返回 `null`，由调用方回退纯 Node 实现。
 */
export async function grepWithRipgrep(options: RipgrepGrepOptions): Promise<string[] | null> {
  if (options.signal?.aborted) {
    throw new AbortError();
  }

  const rgBin = resolveRipgrepBinary();
  if (!rgBin) {
    return null;
  }

  const cwd = options.isFile ? path.dirname(options.target) : options.target;
  const rgTarget = options.isFile ? path.basename(options.target) : '.';

  const args: string[] = [
    '--json',
    '--no-config',
    '--fixed-strings',
    '--ignore-case',
    '--hidden',
    '--no-follow',
    '--color',
    'never',
  ];

  if (!options.isFile) {
    for (const dir of IGNORED_SCAN_DIRECTORIES) {
      args.push('-g', `!${dir}`, '-g', `!${dir}/**`);
    }
    if (
      options.includeFilter &&
      isSafeRgGlob(options.includeFilter) &&
      (!options.includeFilter.includes('/') || options.target === options.relBase)
    ) {
      args.push('--iglob', options.includeFilter);
    }
  }

  args.push('-e', options.pattern, '--', rgTarget);

  // 单行 JSON 缓冲保护上限：覆盖极端转义场景（\uXXXX 最坏 6 倍膨胀）与元数据包裹。
  const maxJsonLineBytes = options.maxLineBytes * 6 + 65_536;

  return new Promise<string[] | null>((resolve, reject) => {
    const child = spawn(rgBin, args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const matches: string[] = [];
    let outputBytes = 0;
    let pending = '';
    let stderrText = '';
    let sawValidJson = false;
    let settled = false;
    let stoppedEarly = false;
    let childClosed = false;
    let terminalError: Error | null = null;
    let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      options.signal?.removeEventListener('abort', onAbort);
      if (closeFallbackTimer !== null) {
        clearTimeout(closeFallbackTimer);
        closeFallbackTimer = null;
      }
    };

    const finishResolve = (value: string[] | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const terminateChild = (): void => {
      try {
        child.kill();
      } catch {
        /* 子进程已退出时忽略 kill 异常 */
      }
    };

    const failWithError = (err: Error): void => {
      if (terminalError) return;
      terminalError = err;
      terminateChild();
      // 等待子进程 close 释放 cwd 目录句柄后再 reject，避免 Windows 立即删临时目录报 EPERM；
      // 若子进程异常不退出，1s 兜底定时器确保调用方不会永久挂起。
      if (childClosed) {
        finishReject(err);
        return;
      }
      closeFallbackTimer = setTimeout(() => {
        finishReject(err);
      }, 1000);
      closeFallbackTimer.unref?.();
    };

    const onAbort = (): void => {
      failWithError(new AbortError());
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleJsonLine = (line: string): void => {
      if (!line || settled || stoppedEarly || terminalError) return;
      let parsed: RgJsonMatchMessage;
      try {
        parsed = JSON.parse(line) as RgJsonMatchMessage;
      } catch {
        return;
      }
      sawValidJson = true;

      if (parsed.type !== 'match' || !parsed.data) return;

      const matchedPathText = decodeRgField(parsed.data.path);
      const rawLineText = decodeRgField(parsed.data.lines);
      const lineNumber = parsed.data.line_number;
      if (matchedPathText === null || rawLineText === null || typeof lineNumber !== 'number') {
        return;
      }

      const fullPath = path.resolve(cwd, matchedPathText);
      const relPath = path.relative(options.relBase, fullPath).replace(/\\/g, '/');

      if (options.matchInclude && !options.isFile) {
        const baseName = path.basename(fullPath);
        if (!options.matchInclude(baseName) && !options.matchInclude(relPath)) {
          return;
        }
      }

      const cleanLine = rawLineText.replace(/\r?\n$/, '');
      if (Buffer.byteLength(cleanLine, 'utf-8') > options.maxLineBytes) {
        failWithError(new ToolError(`Search line exceeds ${options.maxLineBytes} byte limit`));
        return;
      }

      const matchLine = `${relPath}:${lineNumber}: ${cleanLine.trim()}`;
      const bytes = Buffer.byteLength(matchLine, 'utf-8') + (matches.length > 0 ? 1 : 0);
      if (outputBytes + bytes > options.maxOutputBytes) {
        failWithError(new ToolError(`Search results exceed ${options.maxOutputBytes} byte limit`));
        return;
      }

      matches.push(matchLine);
      outputBytes += bytes;

      if (matches.length >= options.maxMatches) {
        stoppedEarly = true;
        terminateChild();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (settled || stoppedEarly || terminalError) return;
      pending += chunk;
      let newlineIndex = pending.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = pending.slice(0, newlineIndex).replace(/\r$/, '');
        pending = pending.slice(newlineIndex + 1);
        handleJsonLine(line);
        if (settled || stoppedEarly || terminalError) return;
        newlineIndex = pending.indexOf('\n');
      }
      if (Buffer.byteLength(pending, 'utf-8') > maxJsonLineBytes) {
        failWithError(new ToolError(`Search line exceeds ${options.maxLineBytes} byte limit`));
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderrText.length < 4096) {
        stderrText += chunk;
      }
    });

    child.on('error', () => {
      childClosed = true;
      if (terminalError) {
        finishReject(terminalError);
      } else {
        finishResolve(null);
      }
    });

    child.on('close', (code) => {
      childClosed = true;
      if (terminalError) {
        finishReject(terminalError);
        return;
      }
      if (!stoppedEarly && pending.length > 0) {
        handleJsonLine(pending.replace(/\r$/, ''));
        pending = '';
        if (terminalError) {
          finishReject(terminalError);
          return;
        }
      }
      if (code === 0 || code === 1 || stoppedEarly || (code === 2 && sawValidJson)) {
        finishResolve(matches);
        return;
      }
      if (code === 2 && !stderrText.trim()) {
        finishResolve([]);
        return;
      }
      finishResolve(null);
    });
  });
}
