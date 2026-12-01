import type { ViewExternalApproval } from '@kiturone/kapibala-host/view-model';
import {
  type NativeApprovalProjectionInput,
  type UnifiedApprovalItem,
  relativizeWorkspaceText,
} from './index.js';

const APPROVAL_TOOL_TITLES: Readonly<Record<string, string>> = {
  run_command: '运行终端命令',
  write_file: '写入工作区文件',
  edit_file: '修改工作区文件',
  multi_edit: '批量修改工作区文件',
  apply_patch: '应用多文件补丁',
  web_fetch: '访问公网网页',
  delete_file: '删除工作区文件',
  spawn_agent: '启动委派子代理',
};

/** 将本地直接审批或委派子代理冒泡审批映射为 `UnifiedApprovalItem`。 */
export function projectNativeApproval(
  item: NativeApprovalProjectionInput,
  fallbackRoot?: string,
): UnifiedApprovalItem {
  const actionTitle = APPROVAL_TOOL_TITLES[item.toolName] ?? `调用 ${item.toolName}`;
  const sub = item.subagentOrigin;
  const actions: UnifiedApprovalItem['actions'][number][] = [
    { id: 'deny_once', label: '拒绝', intent: 'danger', shortcutHint: 'N' },
    ...(item.sessionAllowed
      ? [
          {
            id: 'allow_session',
            label: '本会话允许相同调用',
            intent: 'secondary',
            shortcutHint: 'S',
          } as const,
        ]
      : []),
    ...(item.suggestedRule && item.projectRuleAllowed
      ? [
          {
            id: 'allow_project',
            label: '当前项目允许',
            intent: 'secondary',
          } as const,
        ]
      : []),
    ...(item.suggestedRule
      ? [
          {
            id: 'allow_global',
            label: '全局允许',
            intent: 'secondary',
          } as const,
        ]
      : []),
    { id: 'allow_once', label: '批准一次', intent: 'primary', shortcutHint: 'Y' },
  ];
  return {
    id: item.approvalId,
    source: sub ? 'delegation' : 'native',
    title: sub ? `子代理（${sub.role}）请求${actionTitle}` : `请求${actionTitle}`,
    riskLabel: item.riskLabel ?? item.riskClass ?? (item.capabilities[0] || undefined),
    summaryCode: relativizeWorkspaceText(
      item.description.trim() || item.toolName,
      item.workspaceRoot || fallbackRoot,
    ),
    relativeCwd: '.',
    subagentBadge: sub,
    ...(item.suggestedRule ? { suggestedRule: item.suggestedRule } : {}),
    ...(item.batchItems && item.batchItems.length > 0 ? { batchItems: item.batchItems } : {}),
    expiresAt: item.expiresAt,
    actions,
    inspectorPayload: { ...item },
  };
}

/** 将外部代理审批单映射为统一 `UnifiedApprovalItem` 并补齐快捷键提示与兜底拒绝动作。 */
export function projectExternalApproval(
  item: ViewExternalApproval,
  workspaceRoot?: string,
): UnifiedApprovalItem {
  let hasPrimary = false;
  let hasSession = false;
  let hasReject = false;
  const actions: UnifiedApprovalItem['actions'][number][] = item.options.map((opt) => {
    if (/reject|deny|cancel/i.test(opt.kind)) {
      const hint = hasReject ? undefined : ('N' as const);
      hasReject = true;
      return { id: opt.optionId, label: opt.label, intent: 'danger', shortcutHint: hint };
    }
    if (/session|always/i.test(opt.kind) || /会话|始终|always|session/i.test(opt.label)) {
      const hint = hasSession ? undefined : ('S' as const);
      hasSession = true;
      return { id: opt.optionId, label: opt.label, intent: 'secondary', shortcutHint: hint };
    }
    const intent = hasPrimary ? 'secondary' : 'primary';
    const hint = hasPrimary ? undefined : ('Y' as const);
    hasPrimary = true;
    return { id: opt.optionId, label: opt.label, intent, shortcutHint: hint };
  });
  if (!hasReject) {
    actions.unshift({ id: '__cancel__', label: '拒绝', intent: 'danger', shortcutHint: 'N' });
  }
  return {
    id: item.approvalId,
    source: 'external',
    title: `外部代理请求授权：${item.toolTitle}`,
    riskLabel: item.warning ? '外部权限请求' : undefined,
    summaryCode: relativizeWorkspaceText(item.target?.trim() || item.toolTitle, workspaceRoot),
    relativeCwd: workspaceRoot ? '.' : undefined,
    expiresAt: item.expiresAt,
    actions,
    inspectorPayload: { ...item, workspaceRoot },
  };
}
