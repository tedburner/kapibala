/**
 * @fileoverview 桌面宿主内置引擎审批管线的 Auto-Review 两层守卫接线模块。
 *
 * 前置约束：
 * - 仅用于原生 `AgentSession` 的 `ApprovalChannel`，严禁接入任何外部代理审批链路；
 * - 未开启 `settings.autoReview.enabled` 时零开销直接返回 `null` 回落既有人工审批。
 * 失败边界：
 * - 任何配置读取异常或裁决异常均 Fail-Closed 返回 `null`，交由 `InteractionGate` 弹出人工审批卡。
 */

import type {
  ApprovalChoice,
  ApprovalRequest,
  AutoReviewJudgeInvoker,
  EventLogger,
} from '@kiturone/kapibala';
import { createModelBinding, loadSettings, v0117HostApi } from '@kiturone/kapibala-host/internal';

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
}): Promise<ApprovalChoice | null> {
  try {
    const loaded = loadSettings({ homeDir: params.homeDir, includeProject: false });
    const cfg = loaded.settings.autoReview;
    if (!cfg?.enabled) return null;

    const advisorProfile = cfg.advisorModelId
      ? loaded.settings.profiles.find((p) => p.id === cfg.advisorModelId)
      : undefined;

    const invokeJudge: AutoReviewJudgeInvoker | undefined = advisorProfile
      ? async (prompt, signal) => {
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
              { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() },
            ],
            tools: [],
            signal,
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
    const subject = extractApprovalSubject(params.request);
    const result = await service.evaluate({
      toolName: params.request.toolName,
      runMode: params.unattended ? 'unattended' : 'attended',
      isExternalAgent: false,
      sessionId: params.sessionId,
      ...(subject.command ? { command: subject.command } : {}),
      ...(subject.targetPath ? { targetPath: subject.targetPath } : {}),
    });
    if (result.decision === 'allow') return 'allow_once';
    if (result.decision === 'deny') return 'deny_once';
    return null;
  } catch {
    return null;
  }
}
