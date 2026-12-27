/**
 * @fileoverview Plan Mode 正交权限硬闸与 `exit_plan_mode` 审批退出闭环。
 *
 * 设计取舍：
 * - `PlanPermissionMode` 与 `SessionMode`（Approval/Auto/FullAccess）正交：进入 Plan 不覆盖用户原本的
 *   执行模式，批准计划后本 Turn 内即时放宽为 `default`，下一次模型调用立即拿回完整工具面；
 * - 双闸门 Fail-Closed：工具面仅暴露显式登记的内置只读工具（所有 `mcp__*` 工具默认不可见，不轻信服务端
 *   `readOnlyHint`）；执行面 `run_command` 仅放行 `commandClass === 'read'`，`spawn_agent` 仅允许只读派生；
 * - 计划正文作为会话审批载荷传递，不在用户仓库落盘临时计划文件；无人值守场景拒绝进入 Plan 模式。
 */

import { ToolError } from '../../errors/index.js';
import type { EventLogger } from '../../extensibility/logging/index.js';
import type { ModelProfile } from '../../models/index.js';
import type { ToolDefinition } from '../../types/index.js';
import type { ShellCommandClass } from '../shell/command-class.js';
import { type Tool, defineTool, toToolDefinition } from '../tools/index.js';
import { filterToolsForModel } from '../tools/model-visibility.js';
import { type PermissionRule, type SessionMode, visibleTools } from './permissions.js';

/** 与 `SessionMode` 正交的规划权限轴；`plan` 表示当前处于物理只读规划硬闸。 */
export type PlanPermissionMode = 'default' | 'plan';

/** 无人值守或非交互会话来源；此类场景严禁进入 Plan 模式。 */
export type PlanModeOrigin = 'interactive' | 'cron' | 'im' | 'headless' | 'subagent';

/** 模型调用 `exit_plan_mode` 提交的结构化计划载荷。 */
export interface PlanSubmission {
  readonly title: string;
  readonly summary: string;
  readonly planMarkdown: string;
}

/** 用户对提交计划的审批裁决结果。 */
export interface PlanReviewDecision {
  readonly decision: 'approve' | 'revise' | 'cancel';
  /** 退回改稿时附带的逐条意见或补充约束。 */
  readonly feedback?: string;
  /** 用户在审批卡中直接改写后的计划正文。 */
  readonly revisedPlan?: string;
}

/** 宿主注册的计划审批回调；未注册时 `exit_plan_mode` 不会暴露给模型。 */
export type PlanReviewHandler = (
  submission: PlanSubmission,
  signal?: AbortSignal,
) => Promise<PlanReviewDecision>;

/**
 * Plan 模式下显式允许进入模型工具面的内置只读工具白名单（Fail-Closed）。
 * 新增只读内置工具必须显式登记于此，否则在 Plan 模式下不可见。
 */
export const PLAN_MODE_READONLY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  'read_file',
  'memory_read',
  'process_output',
  'list_agents',
  'wait_agent',
  'cron_list',
  'load_skill',
  'glob',
  'grep',
  'web_fetch',
  'ask_question',
  'lsp_query',
  'history_list',
  'history_search',
  'history_read',
  'history_query',
  'browser_snapshot',
  'browser_console',
  'browser_network',
  'browser_screenshot',
  'board_list',
  'run_command',
  'exit_plan_mode',
]);

/** 工具面过滤选项。 */
export interface PlanToolFilterOptions {
  /** 宿主是否注册了计划审批处理器；为 false 时不向模型暴露 `exit_plan_mode`。 */
  readonly hasPlanReviewHandler?: boolean;
  /** 用户显式授信为只读的额外工具名集合（绝不自动信任服务端自述字段）。 */
  readonly trustedReadOnlyTools?: ReadonlySet<string>;
}

/** 判断指定会话来源是否允许进入 Plan 模式；无人值守场景一律拒绝。 */
export function canEnterPlanMode(origin: PlanModeOrigin): boolean {
  return origin === 'interactive';
}

