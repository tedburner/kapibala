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

it.each(['Auto', 'FullAccess'] as const)(
  'AgentSession 在 %s 下展示与执行共用 Plan 限制，撤销处理器立即生效',
  async (mode) => {
    const { AgentSession, defineTool, createRunCommandTool, detectShell } = await import(
      '../src/index.js'
    );
    const { ScriptedProvider } = await import('./helpers/mock.js');
    // Windows 也可能优先使用 Git Bash，按实际解释器选择纯读命令。
    const shell = detectShell({ cwd: process.cwd() });
    const command = shell.kind === 'pwsh' || shell.kind === 'powershell' ? 'Get-Location' : 'pwd';
    const provider = new ScriptedProvider([
      [
        {
          type: 'tool_call_finish',
          id: 'r',
          name: 'run_command',
          input: { command },
        },
        {
          type: 'tool_call_finish',
          id: 'w',
          name: 'mock_write',
          input: {},
        },
        { type: 'message_stop' },
      ],
      [
        {
          type: 'tool_call_finish',
          id: 'b',
          name: 'run_command',
          input: { command, run_in_background: true },
        },
        { type: 'message_stop' },
      ],
      [{ type: 'text_delta', text: 'ok' }, { type: 'message_stop' }],
    ]);
    const session = new AgentSession({
      mode,
      workspaceRoot: process.cwd(),
      defaultProfile: {
        id: 'mock',
        name: 'mock',
        provider: 'openai-compatible',
        modelName: 'mock',
        baseURL: 'http://localhost',
        apiKeyEnv: 'NONE',
      },
      defaultProvider: provider,
    });
    const execute = vi.fn(async () => 'ok');
    const seen: string[][] = [];
    try {
      for (const [name, perm] of [
        ['mock_write', 'fs:write'],
        ['third_party', 'fs:read'],
      ] as const)
        session.tools.register(
          defineTool({
            name,
            description: name,
            parameters: { type: 'object' },
            metadata: { permissions: [perm] },
            execute,
          }),
          { source: name === 'mock_write' ? 'builtin' : 'plugin' },
        );
      session.tools.register(createRunCommandTool(shell));
      session.setPlanReviewHandler(async () => ({ decision: 'cancel' }));
      const retired = session.tools.resolve('exit_plan_mode');
      session.setPlanReviewHandler(undefined);
      await session.setPermissionMode('plan');
      await expect(
        retired.execute(
          { title: 'old', summary: 'old', planMarkdown: 'old' },
          { signal: new AbortController().signal, rootDir: process.cwd() },
        ),
      ).rejects.toThrow('PLAN_REVIEW_EXPIRED');
      session.hooks.on('model:before', async (_, req) => {
        seen.push(req.tools?.map((t) => t.name) ?? []);
        return req;
      });
      const results = [];
      for (const prompt of ['inspect', 'background']) {
        for await (const event of session.run(prompt))
          if (event.type === 'tool_finish') results.push(event);
      }
      expect(execute).not.toHaveBeenCalled();
      expect(seen[0]).toEqual(['run_command']);
      expect(results).toEqual([
        expect.objectContaining({ id: 'r', isError: false }),
        expect.objectContaining({
          id: 'w',
          isError: true,
          result: expect.stringContaining('PERMISSION_DENIED'),
        }),
        expect.objectContaining({
          id: 'b',
          isError: true,
          result: expect.stringContaining('PERMISSION_DENIED'),
        }),
      ]);
      session.setPlanReviewHandler(async () => ({ decision: 'cancel' }));
    } finally {
      await session.destroy();
    }
  },
);

it('规划状态只沿会话分支的因果链继承，切回主分支不放宽权限', async () => {
  const { AgentSession, SessionManager } = await import('../src/index.js');
  const { ScriptedProvider } = await import('./helpers/mock.js');
  const fs = await import('node:fs');
  const home = fs.mkdtempSync(
    (await import('node:path')).join((await import('node:os')).tmpdir(), 'plan-branch-'),
  );
  const manager = new SessionManager({ workspaceRoot: home, homeDirectory: home });
  const handle = await manager.create();
  const session = new AgentSession({
    store: handle.store,
    workspaceRoot: home,
    conversationId: handle.conversationId,
    defaultProvider: new ScriptedProvider([]),
    defaultProfile: {
      id: 'local',
      name: 'test',
      provider: 'openai-compatible',
      modelName: 'fixture',
      apiKeyEnv: 'NONE',
      baseURL: 'http://localhost',
    },
  });
  try {
    await session.init();
    await session.setPermissionMode('plan');
    const state = await handle.store.loadState();
    await handle.store.createBranch('other', state.records.at(-1)!.recordId);
    await session.restoreBranch('other');
    expect(session.getPermissionMode()).toBe('plan');
    await session.setPermissionMode('default');
    await session.restoreBranch('main');
    expect(session.getPermissionMode()).toBe('plan');
    await session.restoreBranch('other');
    expect(session.getPermissionMode()).toBe('default');
  } finally {
    await session.destroy();
    await handle.release();
    await manager.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it.each(['Auto', 'FullAccess'] as const)('计划获批后同一回合恢复 %s 执行写工具', async (mode) => {
  const { AgentSession, defineTool } = await import('../src/index.js');
  const { ScriptedProvider } = await import('./helpers/mock.js');
  const provider = new ScriptedProvider([
    [
      {
        type: 'tool_call_finish',
        id: 'proposal',
        name: 'exit_plan_mode',
        input: { title: 't', summary: 's', planMarkdown: 'm' },
      },
      { type: 'message_stop' },
    ],
    [
      {
        type: 'tool_call_finish',
        id: 'after',
        name: 'write_file',
        input: { path: 'fixture.txt', content: 'ok' },
      },
      { type: 'message_stop' },
    ],
    [{ type: 'text_delta', text: 'done' }, { type: 'message_stop' }],
  ]);
  const session = new AgentSession({
    mode,
    workspaceRoot: process.cwd(),
    defaultProfile: {
      id: 'mock',
      name: 'mock',
      provider: 'openai-compatible',
      modelName: 'mock',
      baseURL: 'http://localhost',
      apiKeyEnv: 'NONE',
    },
    defaultProvider: provider,
  });
  const execute = vi.fn(async () => 'ok');
  session.tools.register(
    defineTool({
      name: 'write_file',
      description: 'write',
      parameters: { type: 'object' },
      metadata: { permissions: ['fs:write'] },
      execute,
    }),
  );
  const review = vi.fn(async () => ({ decision: 'approve' as const }));
  session.setPlanReviewHandler(review);
  try {
    await session.setPermissionMode('plan');
    for await (const _ of session.run('do it')) {
    }
    expect(review).toHaveBeenCalledOnce();
    expect(session.getPermissionMode()).toBe('default');
    expect(session.getMode()).toBe(mode);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await session.destroy();
  }
});
