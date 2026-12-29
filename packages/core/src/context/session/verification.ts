import { randomUUID } from 'node:crypto';
import type { CommandResult } from '../../capabilities/shell/tool.js';
import type { Tool } from '../../capabilities/tools/index.js';
import { ToolRegistry } from '../../capabilities/tools/registry.js';
import type { ToolResultBlock, ToolUseBlock } from '../../types/index.js';

/** 固定前台调用参数，结果直接取内置工具的原始返回值。钩子合成消息、修改参数和后台执行不能形成测试证据。 */
export function verificationTool(shell: Tool, command: string, assertCurrent: () => Promise<void>) {
  if (
    shell.name !== 'run_command' ||
    shell.metadata?.source !== 'builtin' ||
    !/^(?:node --test --test-reporter=tap|pnpm exec vitest run --reporter=json) \.\/[a-zA-Z0-9_/-][a-zA-Z0-9_./-]*\.[cm]?[jt]sx?$/.test(
      command,
    ) ||
    command.includes('..')
  )
    throw new Error('SWARM_SHELL_DENIED');
  const tools = new ToolRegistry();
  const call: ToolUseBlock = {
    type: 'tool_use',
    name: 'run_command',
    id: randomUUID(),
    input: { command, timeout_ms: 120000 },
  };
  let result: CommandResult | undefined;
  tools.register({
    ...shell,
    async execute(input, ctx) {
      if (
        input.command !== command ||
        input.timeout_ms !== 120000 ||
        Object.keys(input).length !== 2
      )
        throw new Error('SWARM_COMMAND_CHANGED');
      await assertCurrent();
      result = (await shell.execute({ command, timeout_ms: 120000 }, ctx)) as CommandResult;
      return result;
    },
  });
  return {
    tools,
    call,
    read: (reply: ToolResultBlock): CommandResult => {
      if (
        !result ||
        reply.execution?.hostError ||
        (reply.isError && reply.errorCode !== 'COMMAND_EXIT_NONZERO')
      )
        throw new Error(
          reply.errorCode === 'COMMAND_TIMEOUT' ? 'SWARM_TIMEOUT' : 'SWARM_CHECK_BLOCKED',
        );
      return result;
    },
  };
}
