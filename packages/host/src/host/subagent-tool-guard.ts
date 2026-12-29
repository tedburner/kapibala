import type { SubagentRunnerContext, Tool } from '@kiturone/kapibala';

/** 保留工具自身的审批身份与策略，最终参数通过宿主附加限制后才交给原执行器。 */
export function guardSubagentTool(tool: Tool, guard: SubagentRunnerContext['guardTool']): Tool {
  if (!guard) return tool;
  return {
    ...tool,
    async execute(input, ctx) {
      guard(tool.name, input);
      return tool.execute(input, ctx);
    },
  };
}
