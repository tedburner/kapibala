import type { ExternalSessionService } from '@kiturone/kapibala-host/internal';
import type {
  ViewExternalConfigOption,
  ViewExternalSession,
  ViewExternalSnapshot,
} from '@kiturone/kapibala-host/view-model';
import type {
  RemoteExternalApproval,
  RemoteExternalSessionSummary,
  RemoteExternalSnapshot,
  RemoteHarnessEntry,
} from '@kiturone/kapibala-protocol/remote';
import { clampText, remoteText } from './display-text.js';
import { toRemoteMessage } from './projection.js';

/** 投影外部代理配置项：剥离本机路径与敏感串，按协议长度上限截断。 */
function projectConfigOptions(
  options: readonly ViewExternalConfigOption[] | undefined,
  redact: (text: string) => string,
): RemoteExternalSnapshot['configOptions'] {
  if (!options || options.length === 0) return undefined;
  return options.slice(0, 16).map((opt) => ({
    id: opt.id.slice(0, 256),
    name: clampText(remoteText(redact(opt.name)), 256),
    category: opt.category,
    ...(opt.currentValue ? { currentValue: opt.currentValue.slice(0, 256) } : {}),
    options: opt.options.slice(0, 256).map((choice) => ({
      value: choice.value.slice(0, 256),
      name: clampText(remoteText(redact(choice.name)), 256),
      ...(choice.description
        ? { description: clampText(remoteText(redact(choice.description)), 1_024) }
        : {}),
      ...(choice.group ? { group: clampText(remoteText(redact(choice.group)), 128) } : {}),
      ...(choice.supportedThoughtLevels
        ? {
            supportedThoughtLevels: choice.supportedThoughtLevels
              .slice(0, 32)
              .map((level) => level.slice(0, 64)),
          }
        : {}),
      ...(choice.defaultThoughtLevel
        ? { defaultThoughtLevel: choice.defaultThoughtLevel.slice(0, 64) }
        : {}),
    })),
  }));
}

/** 投影单条外部代理会话摘要，确保不泄露 `workspaceRoot` 等本机绝对路径。 */
export function projectExternalSessionSummary(
  session: ViewExternalSession,
  redact: (text: string) => string,
): RemoteExternalSessionSummary {
  return {
    id: session.id,
    harnessId: session.harnessId,
    harnessName: clampText(remoteText(redact(session.harnessName)), 256),
    transport: session.transport,
    title: clampText(remoteText(redact(session.title)) || session.harnessName, 512),
    status: session.status,
    canContinue: session.canContinue,
    pendingApprovalCount: session.pendingApprovalCount,
    ...(session.modelLabel
      ? { modelLabel: clampText(remoteText(redact(session.modelLabel)), 256) }
      : {}),
    ...(session.modeLabel
      ? { modeLabel: clampText(remoteText(redact(session.modeLabel)), 128) }
      : {}),
    ...(session.thoughtLevelLabel
      ? { thoughtLevelLabel: clampText(remoteText(redact(session.thoughtLevelLabel)), 128) }
      : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.lastError
      ? { lastError: clampText(remoteText(redact(session.lastError)), 1_024) }
      : {}),
  };
}

/**
 * 判断外部代理待审批项在远程投影中是否发生了脱敏或截断（含上游预脱敏产生的 `[REDACTED]`）。
 * 前置约束：与 `projectExternalSnapshot` 复用相同的截断阈值与脱敏管线，避免展示与服务端拒批口径漂移。
 */
export function isExternalApprovalObscured(
  approval: {
    readonly toolTitle?: string;
    readonly target?: string;
    readonly warning?: string;
    readonly options?: readonly { readonly label: string }[];
  },
  redact: (text: string) => string,
): boolean {
  const isFieldObscured = (value: string | undefined, maxBytes: number): boolean => {
    if (value === undefined) return false;
    if (value.includes('[REDACTED]')) return true;
    return clampText(remoteText(redact(value)), maxBytes) !== value;
  };
  if (isFieldObscured(approval.toolTitle, 256)) return true;
  if (isFieldObscured(approval.target, 512)) return true;
  if (isFieldObscured(approval.warning, 1_024)) return true;
  if (approval.options?.some((opt) => isFieldObscured(opt.label, 256))) return true;
  return false;
}

/** 投影外部代理完整快照（消息、运行态、审批项与可切换配置目录），全文经脱敏管线处理。 */
export function projectExternalSnapshot(
  snapshot: ViewExternalSnapshot,
  redact: (text: string) => string,
  subscriptionId?: string,
): RemoteExternalSnapshot {
  const approvals: RemoteExternalApproval[] = snapshot.approvals.slice(0, 32).map((item) => ({
    approvalId: item.approvalId,
    sessionId: item.sessionId,
    toolCallId: item.toolCallId,
    toolTitle: clampText(remoteText(redact(item.toolTitle)), 256),
    ...(item.target ? { target: clampText(remoteText(redact(item.target)), 512) } : {}),
    ...(item.warning ? { warning: clampText(remoteText(redact(item.warning)), 1_024) } : {}),
    options: item.options.slice(0, 16).map((opt) => ({
      optionId: opt.optionId.slice(0, 256),
      label: clampText(remoteText(redact(opt.label)), 256),
      kind: opt.kind.slice(0, 64),
    })),
    expiresAt: item.expiresAt,
  }));

  const notices = snapshot.notices.slice(0, 64).map((notice) => ({
    id: notice.id.slice(0, 256),
    level: notice.level,
    text: clampText(remoteText(redact(notice.text)), 4 * 1024),
  }));

  const configOptions = projectConfigOptions(snapshot.configOptions, redact);

  return {
    ...(subscriptionId ? { subscriptionId } : {}),
    session: projectExternalSessionSummary(snapshot.session, redact),
    sequence: snapshot.sequence,
    messages: snapshot.messages.slice(-512).map((msg) => toRemoteMessage(msg, redact)),
    ...(snapshot.operation
      ? {
          operation: {
            id: snapshot.operation.id.slice(0, 256),
            phase: snapshot.operation.phase,
            ...(snapshot.operation.result ? { result: snapshot.operation.result } : {}),
          },
        }
      : {}),
    approvals,
    notices,
    ...(configOptions ? { configOptions } : {}),
  };
}

/** 投影主机已启用的外部代理目录；剥离命令路径、参数与环境变量名。 */
export function projectHarnesses(
  external: ExternalSessionService,
  redact: (text: string) => string,
): RemoteHarnessEntry[] {
  const listed = external.listHarnesses();
  return listed.harnesses
    .filter((item) => item.enabled)
    .slice(0, 64)
    .map((item) => {
      const cachedConfigOptions = projectConfigOptions(item.cachedConfigOptions, redact);
      return {
        id: item.id.slice(0, 256),
        name: clampText(remoteText(redact(item.name)), 256),
        transport: item.transport,
        ...(cachedConfigOptions ? { cachedConfigOptions } : {}),
        ...(item.cachedConfigUpdatedAt !== undefined
          ? { cachedConfigUpdatedAt: item.cachedConfigUpdatedAt }
          : {}),
      };
    });
}
