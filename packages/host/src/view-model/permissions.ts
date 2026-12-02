/**
 * 权限规则与审批批次视图模型（0 Node 内置依赖，供桌面渲染层与本地协议共用）。
 */

/** 权限规则生效作用域。 */
export type ViewPermissionRuleScope = 'session' | 'project' | 'global';

/** 权限规则动作（冲突取最严：`deny > ask > allow`）。 */
export type ViewPermissionRuleEffect = 'allow' | 'deny';

/** 权限风险类别（与 Core `ShellCommandClass` 同词表）。 */
export type ViewPermissionRiskClass =
  | 'read'
  | 'workspace-write'
  | 'vcs-write'
  | 'network'
  | 'destructive'
  | 'escape'
  | 'unknown';

/** 展示与管理用的单条权限规则快照。 */
export interface ViewPermissionRule {
  readonly id: string;
  readonly scope: ViewPermissionRuleScope;
  readonly action: string;
  readonly resource: string;
  readonly effect: ViewPermissionRuleEffect;
  readonly maxClass: ViewPermissionRiskClass;
  readonly createdAt?: number;
  readonly note?: string;
}

/** 审批卡自动推导出的建议持久化规则预览。 */
export interface ViewSuggestedPermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly maxClass: ViewPermissionRiskClass;
}

/** 单次审批或批次子项的影响面摘要。 */
export interface ViewApprovalImpact {
  readonly writes: readonly string[];
  readonly network: boolean;
}

/** `P2.1` 同批同类合并审批卡中的单条子调用明细。 */
export interface ViewApprovalBatchItem {
  readonly id: string;
  readonly toolName: string;
  readonly summary: string;
  readonly impact: ViewApprovalImpact;
}

/** 本地/协议审批请求展示模型（含建议规则与可选批次明细）。 */
export interface ViewApprovalRequest {
  readonly approvalId: string;
  readonly toolName: string;
  readonly target: string;
  readonly sessionAllowed: boolean;
  readonly projectRuleAllowed?: boolean;
  readonly riskClass?: ViewPermissionRiskClass;
  readonly suggestedRule?: ViewSuggestedPermissionRule;
  readonly impact?: ViewApprovalImpact;
  readonly batchItems?: readonly ViewApprovalBatchItem[];
  readonly expiresAt: number;
}

/** 当前工作区 `.kapibala/permissions.json` 的信任与 SHA-256 摘要确认状态。 */
export interface ViewPermissionProjectStatus {
  readonly exists: boolean;
  readonly trusted: boolean;
  readonly approved: boolean;
  readonly currentSha256?: string;
  readonly approvedSha256?: string;
  readonly strippedHighRiskCount: number;
  readonly rules: readonly ViewPermissionRule[];
}

/** 三级权限规则聚合快照（全局、项目、当前会话及项目摘要确认状态）。 */
export interface ViewPermissionRulesSnapshot {
  readonly globalRules: readonly ViewPermissionRule[];
  readonly projectRules: readonly ViewPermissionRule[];
  readonly sessionRules: readonly ViewPermissionRule[];
  readonly projectStatus: ViewPermissionProjectStatus;
}
