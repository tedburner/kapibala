import { describe, expect, it, vi } from 'vitest';
import {
  AgentLoop,
  HookRegistry,
  PermissionPolicy,
  type PlanPermissionMode,
  ToolExecutor,
  ToolRegistry,
  canEnterPlanMode,
  createExitPlanModeTool,
  filterToolsForPlanMode,
  isPlanModeCommandAllowed,
} from '../src/index.js';
import type {
  CanonicalMessage,
  ModelEvent,
  ModelProvider,
  ModelRequest,
  ToolResultBlock,
} from '../src/index.js';

describe('v0.1.19 M1: Plan Mode 正交权限硬闸与 exit_plan_mode 闭环', () => {
  it('双闸门 Fail-Closed：隐藏写工具与未授信 MCP 工具，仅在注册处理器时暴露 exit_plan_mode', () => {
    const tools = [
      { name: 'read_file' },
      { name: 'write_file' },
      { name: 'edit_file' },
      { name: 'lsp_query' },
      { name: 'history_search' },
      { name: 'board_list' },
      { name: 'board_claim' },
      { name: 'mcp__github__list_issues' },
      { name: 'exit_plan_mode' },
    ];

    const withoutHandler = filterToolsForPlanMode(tools, 'plan', {
      hasPlanReviewHandler: false,
    }).map((t) => t.name);
    expect(withoutHandler).toEqual(['read_file', 'lsp_query', 'history_search', 'board_list']);

    const withHandler = filterToolsForPlanMode(tools, 'plan', {
      hasPlanReviewHandler: true,
    }).map((t) => t.name);
    expect(withHandler).toContain('exit_plan_mode');
    expect(withHandler).not.toContain('write_file');
    expect(withHandler).not.toContain('board_claim');
    expect(withHandler).not.toContain('mcp__github__list_issues');

    const defaultMode = filterToolsForPlanMode(tools, 'default', {
      hasPlanReviewHandler: true,
    }).map((t) => t.name);
    expect(defaultMode).not.toContain('exit_plan_mode');
    expect(defaultMode).toContain('write_file');
  });

  it('执行面闸门：Plan 模式放行纯 read 命令、拦截写/网络/未知命令，并拒绝所有 MCP 调用', () => {
    expect(isPlanModeCommandAllowed('read')).toBe(true);
    expect(isPlanModeCommandAllowed('workspace-write')).toBe(false);
    expect(isPlanModeCommandAllowed('network')).toBe(false);
    expect(isPlanModeCommandAllowed(undefined)).toBe(false);

    const policy = new PermissionPolicy();
    expect(
      policy.decide({
        mode: 'Plan',
        toolName: 'exit_plan_mode',
        capabilities: ['fs:read'],
        dangerous: false,
      }).decision,
    ).toBe('allow');

    expect(
      policy.decide({
        mode: 'Plan',
        toolName: 'run_command',
        capabilities: ['exec'],
        dangerous: true,
        commandClass: 'workspace-write',
        shell: { command: 'rm -rf dist', interpreter: 'bash', cwd: '/tmp' },
      }),
    ).toEqual({ decision: 'deny', source: 'plan' });

    expect(
      policy.decide({
        mode: 'Plan',
        toolName: 'mcp__demo__read',
        capabilities: ['fs:read'],
        dangerous: false,
      }),
    ).toEqual({ decision: 'deny', source: 'plan' });

    expect(canEnterPlanMode('interactive')).toBe(true);
    expect(canEnterPlanMode('cron')).toBe(false);
    expect(canEnterPlanMode('im')).toBe(false);
    expect(canEnterPlanMode('headless')).toBe(false);
  });

  it('exit_plan_mode 批准后同一 Turn 下一轮模型调用立即拿回写工具', async () => {
    let permissionMode: PlanPermissionMode = 'plan';
    const seenToolNamesPerStep: string[][] = [];
    const audit = vi.fn();

    const registry = new ToolRegistry();
    registry.register({
      name: 'read_file',
      description: 'read',
      parameters: { type: 'object', properties: {} },
      metadata: { permissions: ['fs:read'] },
      async execute() {
        return { output: 'ok' };
      },
    });
    registry.register({
      name: 'write_file',
      description: 'write',
      parameters: { type: 'object', properties: {} },
      metadata: { permissions: ['fs:write'] },
      async execute() {
        return { output: 'written' };
      },
    });
    registry.register(
      createExitPlanModeTool({
        reviewHandler: async () => ({ decision: 'approve' }),
        onApproved: () => {
          permissionMode = 'default';
        },
        onDecisionAudit: audit,
      }),
    );

    let stepIndex = 0;
    const provider: ModelProvider = {
      name: 'mock',
      async *create(request: ModelRequest): AsyncIterable<ModelEvent> {
        stepIndex++;
        seenToolNamesPerStep.push((request.tools ?? []).map((t) => t.name));
        if (stepIndex === 1) {
          const planInput = {
            title: '实现计划',
            summary: '两步完成',
            planMarkdown: '1. 读取\n2. 写入',
          };
          yield { type: 'tool_call_start', id: 'call-plan', name: 'exit_plan_mode' };
          yield {
            type: 'tool_call_delta',
            id: 'call-plan',
            argumentChunk: JSON.stringify(planInput),
          };
          yield {
            type: 'tool_call_finish',
            id: 'call-plan',
            name: 'exit_plan_mode',
            input: planInput,
          };
          yield {
            type: 'message_stop',
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
          return;
        }
        yield { type: 'text_delta', text: 'Plan approved and ready to write.' };
        yield {
          type: 'message_stop',
          usage: { promptTokens: 20, completionTokens: 8, totalTokens: 28 },
        };
      },
      assembleToolResults(results: ToolResultBlock[]): CanonicalMessage[] {
        return [{ id: `tr-${stepIndex}`, role: 'tool', content: results }];
      },
    };

    const hooks = new HookRegistry();
    const executor = new ToolExecutor({
      tools: registry,
      hooks,
      rootDir: process.cwd(),
      mode: () => (permissionMode === 'plan' ? 'Plan' : 'Auto'),
    });
    const loop = new AgentLoop({
      provider,
      executor,
      tools: registry,
      hooks,
      getMode: () => 'Auto',
      getPermissionMode: () => permissionMode,
      hasPlanReviewHandler: true,
    });

    const history: CanonicalMessage[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: '请先给计划' }] },
    ];
    for await (const _event of loop.run(history)) {
      /* drain */
    }

    expect(seenToolNamesPerStep).toHaveLength(2);
    expect(seenToolNamesPerStep[0]).toEqual(['read_file', 'exit_plan_mode']);
    expect(seenToolNamesPerStep[1]).toEqual(['read_file', 'write_file']);
    expect(permissionMode).toBe('default');
    expect(audit).toHaveBeenCalledWith('approve', 4);
  });

  it('用户取消 exit_plan_mode 返回 cancelled 而非抛错，避免误触发连续错误熔断', async () => {
    const tool = createExitPlanModeTool({
      reviewHandler: async () => ({ decision: 'cancel' }),
      onApproved: vi.fn(),
    });
    const res = (await tool.execute(
      { title: 'T', summary: 'S', planMarkdown: '1. step' },
      { signal: new AbortController().signal, rootDir: process.cwd() },
    )) as { status: string };
    expect(res.status).toBe('cancelled');
  });
});
