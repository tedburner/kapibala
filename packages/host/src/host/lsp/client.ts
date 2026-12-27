/**
 * @fileoverview 最小 LSP 客户端：Content-Length JSON-RPC over stdio，单次 didOpen 收集诊断。
 *
 * 硬边界：
 * - 请求超时、子进程异常、协议帧损坏都归为一次失败，由服务层熔断，不重试；
 * - stdout 缓冲与单帧大小均有上限，防止异常服务器撑爆内存；
 * - shutdown/exit 后强制 kill，绝不遗留服务器进程。
 */

import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExternalLaunchEnv } from '../external/env.js';
import { redactCommonSecrets } from '../redaction.js';
import { toFileUri } from './registry.js';
import type { LspDiagnostic } from './types.js';

/** 诊断收集结果；`diagnostics` 已按严重度与数量裁剪。 */
export interface LspClientResult {
  semanticText?: string;
  diagnostics: LspDiagnostic[];
}

/** 单次诊断请求参数。 */
export interface LspDiagnoseRequest {
  semantic?: {
    action: 'definition' | 'references' | 'symbols' | 'hover';
    line: number;
    column: number;
    query?: string;
  };
  binary: string;
  args: readonly string[];
  projectRoot: string;
  filePath: string;
  languageId: string;
  content: string;
  timeoutMs: number;
  extraPathDirs?: readonly string[];
  signal?: AbortSignal;
}

/** 单帧上限 512 KiB；超过视为协议损坏。 */
const MAX_FRAME = 512 * 1024;
/** stdout 累积缓冲上限；超过立即失败。 */
const MAX_BUFFER = 2 * 1024 * 1024;

/**
 * Windows 先用有界 `taskkill /t`，POSIX 对本客户端单独创建的进程组发送终止信号；失败后回退单进程。
 */
export function terminateProcessTree(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'kill'>,
  platform: NodeJS.Platform = process.platform,
  runTaskkill: typeof spawnSync = spawnSync,
  ownsProcessGroup = false,
): void {
  if (platform === 'win32' && typeof child.pid === 'number') {
    try {
      const result = runTaskkill('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        timeout: 2_000,
        env: buildExternalLaunchEnv({ platform }).env,
      });
      if (!result.error && result.status === 0) return;
    } catch {
      /* taskkill 启动失败时退回单进程 kill。 */
    }
  }
  try {
    if (ownsProcessGroup && platform !== 'win32' && child.pid) {
      process.kill(-child.pid, 'SIGKILL');
      return;
    }
  } catch {
    /* 进程组不可用时仍尝试结束已启动的进程。 */
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* 进程已退出。 */
  }
}

/** 按 Content-Length 读取完整消息体；无完整帧时返回 undefined。 */
function readFrame(buffer: Buffer): { body: string; rest: Buffer } | undefined {
  const headerEnd = buffer.indexOf('\r\n\r\n');
  if (headerEnd < 0) return undefined;
  const header = buffer.subarray(0, headerEnd).toString('ascii');
  const match = /Content-Length:\s*(\d+)/iu.exec(header);
  if (!match) throw new Error('LSP frame missing Content-Length');
  const length = Number(match[1]);
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_FRAME)
    throw new Error('LSP frame exceeds the size limit');
  const start = headerEnd + 4;
  if (buffer.byteLength < start + length) return undefined;
  return {
    body: buffer.subarray(start, start + length).toString('utf8'),
    rest: buffer.subarray(start + length),
  };
}

/** 将 JSON 消息编码为 LSP 帧。 */
function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body]);
}

/**
 * 核对 LSP 推送的文档 URI 是否指向本次请求文件。
 *
 * Windows 上部分语言服务器会输出小写盘符或百分号编码冒号（`file:///c%3A/...`），
 * 仅做字符串等值会误判失配并导致诊断超时；此处通过 `fileURLToPath` + `realpathSync.native` 归一比对。
 */
