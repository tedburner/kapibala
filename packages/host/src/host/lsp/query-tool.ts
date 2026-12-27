/**
 * @fileoverview 面向 Agent 的主动只读 LSP 查询工具（`lsp_query`）。
 *
 * 设计取舍：
 * - 支持 `diagnostics`（单文件与有界目录扫描）、`definition`、`references`、`hover`、`symbols`、`status`；
 * - 所有文件访问强制走 `PathSandbox` 与 `lstatSync().isFile()` 常规文件校验（拒绝 FIFO/套接字/符号链接逃逸）；
 * - 遇到语言服务器瞬态 `ContentModified (-32801)` 时执行有界指数退避重试，超时或故障绝不伪造“0 错误”。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  type EventLogger,
  PathSandbox,
  type Tool,
  ToolError,
  defineTool,
  globTool,
  readBoundedSkillText,
} from '@kiturone/kapibala';
import type { LspDiagnosticsStore } from './diagnostics-stream.js';
import { supportsLanguageServer } from './registry.js';
import type { LspService } from './service.js';

/** 单次批量诊断最多扫描的文件数。 */
export const MAX_LSP_QUERY_FILES = 20;
/** 单次 `lsp_query` 返回文本硬上限（16 KiB）。 */
const MAX_LSP_OUTPUT_CHARS = 16_384;
/** `ContentModified (-32801)` 最大重试次数。 */
const MAX_CONTENT_MODIFIED_RETRIES = 5;

/** 语义查询位置结果。 */
export interface LspLocationMatch {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly preview?: string;
}

/** 可插拔的语义导航后端（用于真实 LSP 或测试注入）。 */
export interface LspSemanticProvider {
  query(input: {
    readonly action: 'definition' | 'references' | 'hover' | 'symbols';
    readonly filePath: string;
    readonly line: number;
    readonly column: number;
    readonly query?: string;
    readonly signal?: AbortSignal;
  }): Promise<string>;
}

/** `createLspQueryTool` 构造选项。 */
export interface CreateLspQueryToolOptions {
  readonly service: LspService;
  readonly executionRoot: string;
  readonly diagnosticsStore?: LspDiagnosticsStore;
  readonly semanticProvider?: LspSemanticProvider;
  readonly eventLogger?: EventLogger;
}

/**
 * 在目标行文本中解析 `symbol`（支持 `name#N` 出现次序）的 1-indexed 列号。
 * 标识符优先匹配词边界，匹配失败回退子串查找；未命中返回 1。
 */
export function resolveSymbolColumn(lineText: string, symbol?: string): number {
  if (!symbol || !symbol.trim()) {
    const firstNonSpace = lineText.search(/\S/);
    return firstNonSpace >= 0 ? firstNonSpace + 1 : 1;
  }
  const hashMatch = /^(.+)#(\d+)$/.exec(symbol.trim());
  const rawName = hashMatch ? hashMatch[1]! : symbol.trim();
  const occurrence = hashMatch ? Math.max(1, Number.parseInt(hashMatch[2]!, 10)) : 1;
  const escaped = rawName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawName);
  const pattern = isIdent ? new RegExp(`\\b${escaped}\\b`, 'g') : new RegExp(escaped, 'g');
  let count = 0;
  let match: RegExpExecArray | null = pattern.exec(lineText);
  while (match !== null) {
    count++;
    if (count === occurrence) return match.index + 1;
    match = pattern.exec(lineText);
  }
  const ciIndex = lineText.toLowerCase().indexOf(rawName.toLowerCase());
  return ciIndex >= 0 ? ciIndex + 1 : 1;
}

/** 对 `ContentModified (-32801)` 错误执行有界指数退避重试（50ms → 800ms）。 */
export async function retryOnContentModified<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let delayMs = 50;
  for (let attempt = 0; ; attempt++) {
    try {
      signal?.throwIfAborted();
      return await fn();
    } catch (err) {
      const code = (err as { code?: number })?.code;
      const msg = err instanceof Error ? err.message : String(err);
      const isModified =
        code === -32801 || msg.includes('-32801') || msg.includes('ContentModified');
      if (!isModified || attempt >= MAX_CONTENT_MODIFIED_RETRIES || signal?.aborted) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(800, delayMs * 2);
    }
  }
}

