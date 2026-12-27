import type readline from 'node:readline';
import type {
  ApprovalChannel,
  ApprovalChoice,
  ApprovalRequest,
  QuestionHandler,
  QuestionRequest,
  QuestionResolution,
} from '@kiturone/kapibala';

/** 将控制字符和双向文本控制符显示为转义文本，保留完整审批内容且禁止终端重绘。 */
export function escapeApprovalText(value: string): string {
  return [...value]
    .map((character) => {
      const code = character.codePointAt(0)!;
      const control =
        code < 0x20 ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069);
      if (!control) return character;
      if (character === '\n') return '\\n';
      if (character === '\r') return '\\r';
      if (character === '\t') return '\\t';
      return `\\u${code.toString(16).padStart(4, '0')}`;
    })
    .join('');
}

/** 将会话审批委托给当前 CLI 输入协调器。 */
export class CliApprovalChannel implements ApprovalChannel {
  private handler?: (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalChoice>;

  bind(handler: (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalChoice>): void {
    this.handler = handler;
  }

  async requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalChoice> {
    return this.handler?.(request, signal) ?? 'deny_once';
  }
}

/**
 * 将结构化澄清提问（`ask_question`）委托给当前交互式 CLI 输入协调器。
 *
 * 边界：未绑定处理函数时（如 `kpbl -p` 单次无头模式）立即返回 `status: 'unavailable'`，绝不挂起等待 stdin。
 */
export class CliQuestionChannel {
  /** 只接受显式批准。跳过、无输入设备和取消均保持只读，其他文本作为退回批注。 */
  readonly reviewPlan: import('@kiturone/kapibala').PlanReviewHandler = async (plan, signal) => {
    const response = await this.handle(
      {
        requestId: crypto.randomUUID(),
        questions: [
          {
            id: 'plan',
            question: escapeApprovalText([plan.title, plan.summary, plan.planMarkdown].join('\n')),
            options: [{ label: '批准执行' }, { label: '取消' }],
          },
        ],
      },
      signal,
    );
    const answer = response.answers.plan;
    if (response.status !== 'answered' || !answer) return { decision: 'cancel' };
    if (answer.customText) return { decision: 'revise', feedback: answer.customText };
    return { decision: answer.selectedLabels[0] === '批准执行' ? 'approve' : 'cancel' };
  };
  private handler?: QuestionHandler;

  bind(handler: QuestionHandler | undefined): void {
    this.handler = handler;
  }

  readonly handle: QuestionHandler = async (
    request: QuestionRequest,
    signal?: AbortSignal,
  ): Promise<QuestionResolution> => {
    if (!this.handler) {
      return { status: 'unavailable', answers: {} };
    }
    return this.handler(request, signal);
  };
}

/**
 * 统一格式化交互式审批提示文本（供 `askWithReadline` 与 `CliInputCoordinator.approve` 共用）。
 *
 * 约定与边界：
 * - 所有不可信文本经 `escapeApprovalText` 转义，防止 ANSI/双向控制符伪造审批界面；
 * - 当 `batchItems.length > 1` 时完整列出合并子项与写入/网络影响面标签；
 * - 仅在存在 `suggestedRule` 时展示规则预览与 `[g]` 全局允许，仅在 `projectRuleAllowed` 为真时额外展示 `[p]` 当前项目允许。
 */
export function formatApprovalPrompt(
  request: ApprovalRequest & { readonly formattedTarget?: string },
): string {
  const originPrefix = request.subagentOrigin
    ? `[子代理: ${escapeApprovalText(request.subagentOrigin.description)}] `
    : '';
  const target = request.formattedTarget
    ? `\n工具: ${escapeApprovalText(request.toolName)}\n${escapeApprovalText(request.formattedTarget)}`
    : request.shell
      ? `\n解释器: ${escapeApprovalText(request.shell.executablePath ?? request.shell.interpreter)}\n工作目录: ${escapeApprovalText(request.shell.cwd)}\n完整命令: ${escapeApprovalText(request.shell.command)}`
      : `\n工具: ${escapeApprovalText(request.toolName)}\n参数: ${escapeApprovalText(JSON.stringify(request.input))}`;
  const batchLines =
    request.batchItems && request.batchItems.length > 1
      ? `\n批次合并 (${request.batchItems.length} 项同类请求):\n${request.batchItems
          .map((item, idx) => {
            const tags: string[] = [];
            if (item.impact.writes.length > 0) tags.push(`写:${item.impact.writes.length}`);
            if (item.impact.network) tags.push('网络');
            const badge = tags.length > 0 ? ` [${tags.join(' / ')}]` : '';
            return `  ${idx + 1}. ${escapeApprovalText(item.summary)}${badge}`;
          })
          .join('\n')}`
      : '';
  const suggestedLine = request.suggestedRule
    ? `\n记住规则预览: ${escapeApprovalText(request.suggestedRule.action)} (${escapeApprovalText(request.suggestedRule.resource)}) [上限: ${request.suggestedRule.maxClass}]`
    : '';
  const optionParts: string[] = ['[1] 仅本次允许'];
  if (request.sessionAllowed) optionParts.push('[2] 本会话允许');
  if (request.suggestedRule && request.projectRuleAllowed) optionParts.push('[p] 当前项目允许');
  if (request.suggestedRule) optionParts.push('[g] 全局允许');
  optionParts.push('[3] 拒绝', '[4] 本会话拒绝');
  const choices = optionParts.join('  ');
  return `\n${originPrefix}工具审批 ${target}${batchLines}${suggestedLine}\n${choices}\n选择: `;
}

/**
 * 统一解析终端审批选择输入（`1` / `2` / `p` / `g` / `3` / `4`）。
 *
 * 边界：未开放 `sessionAllowed` 时忽略 `2`；无 `suggestedRule` 或未开放 `projectRuleAllowed` 时拒绝将 `p`/`g` 升级为允许，统一 fail-closed 为 `deny_once`。
 */
export function parseApprovalChoice(answer: string, request: ApprovalRequest): ApprovalChoice {
  const normalized = answer.trim().toLowerCase();
  if (normalized === '1') return 'allow_once';
  if (normalized === '2' && request.sessionAllowed) return 'allow_session';
  if (normalized === 'p' && request.suggestedRule && request.projectRuleAllowed) {
    return 'allow_project';
  }
  if (normalized === 'g' && request.suggestedRule) return 'allow_global';
  if (normalized === '4') return 'deny_session';
  return 'deny_once';
}

/** 复用 REPL 的 readline，审批输入不会被下一轮聊天消费。 */
export async function askWithReadline(
  rl: readline.Interface,
  request: ApprovalRequest,
  signal?: AbortSignal,
  interactive = Boolean(process.stdin.isTTY),
): Promise<ApprovalChoice> {
  if (!interactive) return 'deny_once';
  if (signal?.aborted) return 'cancel';
  const promptText = formatApprovalPrompt(request);
  const answer = await new Promise<string>((resolve) => {
    const onAbort = () => finish('cancel');
    const finish = (value: string) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    rl.question(promptText, { signal }, finish);
  });
  if (signal?.aborted || answer === 'cancel') return 'cancel';
  return parseApprovalChoice(answer, request);
}

/** 复用既有 readline 的显式确认：只接受逐字 yes，非 TTY 一律返回 false，不自动批准。 */
export async function confirmWithReadline(
  rl: readline.Interface,
  prompt: string,
): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const answer = await new Promise<string>((resolve) =>
    rl.question(`${prompt} 输入 yes 确认: `, resolve),
  );
  return answer.trim().toLowerCase() === 'yes';
}
