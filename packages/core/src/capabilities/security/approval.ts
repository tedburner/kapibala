import { createHash, randomUUID } from 'node:crypto';
import type { ShellCommandClass } from '../shell/command-class.js';
import type { Capability, ToolExecutionIdentity } from '../tools/index.js';
import type { ShellScope } from './permissions.js';
import {
  type ApprovalBatchItem,
  type ApprovalImpact,
  type PermissionRuleEntry,
  type ScopedPermissionRuleEntry,
  type SuggestedPermissionRule,
  assertValidPermissionRule,
} from './rules.js';

/**
 * 人工审批的七选一结果。allow_once / deny_once 只作用于本次执行；
 * allow_session / deny_session 由执行器写入会话级结构化规则或精确指纹缓存（allow_session 还要求请求允许会话级缓存）；
 * allow_project / allow_global 放行本次调用并指示宿主把建议规则持久化到项目级（受 `maxClass <= workspace-write` 与信任门禁约束）或全局级；
 * cancel 表示放弃审批，一律拒绝且绝不进入缓存。
 */
export type ApprovalChoice =
  | 'allow_once'
  | 'allow_session'
  | 'allow_project'
  | 'allow_global'
  | 'deny_once'
  | 'deny_session'
  | 'cancel';

/**
 * 子代理向父会话冒泡人工审批时的来源身份快照。
 *
 * 约束：多层嵌套（root → A → B）冒泡时保留最内层实际发起调用的子代理身份，
 * 仅供宿主渲染来源提示与路由，不改变权限裁决逻辑或会话级审批缓存键。
 */
export interface SubagentApprovalOrigin {
  readonly agentId: string;
  readonly role: string;
  readonly description: string;
  readonly childSessionId?: string;
  readonly parentSessionId: string;
}

/** 宿主展示实际执行目标并取得人工选择；无通道视为非交互拒绝。 */
export interface ApprovalRequest {
  /** 仅执行器创建的内置审批可自动裁决。共享回执跨子代理包装保留，供执行器记录真实来源。 */
  readonly autoReview?: { eligible: boolean; layer?: 'floor' | 'judge' };
  /** 触发本次审批的工具调用 ID；结构化为流式事件时用于关联 `tool_call` 与 `approval_blocked`。 */
  readonly callId?: string;
  toolName: string;
  capabilities: readonly Capability[];
  input: Record<string, unknown>;
  rootDir: string;
  shell?: ShellScope;
  /**
   * 本次调用的外部执行身份；深度哈希纳入审批缓存键，断连重连或目录变更后旧会话批准自动失效。
   */
  executionIdentity?: ToolExecutionIdentity;
  /** 宿主是否允许本次请求写入会话级允许缓存；deny_session 的缓存不受此限制。 */
  sessionAllowed: boolean;
  /** 多目标文件写操作（如 `apply_patch`）静态提取的全部受影响工作区路径列表。 */
  readonly impactedPaths?: readonly string[];
  /** 本次调用的风险类别（用于审批卡风险标签与 `maxClass` 封顶校验）。 */
  readonly riskClass?: ShellCommandClass;
  /** 审批卡自动推导的建议记忆规则；无安全窄规则（如复合 shell 命令）时缺省。 */
  readonly suggestedRule?: SuggestedPermissionRule;
  /** 本次建议规则是否满足项目级持久化风险上限（`maxClass <= workspace-write`）；宿主仍需叠加项目信任校验。 */
  readonly projectRuleAllowed?: boolean;
  /** 本次审批的影响面摘要（写入路径集合与是否访问公网）。 */
  readonly impact?: ApprovalImpact;
  /** `P2.1` 同批同类合并审批的子调用明细列表；单次常规审批时缺省。 */
  readonly batchItems?: readonly ApprovalBatchItem[];
  /** 子代理冒泡审批时的最内层发起者身份；根会话直接调用时缺省。 */
  readonly subagentOrigin?: SubagentApprovalOrigin;
}

/** 宿主实现的审批入口；未提供通道时执行器按非交互直接拒绝，通道抛错视同 cancel。 */
export interface ApprovalChannel {
  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalChoice>;
}