/** 校验目标为工作区内的常规可读文件并读取有界内容（≤ 512 KiB）。 */
async function readRegularWorkspaceFile(
  sandbox: PathSandbox,
  root: string,
  candidate: string,
  signal?: AbortSignal,
): Promise<{ absolute: string; relative: string; content: string }> {
  const safePath = sandbox.resolveSafePath(candidate);
  const absolute = fs.realpathSync.native(safePath);
  sandbox.resolveSafePath(absolute);
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile()) {
    throw new ToolError(`Refusing non-regular file for LSP query: ${candidate}`);
  }
  const relative = path.relative(root, absolute).split(path.sep).join('/');
  const content = await readBoundedSkillText(absolute, 512 * 1024, signal);
  return { absolute, relative, content };
}

function clampOutput(text: string): string {
  if (text.length <= MAX_LSP_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_LSP_OUTPUT_CHARS)}\n... [LSP output truncated at 16 KiB]`;
}

/** 创建面向 Agent 的 `lsp_query` 只读工具。 */
export function createLspQueryTool(options: CreateLspQueryToolOptions): Tool {
  const root = fs.realpathSync.native(options.executionRoot);
  const sandbox = new PathSandbox({ workspaceRoot: root });

  return defineTool({
    name: 'lsp_query',
    description:
      'Query language servers for read-only diagnostics, definitions, references, hover info, symbols, or server status. Never modifies files.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['diagnostics', 'definition', 'references', 'hover', 'symbols', 'status'],
        },
        file: { type: 'string', description: 'Relative file path inside the workspace.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of relative file paths for batch diagnostics (max 20).',
        },
        line: { type: 'number', description: '1-indexed line number for position queries.' },
        symbol: {
          type: 'string',
          description: 'Symbol name on the target line (supports name#N occurrence selector).',
        },
        query: { type: 'string', description: 'Symbol search query.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:read'], dangerous: false },
    async execute(input, context) {
      const startedAt = Date.now();
      const action = String(input.action ?? '') as
        | 'diagnostics'
        | 'definition'
        | 'references'
        | 'hover'
        | 'symbols'
        | 'status';

      const recordAudit = (ok: boolean, diagnosticCount = 0): void => {
        void options.eventLogger
          ?.recordAudit({
            level: 'info',
            domain: 'host.lsp',
            event: 'lsp.query_executed',
            sessionId: context.sessionId ?? 'lsp',
            fields: {
              action,
              ok,
              durationMs: Date.now() - startedAt,
              diagnosticCount,
            },
          })
          .catch(() => {});
      };

      try {
        context.signal?.throwIfAborted();
        if (action === 'status') {
          const snap = options.service.snapshot();
          recordAudit(true, 0);
          return snap;
        }

        if (action === 'diagnostics') {
          const targets: string[] = [];
          if (typeof input.file === 'string' && input.file.trim()) targets.push(input.file.trim());
          if (Array.isArray(input.files)) {
            for (const f of input.files) {
              if (typeof f === 'string' && f.trim()) targets.push(f.trim());
            }
          }
          if (targets.length === 0) {
            throw new ToolError('lsp_query diagnostics requires file or files.');
          }
          const expanded = new Set<string>();
          for (const target of targets.slice(0, MAX_LSP_QUERY_FILES)) {
            if (!/[*?]/u.test(target)) {
              expanded.add(target);
              continue;
            }
            const matches = await globTool.execute(
              { pattern: target },
              { ...context, rootDir: root },
            );
            if (typeof matches === 'string' && matches !== 'No matching files found.')
              for (const match of matches.split('\n')) expanded.add(match);
            if (expanded.size >= MAX_LSP_QUERY_FILES) break;
          }
          const uniqueTargets = [...expanded].slice(0, MAX_LSP_QUERY_FILES);
          let succeeded = 0;
          if (!uniqueTargets.length) throw new ToolError('No matching files');
          const sections: string[] = [];
          let totalDiags = 0;

          for (const target of uniqueTargets) {
            try {
              const { absolute, relative, content } = await readRegularWorkspaceFile(
                sandbox,
                root,
                target,
                context.signal,
              );
              if (!supportsLanguageServer(relative)) {
                sections.push(`${relative}: no language server registered for this file type.`);
                continue;
              }
              const outcome = await retryOnContentModified(
                () =>
                  options.service.diagnose(absolute, content, {
                    executionRoot: root,
                    activeQuery: true,
                    signal: context.signal,
                  }),
                context.signal,
              );
              context.signal?.throwIfAborted();
              if (outcome.skipped) {
                const incomplete = options.service.renderIncomplete(relative, outcome.skipped);
                sections.push(incomplete ?? `${relative}: skipped (${outcome.skipped})`);
                continue;
              }
              succeeded++;
              totalDiags += outcome.diagnostics.length;
              options.diagnosticsStore?.updateFile(relative, outcome.diagnostics);
              if (outcome.diagnostics.length === 0) {
                sections.push(`${relative}: OK (0 diagnostics)`);
              } else {
                const rendered = options.service.renderForModel(relative, outcome.diagnostics);
                if (rendered) sections.push(rendered);
              }
            } catch {
              context.signal?.throwIfAborted();
              sections.push(
                `${path.basename(target)}: error (file or language service unavailable)`,
              );
            }
          }
          const ok = succeeded === uniqueTargets.length;
          recordAudit(ok, totalDiags);
          return {
            text: clampOutput(sections.join('\n\n')),
            status: ok ? 'ok' : succeeded ? 'partial' : 'failed',
            ...(succeeded ? { diagnosticCount: totalDiags } : {}),
          };
        }

        const file = typeof input.file === 'string' ? input.file.trim() : '';
        if (!file) throw new ToolError(`lsp_query ${action} requires a file path.`);
        const { absolute, content } = await readRegularWorkspaceFile(
          sandbox,
          root,
          file,
          context.signal,
        );
        const lines = content.split('\n');
        const line =
          typeof input.line === 'number' && Number.isFinite(input.line)
            ? Math.max(1, Math.min(lines.length, Math.trunc(input.line)))
            : 1;
        const column = resolveSymbolColumn(
          lines[line - 1] ?? '',
          typeof input.symbol === 'string' ? input.symbol : undefined,
        );
        if (!options.semanticProvider) {
          const result = await retryOnContentModified(
            () =>
              options.service.diagnose(absolute, content, {
                executionRoot: root,
                signal: context.signal,
                activeQuery: true,
                semantic: {
                  action,
                  line,
                  column,
                  query: typeof input.query === 'string' ? input.query : undefined,
                },
              }),
            context.signal,
          );
          context.signal?.throwIfAborted();
          if (result.skipped || result.semanticText === undefined)
            throw new ToolError(`LSP query incomplete (${result.skipped ?? 'unavailable'})`);
          recordAudit(true);
          return { text: clampOutput(result.semanticText) };
        }
        const text = await retryOnContentModified(
          () =>
            options.semanticProvider!.query({
              action,
              filePath: absolute,
              line,
              column,
              query: typeof input.query === 'string' ? input.query : undefined,
              signal: context.signal,
            }),
          context.signal,
        );
        recordAudit(true, 0);
        return { text: clampOutput(text) };
      } catch (err) {
        recordAudit(false, 0);
        context.signal?.throwIfAborted();
        throw new ToolError(
          err instanceof ToolError && err.message.startsWith('LSP query incomplete')
            ? err.message
            : 'LSP query failed',
        );
      }
    },
  });
}