/** 统一解析当前有效规划权限轴：显式 `plan` 或旧版 `SessionMode === 'Plan'` 均视为处于硬闸。 */
export function resolveEffectivePlanMode(
  sessionMode: SessionMode,
  permissionMode?: PlanPermissionMode,
): PlanPermissionMode {
  if (permissionMode === 'plan' || sessionMode === 'Plan') return 'plan';
  return 'default';
}

/** 判断单个工具在 Plan 模式下是否允许出现在模型 schema 中（Fail-Closed）。 */
export function isToolAllowedInPlanMode(
  toolName: string,
  options?: PlanToolFilterOptions,
): boolean {
  if (toolName === 'exit_plan_mode') return options?.hasPlanReviewHandler === true;
  if (toolName.startsWith('mcp__')) {
    return options?.trustedReadOnlyTools?.has(toolName) === true;
  }
  if (PLAN_MODE_READONLY_TOOL_ALLOWLIST.has(toolName)) return true;
  return options?.trustedReadOnlyTools?.has(toolName) === true;
}

/**
 * Plan 模式工具面闸门：处于 `plan` 时仅保留白名单工具与显式授信工具；
 * `default` 时隐藏 `exit_plan_mode`。
 */
export function filterToolsForPlanMode<
  T extends { readonly name: string; readonly metadata?: Tool['metadata'] },
>(tools: readonly T[], permissionMode: PlanPermissionMode, options?: PlanToolFilterOptions): T[] {
  if (permissionMode === 'default') {
    return tools.filter((tool) => tool.name !== 'exit_plan_mode');
  }
  return tools.filter((tool) => {
    if (tool.name !== 'exit_plan_mode' && options?.trustedReadOnlyTools?.has(tool.name))
      return true;
    if (tool.metadata?.source && tool.metadata.source !== 'builtin') return false;
    return isToolAllowedInPlanMode(tool.name, options);
  });
}

/**
 * Plan 模式执行面闸门：`run_command` 仅放行风险分类器判定为纯 `read` 的命令；
 * 含重定向、命令替换、写副作用或未知风险的命令一律拒绝。
 */
export function isPlanModeCommandAllowed(commandClass?: ShellCommandClass): boolean {
  return commandClass === 'read';
}

/** 结合 `SessionMode` 与正交 `PlanPermissionMode` 计算当前循环步可见工具列表。 */
export function resolveLoopVisibleTools(
  tools: readonly Tool[],
  sessionMode: SessionMode,
  permissionRules: readonly PermissionRule[],
  permissionMode?: PlanPermissionMode,
  options?: PlanToolFilterOptions,
): Tool[] {
  const effectivePlanMode = resolveEffectivePlanMode(sessionMode, permissionMode);
  const visibilityMode: SessionMode = effectivePlanMode === 'plan' ? 'Plan' : sessionMode;
  return filterToolsForPlanMode(
    visibleTools(tools, visibilityMode, permissionRules),
    effectivePlanMode,
    options,
  );
}

/** 结合 `SessionMode` 与正交 `PlanPermissionMode` 构建单步模型工具定义列表。 */
export function buildLoopToolDefinitions(
  tools: readonly Tool[],
  config: {
    readonly getMode: () => SessionMode;
    readonly permissionRules: readonly PermissionRule[];
    readonly getPermissionMode?: () => PlanPermissionMode;
    readonly hasPlanReviewHandler?: boolean;
    readonly modelProfile?: Pick<ModelProfile, 'provider' | 'modelName' | 'supportsVision'>;
  },
): ToolDefinition[] {
  return filterToolsForModel(
    resolveLoopVisibleTools(
      tools,
      config.getMode(),
      config.permissionRules,
      config.getPermissionMode?.(),
      { hasPlanReviewHandler: config.hasPlanReviewHandler },
    ),
    config.modelProfile,
  ).map(toToolDefinition);
}

