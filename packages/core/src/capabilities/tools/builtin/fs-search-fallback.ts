import fs from 'node:fs';
import path from 'node:path';
import { AbortError, ToolError } from '../../../errors/index.js';
import { IGNORED_SCAN_DIRECTORIES } from './ripgrep.js';

/**
 * 纯 Node 广度优先文件枚举兜底：当 `rg` 不可用或启动失败时接管 `glob`，
 * 逐层排序保证根目录与浅层目标文件优先命中。
 */
export function globWithNodeFallback(options: {
  searchRoot: string;
  relBase: string;
  matchPattern: (str: string) => boolean;
  maxResults: number;
  signal?: AbortSignal;
}): string[] {
  const results: string[] = [];
  const queue: string[] = [options.searchRoot];

  while (queue.length > 0 && results.length < options.maxResults) {
    if (options.signal?.aborted) throw new AbortError();
    const currentDir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subDirs: string[] = [];
    const files: string[] = [];
    for (const entry of entries) {
      if (IGNORED_SCAN_DIRECTORIES.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        subDirs.push(entry.name);
      } else {
        files.push(entry.name);
      }
    }
    files.sort((a, b) => a.localeCompare(b));
    subDirs.sort((a, b) => a.localeCompare(b));

    for (const name of files) {
      const fullPath = path.join(currentDir, name);
      const relPath = path.relative(options.relBase, fullPath).replace(/\\/g, '/');
      if (options.matchPattern(name) || options.matchPattern(relPath)) {
        results.push(relPath);
        if (results.length >= options.maxResults) break;
      }
    }
    if (results.length >= options.maxResults) break;
    for (const dirName of subDirs) {
      queue.push(path.join(currentDir, dirName));
    }
  }

  return results;
}

/**
 * 纯 Node 流式字面量全文检索兜底：当 `rg` 不可用或启动失败时接管 `grep`，
 * 首块探测到 NUL 字节时跳过二进制文件，保持与 `rg` 一致的安全与预算边界。
 */
export async function grepWithNodeFallback(options: {
  target: string;
  isFile: boolean;
  relBase: string;
  pattern: string;
  matchInclude?: (str: string) => boolean;
  maxMatches: number;
  maxLineBytes: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}): Promise<string[]> {
  const needle = options.pattern.toLowerCase();
  const matches: string[] = [];
  let outputBytes = 0;

  async function searchFile(filePath: string): Promise<void> {
    if (matches.length >= options.maxMatches) return;
    const stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
    const relPath = path.relative(options.relBase, filePath).replace(/\\/g, '/');
    let lineNumber = 0;
    let pending = '';
    let skippingLongLine = false;
    let firstChunk = true;

    const inspectLine = (line: string): void => {
      lineNumber++;
      if (skippingLongLine || Buffer.byteLength(line, 'utf-8') > options.maxLineBytes) {
        skippingLongLine = false;
        if (line.toLowerCase().includes(needle)) {
          throw new ToolError(`Search line exceeds ${options.maxLineBytes} byte limit`);
        }
        return;
      }
      if (!line.toLowerCase().includes(needle)) return;
      const match = `${relPath}:${lineNumber}: ${line.trim()}`;
      const bytes = Buffer.byteLength(match, 'utf-8') + (matches.length > 0 ? 1 : 0);
      if (outputBytes + bytes > options.maxOutputBytes) {
        throw new ToolError(`Search results exceed ${options.maxOutputBytes} byte limit`);
      }
      matches.push(match);
      outputBytes += bytes;
    };

    try {
      for await (const chunk of stream) {
        if (options.signal?.aborted) throw new AbortError();
        if (firstChunk) {
          firstChunk = false;
          if (chunk.includes('\0')) return;
        }
        pending += chunk;
        let newlineIndex = pending.indexOf('\n');
        while (newlineIndex >= 0) {
          inspectLine(pending.slice(0, newlineIndex).replace(/\r$/, ''));
          pending = pending.slice(newlineIndex + 1);
          if (matches.length >= options.maxMatches) return;
          newlineIndex = pending.indexOf('\n');
        }
        if (Buffer.byteLength(pending, 'utf-8') > options.maxLineBytes) {
          if (pending.toLowerCase().includes(needle)) {
            throw new ToolError(`Search line exceeds ${options.maxLineBytes} byte limit`);
          }
          skippingLongLine = true;
          pending = needle.length > 1 ? pending.slice(1 - needle.length) : '';
        }
      }
      if (pending.length > 0) inspectLine(pending.replace(/\r$/, ''));
    } catch (error: unknown) {
      if (error instanceof AbortError || error instanceof ToolError) throw error;
      // 无法读取的文件不阻断其它搜索结果。
    } finally {
      stream.destroy();
    }
  }

  async function walk(dirPath: string): Promise<void> {
    if (matches.length >= options.maxMatches) return;
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (options.signal?.aborted) throw new AbortError();
      if (IGNORED_SCAN_DIRECTORIES.has(entry.name)) {
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else {
        if (options.matchInclude) {
          const relPath = path.relative(options.relBase, fullPath).replace(/\\/g, '/');
          if (!options.matchInclude(entry.name) && !options.matchInclude(relPath)) {
            continue;
          }
        }
        await searchFile(fullPath);
      }
      if (matches.length >= options.maxMatches) return;
    }
  }

  if (options.isFile) {
    await searchFile(options.target);
  } else {
    await walk(options.target);
  }

  return matches;
}
