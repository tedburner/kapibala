import path from 'node:path';
import {
  type LogLevel,
  type LogQueryFilter,
  clampLogQueryLimit,
  createDefaultLogSinks,
  queryLogEventsSync,
} from '@kiturone/kapibala';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

const VALID_LOG_LEVELS = new Set<LogLevel>(['trace', 'debug', 'info', 'warn', 'error']);

/**
 * 解析并校验 `/logs` 命令参数。
 *
 * 支持语法：`/logs [count] [--level debug|info|warn|error] [--domain <prefix>] [--session <id>] [--audit]`
 * - `strictCountRange = true`（命令目录前置校验）：要求显式 `count` 落在 `1..200`；
 * - `strictCountRange = false`（直接调用 `logsCommand`）：任意正整数自动限幅至 `1..200`。
 */
export function parseLogsCommandArgs(
  args: readonly string[],
  options: { readonly strictCountRange?: boolean } = {},
): { readonly filter?: LogQueryFilter; readonly error?: string } {
  let limit = 20;
  let countProvided = false;
  let minLevel: LogLevel | undefined;
  let domain: string | undefined;
  let sessionId: string | undefined;
  let auditOnly = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--audit') {
      auditOnly = true;
      continue;
    }
    if (token === '--level') {
      const next = args[++i]?.trim().toLowerCase();
      if (!next || !VALID_LOG_LEVELS.has(next as LogLevel)) {
        return { error: '--level 必须为 trace | debug | info | warn | error' };
      }
      minLevel = next as LogLevel;
      continue;
    }
    if (token === '--domain') {
      const next = args[++i]?.trim();
      if (!next || next.startsWith('--')) {
        return { error: '--domain 需要提供非空领域前缀（如 host.mcp 或 core.）' };
      }
      domain = next;
      continue;
    }
    if (token === '--session') {
      const next = args[++i]?.trim();
      if (!next || next.startsWith('--')) {
        return { error: '--session 需要提供会话 ID' };
      }
      sessionId = next;
      continue;
    }
    if (token.startsWith('-')) {
      return { error: `未知选项 '${token}'` };
    }
    if (countProvided) {
      return { error: '参数必须为范围内的正整数' };
    }
    if (!/^[1-9]\d*$/.test(token) || !Number.isSafeInteger(Number(token))) {
      return { error: '参数必须为范围内的正整数' };
    }
    const parsed = Number(token);
    if (options.strictCountRange && (parsed < 1 || parsed > 200)) {
      return { error: '参数必须为范围内的正整数' };
    }
    limit = clampLogQueryLimit(parsed);
    countProvided = true;
  }

  return {
    filter: {
      channel: auditOnly ? 'audit' : 'all',
      ...(minLevel ? { minLevel } : {}),
      ...(domain ? { domain } : {}),
      ...(sessionId ? { sessionId } : {}),
      limit,
    },
  };
}

/** 供 `COMMAND_CATALOG` 在派发前静态校验 `/logs` 参数合法性。 */
export function validateLogsCommandArgs(args: readonly string[]): string | undefined {
  return parseLogsCommandArgs(args, { strictCountRange: true }).error;
}

/**
 * 多维过滤查看最近 `1..200` 条（默认 20 条）系统运行与安全审计日志；按时间正序输出以便终端顺读最新尾部。
 * 仅只读分片文件，不触碰会话历史或发起模型请求。
 */
export const logsCommand: CommandHandler = (args, ctx) => {
  const parsed = parseLogsCommandArgs(args, { strictCountRange: false });
  if (parsed.error || !parsed.filter) {
    throw new Error(parsed.error ?? '日志参数无效');
  }
  const { operationSink } = createDefaultLogSinks(
    ctx.homeDir ? path.join(ctx.homeDir, '.kapibala') : undefined,
  );
  const kapibalaDir = path.dirname(operationSink.directory);
  const newestFirst = queryLogEventsSync(kapibalaDir, parsed.filter);
  const output = resolveCommandOutput(ctx);
  if (newestFirst.length === 0) {
    output.log('暂无符合筛选条件的运行或审计日志。');
    return;
  }
  const chronological = newestFirst.slice().reverse();
  for (const event of chronological) {
    const tags = [
      event.process ? `[${event.process}]` : '',
      event.domain ? `[${event.domain}]` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const tagPart = tags ? ` ${tags}` : '';
    output.log(
      `${event.timestamp} ${event.channel} ${event.level.toUpperCase()}${tagPart} ${event.event} ${JSON.stringify(event.fields)}`,
    );
  }
};
