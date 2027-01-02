/**
 * @fileoverview v0.1.18 宿主增量 RPC 处理模块（`run.steer`、`gtd.*`、`settings.setAutoReview`）。
 *
 * 设计取舍：将 v0.1.18 新增宿主分发逻辑收拢在独立文件，避免膨胀 `desktop-host.ts`。
 */

import type { EventLogger } from '@kiturone/kapibala';
import { loadSettings, mutateGlobalSettings, v0117HostApi } from '@kiturone/kapibala-host/internal';
import type { Output, Params } from '../../shared/contracts.js';

/** v0.1.18 宿主处理器上下文窄接口。 */
export interface V0118HostContext {
  readonly homeDir: string;
  readonly logger: EventLogger;
  enqueueSteer(params: Params<'run.steer'>): Promise<boolean>;
}

/**
 * 承载 GTD 稀疏账本服务与 Auto-Review 全局设置的轻量控制器。
 */
export class V0118HostController {
  private readonly gtdLedger: InstanceType<typeof v0117HostApi.GtdLedgerService>;

  constructor(private readonly ctx: V0118HostContext) {
    this.gtdLedger = new v0117HostApi.GtdLedgerService({
      homeDir: ctx.homeDir,
      logger: ctx.logger,
    });
  }

  /** 将中途纠偏指令注入指定原生会话的 `AgentLoop` 工具边界队列。 */
  async handleRunSteer(params: Params<'run.steer'>): Promise<Output<'run.steer'>> {
    return { accepted: await this.ctx.enqueueSteer(params) };
  }

  /** 读取当前 GTD 稀疏账本完整快照。 */
  handleGtdGetState(): Output<'gtd.getState'> {
    return this.gtdLedger.getState();
  }

  /** 原子更新单个会话的 GTD 水位线字段。 */
  handleGtdPatch(params: Params<'gtd.patch'>): Output<'gtd.patch'> {
    const entry = this.gtdLedger.patchSession(params.sessionId, {
      ...(params.settledAt !== undefined ? { settledAt: params.settledAt } : {}),
      ...(params.viewedAt !== undefined ? { viewedAt: params.viewedAt } : {}),
      ...(params.snoozeUntil !== undefined ? { snoozeUntil: params.snoozeUntil } : {}),
    });
    return { entry: entry ?? null };
  }

  /** 读取当前全局 `autoReview` 守卫配置（仅全局层，缺省关闭）。 */
  handleGetAutoReview(): Output<'settings.getAutoReview'> {
    const cfg = loadSettings({ homeDir: this.ctx.homeDir, includeProject: false }).settings
      .autoReview;
    return {
      enabled: Boolean(cfg?.enabled),
      advisorModelId: cfg?.advisorModelId ?? null,
    };
  }

  /** 持久化全局 `autoReview` 守卫配置（仅允许修改全局层，项目层不可弱化）。 */
  handleSetAutoReview(params: Params<'settings.setAutoReview'>): Output<'settings.setAutoReview'> {
    let savedAdvisor: string | null = null;
    mutateGlobalSettings(
      (current) => {
        const nextAdvisor =
          params.advisorModelId === null
            ? undefined
            : (params.advisorModelId ?? current.autoReview?.advisorModelId);
        savedAdvisor = nextAdvisor ?? null;
        current.autoReview = {
          enabled: params.enabled,
          ...(nextAdvisor ? { advisorModelId: nextAdvisor } : {}),
        };
      },
      { homeDir: this.ctx.homeDir },
    );
    return {
      enabled: params.enabled,
      advisorModelId: savedAdvisor,
    };
  }
}