/** `createExitPlanModeTool` 构造选项。 */
export interface CreateExitPlanModeToolOptions {
  readonly reviewHandler: PlanReviewHandler;
  /** 用户批准计划后同步调用，用于本 Turn 内即时将 `permissionMode` 放宽为 `default`。 */
  readonly onApproved: (submission: PlanSubmission, decision: PlanReviewDecision) => void;
  /** 审批裁决完成后的审计钩子（只传标量与摘要，严禁落盘正文）。 */
  readonly onDecisionAudit?: (
    decision: PlanReviewDecision['decision'],
    titleLength: number,
  ) => void;
  /** 可选结构化审计日志入口；配置后自动发射 `permission.plan_exit_decided` 与 `permission.plan_mode_changed`。 */
  readonly eventLogger?: EventLogger;
}

/** `exit_plan_mode` 工具返回结构。 */
export interface ExitPlanModeOutput {
  readonly status: 'approved' | 'revise' | 'cancelled';
  readonly message: string;
}

/**
 * 创建 `exit_plan_mode` 内置工具：提交结构化计划并阻塞等待用户审批，
 * 批准后本 Turn 内即时放宽工具面直接进入执行，退回时携带用户批注继续规划。
 */
export function createExitPlanModeTool(options: CreateExitPlanModeToolOptions): Tool {
  return defineTool({
    name: 'exit_plan_mode',
    description:
      'Submit the completed implementation plan for user approval and exit read-only Plan Mode. Only call this once research is finished and the plan is ready to execute.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short plan title.' },
        summary: { type: 'string', description: 'Concise 1-3 sentence executive summary.' },
        planMarkdown: {
          type: 'string',
          description: 'Full structured implementation plan in Markdown.',
        },
      },
      required: ['title', 'summary', 'planMarkdown'],
      additionalProperties: false,
    },
    metadata: {
      permissions: ['fs:read'],
      dangerous: false,
    },
    async execute(input, context): Promise<ExitPlanModeOutput> {
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
      const planMarkdown = typeof input.planMarkdown === 'string' ? input.planMarkdown.trim() : '';
      if (!title || !planMarkdown) {
        throw new ToolError('exit_plan_mode requires non-empty title and planMarkdown.');
      }
      const submission: PlanSubmission = {
        title: title.slice(0, 200),
        summary: summary.slice(0, 1000),
        planMarkdown: planMarkdown.slice(0, 64_000),
      };
      const result = await options.reviewHandler(submission, context.signal);
      options.onDecisionAudit?.(result.decision, submission.title.length);
      void options.eventLogger
        ?.recordAudit({
          level: 'info',
          domain: 'host.permission',
          event: 'permission.plan_exit_decided',
          sessionId: context.sessionId ?? 'plan',
          fields: { decision: result.decision },
        })
        .catch(() => {});
      if (result.decision === 'approve') {
        context.signal?.throwIfAborted();
        await options.onApproved(submission, result);
        void options.eventLogger
          ?.recordAudit({
            level: 'info',
            domain: 'host.permission',
            event: 'permission.plan_mode_changed',
            sessionId: context.sessionId ?? 'plan',
            fields: { decision: 'approve', decisionSource: 'plan' },
          })
          .catch(() => {});
        const note = result.revisedPlan
          ? `\n\nApproved with user revisions:\n${result.revisedPlan}`
          : result.feedback
            ? `\n\nUser note: ${result.feedback}`
            : '';
        return {
          status: 'approved',
          message: `Plan approved. Plan Mode is now exited. The previous permission policy applies. Proceed with implementation.${note}`,
        };
      }
      if (result.decision === 'revise') {
        return {
          status: 'revise',
          message: `Plan returned for revision (still in Plan Mode). User feedback:\n${result.feedback?.trim() || 'Please refine the plan.'}`,
        };
      }
      return {
        status: 'cancelled',
        message:
          'Plan approval cancelled by user (still in Plan Mode). Wait for further user instructions.',
      };
    },
  });
}
