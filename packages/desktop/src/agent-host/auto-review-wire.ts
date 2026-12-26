/**
 * @fileoverview 桌面宿主内置引擎审批管线的 Auto-Review 两层守卫接线模块。
 *
 * 前置约束：
 * - 仅用于原生 `AgentSession` 的 `ApprovalChannel`，严禁接入任何外部代理审批链路；
 * - 未开启 `settings.autoReview.enabled` 时零开销直接返回 `null` 回落既有人工审批。
 * 失败边界：
 * - 任何配置读取异常或裁决异常均 Fail-Closed 返回 `null`，交由 `InteractionGate` 弹出人工审批卡。
 */

import { evaluateAutoReviewFloor } from '@kiturone/kapibala';
import type {
  ApprovalChoice,
  ApprovalRequest,
  AutoReviewJudgeInvoker,
  EventLogger,
} from '@kiturone/kapibala';
import {
  createModelBinding,
  loadSettings,
  resolveApiKeyDetailed,
  v0117HostApi,
} from '@kiturone/kapibala-host/internal';

/** 从工具审批请求中提取供 Layer 1/2 评估的命令与路径上下文。 */
function extractApprovalSubject(request: ApprovalRequest): {
  readonly command?: string;
  readonly targetPath?: string;
} {
  const input = request.input;
  if (!input || typeof input !== 'object') return {};
  const record = input as Record<string, unknown>;
  const command = typeof record.command === 'string' ? record.command : undefined;
  const targetPath =
    typeof record.path === 'string'
      ? record.path
      : typeof record.filePath === 'string'
        ? record.filePath
        : typeof record.targetPath === 'string'
          ? record.targetPath
          : undefined;
  return {
    ...(command ? { command } : {}),
    ...(targetPath ? { targetPath } : {}),
  };
}

/**
 * 在内置引擎弹出人工审批卡前执行 Auto-Review 两层裁决。
 *
 * 返回 `'allow_once'` 或 `'deny_once'` 时由宿主直接结算；返回 `null` 表示回落人工审批。
 */
export async function evaluateNativeApprovalWithAutoReview(params: {
  readonly request: ApprovalRequest;
  readonly homeDir: string;
  readonly sessionId: string;
  readonly logger?: EventLogger;
  readonly unattended?: boolean;
  readonly redact?: (text: string) => string;
  readonly onDecision?: (
    decision: 'allow' | 'deny',
    layer: 'floor' | 'judge',
    reason: string,
  ) => void;
  readonly signal?: AbortSignal;
}): Promise<ApprovalChoice | null> {
  const req = params.request;
  // 审批通道还承载外部委派、提权及批量审批。只允许可独立复核的原生调用，禁止凭输入字段猜测工具身份。
  if (
    params.signal?.aborted ||
    req.autoReview?.eligible === false ||
    req.executionIdentity ||
    req.capabilities?.includes('external:call') ||
    req.batchItems?.length ||
    (req.shell?.sandboxEscalation && req.shell.sandboxEscalation !== 'none') ||
    req.input?.sandbox_escalation ||
    ![
      'run_command',
      'write_file',
      'edit_file',
      'multi_edit',
      'apply_patch',
      'read_file',
      'list_dir',
      'grep_search',
      'find_by_name',
      'glob',
      'ls',
    ].includes(req.toolName)
  )
    return null;
  try {
    const loaded = loadSettings({ homeDir: params.homeDir, includeProject: false });
    const cfg = loaded.settings.autoReview;
    if (cfg?.enabled !== true) return null;
    const runMode = params.unattended || req.subagentOrigin ? 'unattended' : 'attended';
    const subject = extractApprovalSubject(req);
    const targets = [
      ...new Set([
        ...(req.impactedPaths ?? []),
        ...(req.impact?.writes ?? []),
        ...(subject.targetPath ? [subject.targetPath] : []),
      ]),
    ];
    const blocked = targets.find(
      (targetPath) =>
        evaluateAutoReviewFloor({ toolName: req.toolName, targetPath, runMode }).verdict === 'deny',
    );
    const command = req.shell?.command ?? subject.command;
    // 多目标无法用单个摘要完整表达，命中底线则拒绝，其余一律人工处理。
    if (
      !blocked &&
      (targets.length > 1 ||
        (req.toolName === 'run_command' &&
          (targets.length > 0 ||
            req.shell?.scriptDigest ||
            req.input.run_in_background ||
            req.input.cwd)) ||
        (req.toolName !== 'run_command' && req.impact?.network) ||
        req.toolName === 'apply_patch' ||
        (req.toolName === 'run_command'
          ? !command ||
            command !== subject.command ||
            command.length > 1100 ||
            /[\r\n]/.test(command)
          : !!command || !targets.length || targets[0]!.length > 1000))
    )
      return null;
    const knownSecrets = loaded.settings.profiles.flatMap((profile) => {
      const key = resolveApiKeyDetailed(profile, loaded.settings)?.key;
      return key ? [key] : [];
    });
    const summary = JSON.stringify(req.input, (_key, value) =>
      typeof value === 'string' ? (params.redact?.(value) ?? value) : value,
    );
    if (
      !blocked &&
      summary.length > 400 &&
      !(req.toolName === 'run_command' && Object.keys(req.input).every((k) => k === 'command'))
    )
      return null;
    const advisorProfile = cfg.advisorModelId
      ? loaded.settings.profiles.find((p) => p.id === cfg.advisorModelId && !p.disabled)
      : undefined;

    const invokeJudge: AutoReviewJudgeInvoker | undefined = advisorProfile
      ? async (prompt, judgeSignal) => {
          const combinedSignal =
            params.signal && judgeSignal
              ? AbortSignal.any([judgeSignal, params.signal])
              : (params.signal ?? judgeSignal);
          if (combinedSignal?.aborted) {
            throw new Error('Auto-Review aborted by caller');
          }
          const { provider } = createModelBinding(advisorProfile, loaded.settings, {
            homeDir: params.homeDir,
            sessionId: params.sessionId,
            logger: params.logger,
          });
          let text = '';
          for await (const event of provider.create({
            systemPrompt:
              '你是严格只读的安全风险审批裁决器，绝不调用任何工具，仅输出符合 JSON Schema 的单行裁决。',
            messages: [
              {
                role: 'user',
                content: [{ type: 'text', text: params.redact?.(prompt) ?? prompt }],
                timestamp: Date.now(),
              },
            ],
            tools: [],
            signal: combinedSignal,
          })) {
            if (event.type === 'text_delta') text += event.text;
          }
          return text;
        }
      : undefined;

    const service = new v0117HostApi.HostAutoReviewService({
      enabled: true,
      ...(invokeJudge ? { invokeJudge } : {}),
      ...(params.logger ? { logger: params.logger } : {}),
    });
    const result = await service.evaluate({
      toolName: req.toolName,
      runMode,
      sessionId: params.sessionId,
      knownSecrets,
      targetPath: blocked ?? targets[0],
      command,
      invocationDetails: summary.length <= 400 ? summary : undefined,
      callId: req.callId,
    });
    if (params.signal?.aborted) return null;
    if (result.decision !== 'ask_user') {
      if (req.autoReview) req.autoReview.layer = result.layer;
      params.onDecision?.(result.decision, result.layer, result.ruleId);
    }
    if (result.decision === 'allow') return 'allow_once';
    if (result.decision === 'deny') return 'deny_once';
    return null;
  } catch {
    return null;
  }
}
