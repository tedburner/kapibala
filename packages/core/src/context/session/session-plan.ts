import type { PermissionRule, SessionMode } from '../../capabilities/security/permissions.js';
import {
  type PlanModeOrigin,
  type PlanPermissionMode,
  type PlanReviewHandler,
  canEnterPlanMode,
  createExitPlanModeTool,
  isToolAllowedInPlanMode,
  resolveLoopVisibleTools,
} from '../../capabilities/security/plan-mode.js';
import type { Tool } from '../../capabilities/tools/index.js';
import type { ToolRegistry } from '../../capabilities/tools/registry.js';
import type { EventLogger } from '../../extensibility/logging/index.js';
import { NonInteractiveReadOnlyGuard } from '../../runtime/bots/read-only.js';
import { type SessionRecord, supportsSessionState } from '../session-store.js';
import type { MessageStore } from '../store/index.js';

/** 会话内只读状态与分支记录同步。先收紧再写盘，退出必须先成功写盘，写入失败保持只读。 */
export class SessionPlan {
  value: PlanPermissionMode = 'default';
  private registered?: Tool;
  private pending = Promise.resolve();
  private changed = false;
  private revision = 0;
  private readonly guard?: NonInteractiveReadOnlyGuard;
  constructor(
    private tools: ToolRegistry,
    private store: MessageStore | undefined,
    private logger: EventLogger,
    private invalidate: () => void,
    private mode: () => SessionMode,
    private exitLegacy: () => void,
    private sessionId: () => string,
    private origin: PlanModeOrigin = 'interactive',
    nonInteractiveReadOnly = false,
  ) {
    if (nonInteractiveReadOnly) this.guard = new NonInteractiveReadOnlyGuard();
  }
  get bound() {
    return this.registered !== undefined && this.tools.get('exit_plan_mode') === this.registered;
  }
  effective(): SessionMode {
    return this.value === 'plan' ? 'Plan' : this.mode();
  }
  restore(records: readonly SessionRecord[], force = false) {
    if (this.changed && !force) return;
    this.value =
      records.filter((r) => r.type === 'plan_state').at(-1)?.payload.permissionMode === 'plan'
        ? 'plan'
        : 'default';
  }
  visible(tools: readonly Tool[], rules: readonly PermissionRule[]) {
    const guard = this.guard;
    if (guard) tools = tools.filter((tool) => guard.allows(tool));
    return resolveLoopVisibleTools(
      this.effective() === 'Plan'
        ? tools.filter((t) => this.tools.sourceOf(t.name) === 'builtin')
        : tools,
      this.mode(),
      rules,
      this.value,
      { hasPlanReviewHandler: this.bound },
    );
  }
  deny(tool: Tool, input: Record<string, unknown>) {
    if (this.guard && !this.guard.allows(tool))
      return {
        code: 'PERMISSION_DENIED',
        message: '后台只读任务仅允许读取和检索项目文件',
        retryPolicy: 'never' as const,
      };
    if (this.effective() === 'Plan') {
      if (
        this.tools.sourceOf(tool.name) === 'builtin' &&
        isToolAllowedInPlanMode(tool.name, { hasPlanReviewHandler: this.bound }) &&
        !(tool.name === 'run_command' && input.run_in_background)
      )
        return;
    } else if (tool.name !== 'exit_plan_mode') return;
    return {
      code: 'PERMISSION_DENIED',
      message: 'Plan mode forbids this tool',
      retryPolicy: 'after_user_action' as const,
    };
  }
  flush() {
    return this.pending;
  }
  change(value: PlanPermissionMode): Promise<void> {
    if (value !== 'default' && value !== 'plan') throw new Error('INVALID_PLAN_MODE');
    if (value === 'plan' && !canEnterPlanMode(this.origin))
      throw new Error('INTERACTIVE_PLAN_REQUIRED');
    const rev = ++this.revision;
    this.changed = true;
    if (value === 'plan') {
      this.value = value;
      this.invalidate();
    }
    const persist = async () => {
      if (this.store && supportsSessionState(this.store)) {
        if (value === 'default' && this.mode() === 'Plan')
          await this.store.appendRecord('mode_state', { mode: 'Approval' });
        await this.store.appendRecord('plan_state', { permissionMode: value });
      }
      if (rev === this.revision) {
        this.value = value;
        if (value === 'default' && this.mode() === 'Plan') this.exitLegacy();
        this.invalidate();
      }
      await this.logger
        .recordAudit({
          level: 'info',
          domain: 'host.permission',
          event: 'permission.plan_mode_changed',
          sessionId: this.sessionId(),
          fields: { decision: value, decisionSource: 'plan' },
        })
        .catch(() => {});
    };
    const completion = this.pending.then(persist, persist);
    this.pending = completion;
    return completion;
  }
  bind(handler?: PlanReviewHandler) {
    if (handler && !canEnterPlanMode(this.origin)) throw new Error('INTERACTIVE_PLAN_REQUIRED');
    if (this.bound) this.tools.unregister('exit_plan_mode');
    this.registered = undefined;
    if (!handler) return;
    const tool = createExitPlanModeTool({
      reviewHandler: (submission, signal) => {
        if (this.registered !== tool || !this.bound || this.effective() !== 'Plan')
          throw new Error('PLAN_REVIEW_EXPIRED');
        return handler(submission, signal);
      },
      onApproved: async () => {
        if (this.registered !== tool || !this.bound || this.effective() !== 'Plan')
          throw new Error('PLAN_REVIEW_EXPIRED');
        await this.change('default');
      },
      eventLogger: this.logger,
    });
    this.tools.register(tool);
    this.registered = tool;
  }
}
