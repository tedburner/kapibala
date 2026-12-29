/** 蜂群状态、模板、消息类型与拒绝码的双语展示映射；未识别项保留原码，避免误报为已完成。 */
export const SWARM_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  auto: ['自动组队', 'Auto'],
  preview: ['待确认', 'Preview'],
  running: ['执行中', 'Running'],
  pausing: ['正在暂停', 'Pausing'],
  paused: ['已暂停', 'Paused'],
  needs_user: ['需要处理', 'Needs attention'],
  cancelled: ['已停止', 'Stopped'],
  ready_for_review: ['待验收', 'Ready for review'],
  active: ['工作中', 'Active'],
  pending: ['排队', 'Queued'],
  submitted: ['已交付', 'Submitted'],
  parked: ['等待答复', 'Waiting'],
  failed: ['失败', 'Failed'],
  research: ['调研', 'Research'],
  review: ['审查', 'Review'],
  parallel: ['隔离开发', 'Isolated development'],
  members: ['成员', 'Members'],
  messages: ['消息', 'Messages'],
  evidence: ['成果', 'Evidence'],
  passed: ['通过', 'Passed'],
  incomplete: ['未完整执行', 'Incomplete'],
  stale: ['已失效', 'Stale'],
  timeout: ['超时', 'Timed out'],
  blocked: ['受阻', 'Blocked'],
  applied: ['已应用', 'Applied'],
  reverted: ['已撤销', 'Reverted'],
  conflict: ['冲突', 'Conflict'],
  applying: ['应用中', 'Applying'],
  reverting: ['撤销中', 'Reverting'],
  brief: ['分工', 'Brief'],
  ask: ['提问', 'Question'],
  answer: ['回答', 'Answer'],
  submit: ['交付', 'Submission'],
  approve: ['复核通过', 'Approved'],
  reject: ['退回', 'Rejected'],
  error: ['错误', 'Error'],
  notice: ['补充', 'Note'],
  SWARM_BUDGET: [
    '执行预算不足，请检查预算和预留额度',
    'Insufficient execution budget. Check reservations.',
  ],
  SWARM_CONTEXT_UNKNOWN: [
    '缺少模型窗口上限，无法预留额度',
    'Model context window required for reservation.',
  ],
  SWARM_PRICE_UNKNOWN: [
    '模型价格或币种不匹配，无法预留额度',
    'Price unavailable or currency mismatch.',
  ],
  STALLED: ['等待超时，请给成员补充信息后继续', 'Waiting for input. Send a note and resume.'],
  MEMBER_FAILED: ['成员执行失败，请核对消息后重试', 'Inspect the messages before retrying.'],
  INTERRUPTED: ['运行已中断，请核对后重试', 'Interrupted. Review before retrying.'],
  REVIEW_LIMIT: ['返工次数已达上限', 'Revision limit reached'],
  PLAN_MODE: [
    '当前处于只读计划模式，退出计划模式后再执行此操作。',
    'Exit Plan Mode before running this Swarm action.',
  ],
  SESSION_BUSY: [
    '主会话正在执行中，请等待当前回合结束后重试。',
    'Wait for the active session turn to finish before retrying.',
  ],
  STALE_BRANCH: ['当前分支已切换，请刷新工作台。', 'Branch changed. Refresh the workbench.'],
  SWARM_BUSY: [
    '当前分支已有运行中的蜂群，请先暂停或停止后再规划。',
    'A swarm is already running on this branch.',
  ],
  SWARM_ISOLATION_REQUIRED: [
    '隔离开发需要已提交且干净的 Git 工作区并确认创建分支。',
    'Isolated work requires a clean Git workspace and branch confirmation.',
  ],
  SWARM_TARGET_CHANGED: [
    '目标文件已被外部修改，已中止写入，请重新核对组合 Diff。',
    'Target files changed externally. Recheck the combined diff before applying.',
  ],
  SWARM_RECOVERY_REQUIRED: [
    '文件恢复存在冲突，已保留现场，请手动核对检查点。',
    'Restore hit a conflict. Files were preserved for manual inspection.',
  ],
  SWARM_APPLY_ROLLED_BACK: [
    '应用过程中发生异常，已自动回滚本次写入。',
    'Application failed and was rolled back.',
  ],
};

/** 从宿主错误中提取已登记的安全拒绝码文案，未知错误回退通用提示，避免泄漏底层路径或堆栈。 */
export function swarmErrorMessage(error: unknown, en: boolean): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const code = raw.match(
    /\b(PLAN_MODE|SESSION_BUSY|STALE_BRANCH|SWARM_BUSY|SWARM_ISOLATION_REQUIRED|SWARM_TARGET_CHANGED|SWARM_RECOVERY_REQUIRED|SWARM_APPLY_ROLLED_BACK)\b/,
  )?.[1];
  if (code) return swarmLabel(code, en);
  return en
    ? 'Refresh and check the branch, permissions and run status.'
    : '操作未完成，请刷新并检查分支、权限和运行状态。';
}

/** 按当前语言解析蜂群枚举与状态码，未知值原样透出。 */
export function swarmLabel(key: string, en: boolean): string {
  return SWARM_LABELS[key]?.[en ? 1 : 0] ?? key;
}
