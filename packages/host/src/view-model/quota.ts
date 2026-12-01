/** 单个额度窗口。百分比缺省表示来源未提供；禁用窗口不参与余量计算。 */
export interface ViewQuotaWindow {
  readonly id: string;
  readonly period: 'five-hour' | 'weekly' | 'monthly' | 'other';
  /** 非标准窗口由来源提供展示名，界面可以按 period 翻译标准窗口。 */
  readonly label?: string;
  readonly state: 'available' | 'disabled';
  readonly remainingPercent?: number;
  /** 重置时间为 Unix 毫秒，来源未提供时缺省。 */
  readonly resetsAt?: number;
}

/** 一组共享计量窗口。同组模型共用额度，账号级组适用于该来源的全部模型。 */
export interface ViewQuotaGroup {
  readonly id: string;
  readonly label: string;
  readonly scope: 'account' | 'model-group' | 'model';
  /** 可用于匹配模型标识或名称的前缀，由适配器声明，界面无需了解厂商。 */
  readonly modelPrefixes?: readonly string[];
  readonly windows: readonly ViewQuotaWindow[];
}

/** 单个已配置来源的一次观测；没有配额数据时用查询状态表达，避免与 0% 混淆。 */
export interface ViewQuotaSnapshot {
  readonly observedAt: number;
  readonly refreshable: boolean;
  readonly groups: readonly ViewQuotaGroup[];
}

/** 只公开结构化额度与安全分类，原始进程输出和登录凭证留在宿主边界外。 */
export type ViewQuotaResult =
  | { readonly status: 'ok'; readonly snapshot: ViewQuotaSnapshot }
  | { readonly status: 'unsupported' | 'login_required' | 'unavailable' | 'failed' };
