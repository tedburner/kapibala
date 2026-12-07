/**
 * @fileoverview Fork 技能启动器装配：把 `context: fork` 技能接入普通子代理派发的两阶段事务。
 *
 * 边界：
 * - 受理即返回，父事务提交后才异步激活；宿主不得在工具调用内同步等待子代理终态；
 * - 回滚回调只清理已准备未激活的派发，不得触碰父会话已有产物；
 * - 派发上下文中的租约、工作区根与执行目录由宿主显式注入，不从模型输入推断。
 */

import type {
  AgentRuntime,
  SkillForkLauncher,
  SkillForkReceipt,
  WorkspaceLeaseCoordinator,
} from '@kiturone/kapibala';

/** 构造参数；`runtime` 只要求派发三方法，便于宿主复用同一运行时实例。 */
export interface ForkSkillLauncherOptions {
  runtime: Pick<AgentRuntime, 'prepareSpawn' | 'activateSpawn' | 'rollbackPreparedSpawn'>;
  leaseCoordinator: WorkspaceLeaseCoordinator;
  sessionId: string;
  workspaceRoot: string;
  executionCwd: string;
}

/**
 * 创建 Fork 技能启动器；CLI 与受管宿主共用同一事务语义，避免两套激活/回滚路径漂移。
 *
 * 前置约束：`runtime` 必须已完成构造并绑定与父会话相同的租约协调器；
 * 失败边界：`prepareSpawn` 抛错直接上抛，`load_skill` 将其转为工具错误，父事务不会感知半成品派发。
 */
export function createForkSkillLauncher(options: ForkSkillLauncherOptions): SkillForkLauncher {
  return async (request, toolContext): Promise<SkillForkReceipt> => {
    const snapshot = toolContext.forkSnapshot?.();
    const parentTools =
      toolContext.parentPolicy?.availableTools
        .map((tool) => (typeof tool === 'string' ? tool : tool.name))
        .filter((name): name is string => Boolean(name)) ?? [];
    // 技能 allowed-tools 只做收紧：与父可用工具求交，绝不扩大到父范围之外。
    const allowedTools = request.allowedTools
      ? parentTools.filter((name) => request.allowedTools!.includes(name))
      : parentTools;
    // 未声明 agent 且存在父快照时走缓存友好 Fork（父前缀逐字节一致）；
    // 否则退化为普通 custom 派生，但技能正文始终写入任务提示词，避免子代理无指令可依。
    const useFork = !request.agent && snapshot !== undefined;
    const prompt = `${request.prompt}\n\n<skill name="${request.skillName}">\n${request.body}\n</skill>`;
    const receipt = await options.runtime.prepareSpawn(
      {
        leaseCoordinator: options.leaseCoordinator,
        rootTaskId: toolContext.rootTaskId,
        sessionId: options.sessionId,
        branchId: toolContext.branchId ?? 'main',
        runId: toolContext.runId ?? 'run-default',
        toolCallId: toolContext.toolCallId ?? 'call-default',
        depth: toolContext.depth ?? 0,
        agentId: toolContext.agentId,
        workspaceRoot: options.workspaceRoot,
        executionCwd: options.executionCwd,
        parentPolicy: toolContext.parentPolicy,
        ...(snapshot ? { forkSnapshot: snapshot } : {}),
      },
      {
        description: `Skill fork: ${request.skillName}`,
        prompt,
        ...(request.agent
          ? {
              agent: request.agent,
              ...(request.allowedTools ? { allowedTools } : {}),
            }
          : { role: 'custom' as const, allowedTools }),
        ...(useFork ? { forkContext: true as const } : {}),
        mode: 'ephemeral',
      },
      snapshot,
    );
    if (toolContext.onCommitted) {
      toolContext.onCommitted(async () => {
        await options.runtime.activateSpawn(receipt.agentId);
      });
    } else {
      await options.runtime.activateSpawn(receipt.agentId);
    }
    if (toolContext.onRollback) {
      toolContext.onRollback(async () => {
        await options.runtime.rollbackPreparedSpawn(receipt.agentId);
      });
    }
    return { agentId: receipt.agentId };
  };
}