function matchesFileUri(candidateUri: string, expectedUri: string, expectedPath: string): boolean {
  if (candidateUri === expectedUri) return true;
  try {
    const candidatePath = fileURLToPath(candidateUri);
    const normalize = (p: string): string => {
      let resolved: string;
      try {
        resolved = fs.realpathSync.native(p);
      } catch {
        resolved = p;
      }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return normalize(candidatePath) === normalize(expectedPath);
  } catch {
    return false;
  }
}

/** 把 LSP 诊断压缩为协议安全的摘要；丢弃源码片段与未知字段。 */
function summarize(diagnostics: ReadonlyArray<Record<string, unknown>>): LspDiagnostic[] {
  const severityName = (value: unknown): LspDiagnostic['severity'] => {
    if (value === 1) return 'error';
    if (value === 2) return 'warning';
    if (value === 3) return 'information';
    return 'hint';
  };
  return diagnostics
    .slice(0, 64)
    .map((diagnostic) => {
      const range =
        diagnostic.range && typeof diagnostic.range === 'object'
          ? (diagnostic.range as { start?: { line?: unknown; character?: unknown } })
          : {};
      const line =
        typeof range.start?.line === 'number' && range.start.line >= 0
          ? Math.floor(range.start.line) + 1
          : 1;
      const character =
        typeof range.start?.character === 'number' && range.start.character >= 0
          ? Math.floor(range.start.character) + 1
          : 1;
      const message =
        typeof diagnostic.message === 'string'
          ? Array.from(diagnostic.message.replace(/\s+/gu, ' ')).slice(0, 240).join('')
          : 'Diagnostic';
      return {
        severity: severityName(diagnostic.severity),
        line,
        character,
        message,
      };
    })
    .filter((diagnostic) => diagnostic.severity === 'error' || diagnostic.severity === 'warning')
    .slice(0, 20);
}

/**
 * 启动语言服务器、打开文档并等待首次 `publishDiagnostics`。stdout 关闭后不再等待无法抵达的诊断。
 *
 * @throws 服务器缺失、超时、协议损坏或提前退出时抛错；由服务层统一熔断。
 */
export async function collectDiagnostics(request: LspDiagnoseRequest): Promise<LspClientResult> {
  request.signal?.throwIfAborted();
  return new Promise<LspClientResult>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    const ownsProcessGroup = process.platform !== 'win32';
    try {
      child = spawn(request.binary, [...request.args], {
        cwd: request.projectRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildExternalLaunchEnv({ extraPathDirs: request.extraPathDirs }).env,
        detached: ownsProcessGroup,
        shell: false,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let settled = false;
    const uri = toFileUri(request.filePath);
    const finish = (error?: Error, diagnostics?: LspDiagnostic[], semanticText?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      try {
        child.stdin.end();
      } catch {
        /* 已关闭。 */
      }
      terminateProcessTree(child, process.platform, spawnSync, ownsProcessGroup);
      if (error) reject(error);
      else resolve({ diagnostics: diagnostics ?? [], semanticText });
    };
    const timer = setTimeout(
      () => finish(new Error('LSP diagnostics timed out')),
      Math.max(500, request.timeoutMs),
    );
    const onAbort = () => finish(new Error('LSP diagnostics cancelled'));
    const onServerClosed = () =>
      finish(new Error('LSP server exited before publishing diagnostics'));
    request.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error) => finish(error));
    // exit 可能早于 stdout 上最后一帧；以读取端结束为准，也覆盖仅关闭 stdout 的启动器。
    child.stdout.once('end', onServerClosed);
    child.once('close', onServerClosed);
    child.stderr.on('data', () => {
      /* 诊断日志不进入上下文。 */
    });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.byteLength > MAX_BUFFER) {
        finish(new Error('LSP stdout exceeded the buffer limit'));
        return;
      }
      try {
        while (true) {
          const frame = readFrame(buffer);
          if (!frame) break;
          buffer = frame.rest;
          const message = JSON.parse(frame.body) as {
            result?: unknown;
            error?: { code?: number };
            id?: unknown;
            method?: unknown;
            params?: unknown;
          };
          if (message.method === undefined && message.error) {
            finish(Object.assign(new Error('LSP request failed'), { code: message.error.code }));
            return;
          }
          if (message.id === 2 && message.method === undefined && request.semantic) {
            const text = JSON.stringify(message.result ?? null, (_, value) => {
              if (typeof value !== 'string') return value;
              if (value.startsWith('file:')) {
                const rel = path.relative(request.projectRoot, fileURLToPath(value));
                return rel.startsWith('..') || path.isAbsolute(rel) ? '[external]' : rel;
              }
              return value.replaceAll(request.projectRoot, '[workspace]');
            });
            finish(undefined, [], redactCommonSecrets(text));
            return;
          }
          if (message.id === 1 && message.method === undefined) {
            // initialize 响应；随后发送 initialized 与 didOpen。
            child.stdin.write(encodeFrame({ jsonrpc: '2.0', method: 'initialized', params: {} }));
            child.stdin.write(
              encodeFrame({
                jsonrpc: '2.0',
                method: 'textDocument/didOpen',
                params: {
                  textDocument: {
                    uri,
                    languageId: request.languageId,
                    version: 1,
                    text: request.content,
                  },
                },
              }),
            );
            const q = request.semantic;
            if (q) {
              const symbols = q.action === 'symbols';
              const method = symbols
                ? q.query
                  ? 'workspace/symbol'
                  : 'textDocument/documentSymbol'
                : `textDocument/${q.action}`;
              const params =
                symbols && q.query
                  ? { query: q.query }
                  : {
                      textDocument: { uri },
                      ...(!symbols
                        ? { position: { line: q.line - 1, character: q.column - 1 } }
                        : {}),
                      ...(q.action === 'references'
                        ? { context: { includeDeclaration: true } }
                        : {}),
                    };
              child.stdin.write(encodeFrame({ jsonrpc: '2.0', id: 2, method, params }));
            }
            continue;
          }
          if (!request.semantic && message.method === 'textDocument/publishDiagnostics') {
            const params = message.params as
              | { uri?: unknown; diagnostics?: ReadonlyArray<Record<string, unknown>> }
              | undefined;
            if (
              typeof params?.uri === 'string' &&
              matchesFileUri(params.uri, uri, request.filePath)
            ) {
              finish(undefined, summarize(params.diagnostics ?? []));
              return;
            }
          }
        }
      } catch (error) {
        finish(error as Error);
      }
    });
    child.stdin.on('error', () => {
      /* 服务器提前关闭 stdin 时由 stdout 结束或超时收口。 */
    });
    child.stdin.write(
      encodeFrame({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          processId: process.pid,
          rootUri: toFileUri(request.projectRoot),
          capabilities: { textDocument: { publishDiagnostics: {} } },
          workspaceFolders: [{ uri: toFileUri(request.projectRoot), name: 'workspace' }],
        },
      }),
    );
  });
}