/** 规范化 JSON 序列化：递归对对象键按字典序排序，保证相同的输入结构产生一致的字符串和 Hash。 */
export function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(obj[k])}`).join(',')}}`;
}

/**
 * 会话内审批记忆容器：同时维护结构化会话权限规则（受 `maxClass` 封顶）与精确执行身份指纹缓存。
 *
 * 设计取舍：
 * - 普通受控工具（`run_command`、`write_file`、`web_fetch` 等）选择 `allow_session` 时，写入带 `maxClass` 的结构化会话规则，
 *   消除原先按完整 JSON 入参 SHA-256 绑死导致的重复弹窗，同时可在 `/permissions` 与设置页可见、可撤销；
 * - 携带 `executionIdentity`（MCP）或 `shell.scriptDigest`（工作区直引脚本）的调用仍按精确指纹记忆，
 *   确保连接纪元变化或脚本内容漂移后旧会话批准立即失效。
 */
export class SessionApprovalCache {
  private readonly choices = new Map<string, 'allow' | 'deny'>();
  private readonly rules = new Map<string, PermissionRuleEntry>();

  key(request: ApprovalRequest): string {
    return createHash('sha256')
      .update(
        stableJsonStringify([
          request.toolName,
          [...request.capabilities].sort(),
          request.input,
          request.rootDir,
          request.shell ?? null,
          request.executionIdentity ?? null,
          request.impactedPaths ?? null,
          request.batchItems ?? null,
        ]),
      )
      .digest('hex');
  }

  get(request: ApprovalRequest): 'allow' | 'deny' | undefined {
    return this.choices.get(this.key(request));
  }

  set(request: ApprovalRequest, choice: 'allow' | 'deny'): void {
    this.choices.set(this.key(request), choice);
  }

  /** 清空会话级精确指纹缓存（权限规则变更或撤销时调用，避免旧批准绕过新规则）。 */
  clearChoices(): void {
    this.choices.clear();
  }

  /**
   * 新增或按 `(action, resource, effect)` 幂等覆盖一条会话级结构化规则（写入前强校验）。
   * 新增 `deny` 规则时同步清空精确指纹缓存，确保拒绝规则立即覆盖历史允许记忆。
   */
  upsertRule(entry: Omit<PermissionRuleEntry, 'id'> & { id?: string }): PermissionRuleEntry {
    const existing = [...this.rules.values()].find(
      (item) =>
        (entry.id && item.id === entry.id) ||
        (item.action === entry.action &&
          item.resource === entry.resource &&
          item.effect === entry.effect),
    );
    const normalized: PermissionRuleEntry = {
      id: entry.id?.trim() || existing?.id || `sess_${randomUUID().slice(0, 8)}`,
      action: entry.action.trim(),
      resource: entry.resource.trim(),
      effect: entry.effect,
      maxClass: entry.maxClass,
      createdAt: entry.createdAt ?? existing?.createdAt ?? Date.now(),
      ...(entry.note !== undefined ? { note: entry.note } : {}),
    };
    assertValidPermissionRule(normalized);
    this.rules.set(normalized.id, normalized);
    if (normalized.effect === 'deny') {
      this.choices.clear();
    }
    return normalized;
  }

  /** 按规则 ID 移除单条会话级结构化规则；移除成功时同步清空精确指纹缓存，防止旧缓存继续放行。 */
  removeRule(ruleId: string): boolean {
    const removed = this.rules.delete(ruleId);
    if (removed) {
      this.choices.clear();
    }
    return removed;
  }

  /** 列出当前会话内存中的全部结构化规则快照。 */
  listRules(): PermissionRuleEntry[] {
    return [...this.rules.values()].map((item) => ({ ...item }));
  }

  /** 导出带 `'session'` 作用域标签的规则视图，供策略求值层直接合并。 */
  listScopedRules(): ScopedPermissionRuleEntry[] {
    return [...this.rules.values()].map((rule) => ({
      scope: 'session',
      rule: { ...rule },
    }));
  }
}
