import { KapibalaError } from '../../../errors/index.js';
import {
  type BackgroundProcessOutput,
  isValidBackgroundProcessHandleId,
} from '../../../runtime/process/index.js';
import { type Tool, defineTool } from '../index.js';

/** `process_output` 工具输入；仅接受当前会话生成的不透明 `proc_<8hex>` 句柄。 */
export interface ProcessOutputInput {
  [key: string]: unknown;
  handle_id: string;
  tail_lines?: number;
}

/** `process_kill` 工具输入；仅接受当前会话生成的不透明 `proc_<8hex>` 句柄。 */
export interface ProcessKillInput {
  [key: string]: unknown;
  handle_id: string;
}

/**
 * 只读检查本会话受管后台子进程状态、退出码与脱敏尾部输出（019 §7.2）。
 * 严格校验 `handle_id` 格式，绝不接受裸 OS PID 或跨会话访问。
 */
export const processOutputTool: Tool<ProcessOutputInput, BackgroundProcessOutput> = defineTool({
  name: 'process_output',
  description:
    'Inspect the status, exit code, and redacted tail output of a background process started by run_command(run_in_background: true) in this session. Only accepts opaque proc_<8hex> handles (never raw OS PIDs).',
  metadata: {
    source: 'builtin',
    readOnlyHint: true,
    permissions: ['fs:read'],
  },
  parameters: {
    type: 'object',
    properties: {
      handle_id: {
        type: 'string',
        description:
          'Opaque handle ID (proc_<8hex>) returned by run_command(run_in_background: true).',
      },
      tail_lines: {
        type: 'integer',
        minimum: 1,
        maximum: 2000,
        description: 'Maximum number of trailing log lines to return (default 200).',
      },
    },
    required: ['handle_id'],
  },
  validateInput(input) {
    if (typeof input.handle_id !== 'string' || !isValidBackgroundProcessHandleId(input.handle_id)) {
      return {
        valid: false,
        message: 'handle_id 必须为合法的 proc_<8hex> 后台进程句柄（禁止传入裸数字 PID）。',
      };
    }
    if (
      input.tail_lines !== undefined &&
      (!Number.isInteger(input.tail_lines) || input.tail_lines < 1 || input.tail_lines > 2000)
    ) {
      return {
        valid: false,
        message: 'tail_lines 必须为 1–2000 的整数。',
      };
    }
    return { valid: true };
  },
  async execute(input, ctx) {
    if (!ctx.processRegistry) {
      throw new KapibalaError('Background process registry unavailable', {
        code: 'PROCESS_REGISTRY_UNAVAILABLE',
        retryPolicy: 'never',
        safeMessage: '当前会话未启用后台进程登记表。',
      });
    }
    return ctx.processRegistry.readOutput(input.handle_id, {
      ...(input.tail_lines !== undefined ? { tailLines: input.tail_lines } : {}),
    });
  },
});

/**
 * 终止本会话拥有的指定后台子进程整棵进程树（复用 `stopProcessTree` / `forceProcessTree`）。
 * 严格校验 `handle_id` 格式，绝不接受裸 OS PID。
 */
export const processKillTool: Tool<
  ProcessKillInput,
  {
    handleId: string;
    status: string;
    exitCode?: number | null;
    signal?: string | null;
    endedAt?: number;
  }
> = defineTool({
  name: 'process_kill',
  description:
    'Terminate a background process tree owned by this session using its opaque proc_<8hex> handle (never raw OS PIDs).',
  metadata: {
    source: 'builtin',
    readOnlyHint: false,
    permissions: ['exec'],
  },
  parameters: {
    type: 'object',
    properties: {
      handle_id: {
        type: 'string',
        description:
          'Opaque handle ID (proc_<8hex>) returned by run_command(run_in_background: true).',
      },
    },
    required: ['handle_id'],
  },
  validateInput(input) {
    if (typeof input.handle_id !== 'string' || !isValidBackgroundProcessHandleId(input.handle_id)) {
      return {
        valid: false,
        message: 'handle_id 必须为合法的 proc_<8hex> 后台进程句柄（禁止传入裸数字 PID）。',
      };
    }
    return { valid: true };
  },
  async execute(input, ctx) {
    if (!ctx.processRegistry) {
      throw new KapibalaError('Background process registry unavailable', {
        code: 'PROCESS_REGISTRY_UNAVAILABLE',
        retryPolicy: 'never',
        safeMessage: '当前会话未启用后台进程登记表。',
      });
    }
    const killed = await ctx.processRegistry.kill(input.handle_id);
    return {
      handleId: killed.handleId,
      status: killed.status,
      ...(killed.exitCode !== undefined ? { exitCode: killed.exitCode } : {}),
      ...(killed.signal !== undefined ? { signal: killed.signal } : {}),
      ...(killed.endedAt !== undefined ? { endedAt: killed.endedAt } : {}),
    };
  },
});

/** 后台进程管理内置工具对（随 `run_command` 配套注册）。 */
export const processTools: Tool[] = [
  processOutputTool as unknown as Tool,
  processKillTool as unknown as Tool,
];
