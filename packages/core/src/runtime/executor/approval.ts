import { createHash, randomUUID } from 'node:crypto';
import {
  type ApprovalChannel,
  type ApprovalChoice,
  type ApprovalRequest,
  type SessionApprovalCache,
  stableJsonStringify,
} from '../../capabilities/security/approval.js';
import { inspectFileWriteTargets } from '../../capabilities/security/escape-paths.js';
import { isExternalDelegation } from '../../capabilities/security/external-delegation.js';
import type {
  PermissionDecision,
  PermissionPolicy,
  PermissionRule,
  SessionMode,
  ShellScope,
} from '../../capabilities/security/permissions.js';
import {
  type PermissionRuleEntry,
  type ScopedPermissionRuleEntry,
  classifyToolCallRiskClass,
  deriveSuggestedRule,
  isProjectAllowMaxClassAllowed,
} from '../../capabilities/security/rules.js';
import type { PathSandbox } from '../../capabilities/security/sandbox.js';
import {
  classifyShellCommandClass,
  findProtectedShellTargets,
} from '../../capabilities/shell/command-class.js';
import { classifyShellCommandSafety } from '../../capabilities/shell/command-safety.js';
import { getCachedOsSandboxProbe } from '../../capabilities/shell/sandbox.js';
import { computeScriptTargetDigest } from '../../capabilities/shell/script-trust.js';
import type { Tool, ToolExecutionIdentity } from '../../capabilities/tools/index.js';
import { commandAuditSummary } from '../../extensibility/logging/index.js';
import type { ToolResultBlock, ToolResultExecution, ToolUseBlock } from '../../types/index.js';
import type { ToolHardDenial } from './types.js';

/** 审批前静态预检产物，供 `resolveToolApproval` 与 `ToolExecutor.runAll` 的 `P2.1` 同批同类合并共用。 */
export interface PreparedToolApproval {
  readonly request: ApprovalRequest;
  readonly decision: PermissionDecision;
  readonly hardDenied?: ToolHardDenial;
  readonly inputFingerprint: string;
}

/** `ToolExecutor.runAll` 批次预审批的结果条目；仅当最终入参指纹与预检一致时复用。 */
export interface PreApprovedToolChoice {
  readonly inputFingerprint: string;
  readonly choice: ApprovalChoice;
  /** 批次级别已完成持久化时置 true，避免同批后续条目重复写入相同规则。 */
  readonly persisted?: boolean;
}

/** 计算单次调用在最终参数下的静态安全预检、风险等级、建议规则与策略初裁结果。 */
export function prepareToolApproval(input: {
  readonly call: ToolUseBlock;
  readonly finalInput: Record<string, unknown>;
  readonly tool: Tool;
  readonly shell: ShellScope | undefined;
  readonly executionIdentity: ToolExecutionIdentity | undefined;
  readonly rootDir: string;
  readonly sandbox?: PathSandbox;
  readonly mode: SessionMode;
  readonly permissionRules: readonly PermissionRule[];
  readonly scopedPermissionRules: readonly ScopedPermissionRuleEntry[];
  readonly approvalCache: SessionApprovalCache;
  readonly hardDenial?: (tool: Tool, input: Record<string, unknown>) => ToolHardDenial | undefined;
  readonly policy: PermissionPolicy;
}): PreparedToolApproval {
  const {
    call,
    finalInput,
    tool,
    shell,
    executionIdentity,
    rootDir,
    sandbox,
    mode,
    permissionRules,
    scopedPermissionRules,
    approvalCache,
    hardDenial,
    policy,
  } = input;
  const capabilities = tool.metadata?.permissions ?? [];
  const singleApproval =
    isExternalDelegation(capabilities) ||
    ['browser_navigate', 'browser_interact'].includes(call.name);
  const fileWriteCheck =
    !shell && capabilities.includes('fs:write')
      ? inspectFileWriteTargets(call.name, finalInput, rootDir, sandbox)
      : undefined;
  const commandClass = shell ? classifyShellCommandClass(shell, rootDir) : undefined;
  const riskClass = classifyToolCallRiskClass({
    toolName: call.name,
    capabilities,
    dangerous: Boolean(tool.metadata?.dangerous || fileWriteCheck?.requiresAsk),
    commandClass,
    fileWriteRequiresAsk: fileWriteCheck?.requiresAsk,
  });
  const resourceUrl =
    call.name === 'web_fetch' && typeof finalInput.url === 'string'
      ? finalInput.url.trim()
      : undefined;
  const impactedPaths = fileWriteCheck?.impactedPaths ?? [];
  const suggestedRule =
    !singleApproval && !executionIdentity && !shell?.scriptDigest
      ? deriveSuggestedRule({
          toolName: call.name,
          input: finalInput,
          rootDir,
          shell,
          riskClass,
          impactedPaths,
        })
      : undefined;
  const projectRuleAllowed = Boolean(
    suggestedRule && isProjectAllowMaxClassAllowed(suggestedRule.maxClass),
  );
  const impact = {
    writes: impactedPaths,
    network:
      call.name === 'web_fetch' ||
      capabilities.includes('net:outbound') ||
      singleApproval ||
      commandClass === 'network',
  };

  const request: ApprovalRequest = {
    autoReview: {
      eligible:
        tool.metadata?.source === 'builtin' &&
        !singleApproval &&
        !executionIdentity &&
        !['cron_create', 'cron_delete', 'browser_navigate', 'browser_interact'].includes(
          call.name,
        ) &&
        (!shell?.sandboxEscalation || shell.sandboxEscalation === 'none'),
    },
    callId: call.id,
    toolName: call.name,
    capabilities,
    input: finalInput,
    rootDir,
    ...(shell ? { shell } : {}),
    ...(executionIdentity ? { executionIdentity } : {}),
    ...(impactedPaths.length > 0 ? { impactedPaths } : {}),
    riskClass,
    ...(suggestedRule ? { suggestedRule } : {}),
    projectRuleAllowed,
    impact,
    // 会话级批准的准入：外部派发严格单次，其余非 shell 工具允许；shell 命令原本仅限无歧义绑定
    // 内容摘要的工作区直引脚本，Auto 模式下放宽到普通命令——缓存键含完整
    // 执行指纹，且执行前有 TOCTOU 指纹复核（TARGET_CHANGED fail-closed），
    // 同一精确执行上下文复用人工批准是安全的；其他模式下 shell 仍仅单次批准。
    sessionAllowed:
      !singleApproval &&
      !(shell?.sandboxEscalation && shell.sandboxEscalation !== 'none') &&
      (!shell ||
        shell.scriptDigest !== undefined ||
        (mode === 'Auto' &&
          computeScriptTargetDigest(shell.command, shell.cwd, rootDir, shell.interpreter) !==
            'unhashed') ||
        /^(?:pwd|get-location)$/i.test(shell.command.trim())),
  };

  const hardDenied = hardDenial?.(tool, finalInput);
  const cached = approvalCache.get(request);
  const mergedScopedRules: ScopedPermissionRuleEntry[] = [
    ...approvalCache.listScopedRules(),
    ...scopedPermissionRules,
  ];
  const sandboxProbe = shell ? getCachedOsSandboxProbe() : undefined;
  const decision = policy.decide({
    hardDenied: hardDenied !== undefined,
    mode,
    toolName: call.name,
    capabilities: request.capabilities,
    dangerous: Boolean(tool.metadata?.dangerous || fileWriteCheck?.requiresAsk),
    cachedApproval: cached === 'allow',
    cachedDenial: cached === 'deny',
    rules: permissionRules,
    scopedRules: mergedScopedRules,
    riskClass,
    ...(impactedPaths.length > 0 ? { impactedPaths } : {}),
    ...(resourceUrl ? { resourceUrl } : {}),
    ...(fileWriteCheck?.protectedTarget ? { protectedTarget: fileWriteCheck.protectedTarget } : {}),
    ...(shell
      ? {
          shell,
          shellSafety: classifyShellCommandSafety(shell, rootDir),
          commandClass,
          protectedTarget: findProtectedShellTargets(shell, rootDir)[0],
          sandboxActive: Boolean(sandboxProbe?.available),
          sandboxSupportsNetworkIsolation: Boolean(sandboxProbe?.supportsNetworkIsolation),
        }
      : {}),
  });

  if (decision.source === 'explicit_rule' && request.autoReview)
    request.autoReview.eligible = false;
  const inputFingerprint = createHash('sha256')
    .update(stableJsonStringify([call.name, finalInput, shell ?? null, executionIdentity ?? null]))
    .digest('hex');

  return {
    request,
    decision,
    ...(hardDenied ? { hardDenied } : {}),
    inputFingerprint,
  };
}

/** 工具审批裁决的依赖集合；裁决所需全部状态由执行器显式注入，函数不读全局状态。 */
export interface ToolApprovalDeps {
  call: ToolUseBlock;
  finalInput: Record<string, unknown>;
  tool: Tool;
  /** 初始执行目标范围；目标指纹变化时在函数内更新并随结果返回。 */
  shell: ShellScope | undefined;
  executionIdentity: ToolExecutionIdentity | undefined;
  rootDir: string;
  executionCwd: string;
  sandbox?: PathSandbox;
  mode: SessionMode | (() => SessionMode);
  permissionRules: readonly PermissionRule[];
  /** 动态解析宿主级结构化权限规则（支持热重载）。 */
  resolvePermissionRuleEntries?: () => readonly ScopedPermissionRuleEntry[];
  /** 用户选择 `allow_project` / `allow_global` 时的宿主持久化回调。 */
  onPersistApprovalRule?: (
    scope: 'project' | 'global',
    rule: PermissionRuleEntry,
    request: ApprovalRequest,
  ) => Promise<void> | void;
  /** `P2.1` 同批同类预审批结论；仅当指纹匹配时跳过重复弹窗。 */
  preApproved?: PreApprovedToolChoice;
  approvalChannel?: ApprovalChannel;
  approvalCache: SessionApprovalCache;
  hardDenial?: (tool: Tool, input: Record<string, unknown>) => ToolHardDenial | undefined;
  /** 本 run 内已出现的 never 失败指纹；同一参数的重复失败直接拒绝。 */
  neverFailures: Set<string>;
  policy: PermissionPolicy;
  signal?: AbortSignal;
  audit: (event: string, fields?: Record<string, unknown>) => Promise<void>;
  failure: (
    content: string,
    errorCode: string,
    retryPolicy?: ToolResultBlock['retryPolicy'],
    execution?: ToolResultExecution,
  ) => ToolResultBlock;
}

/** 审批裁决产物：result 存在表示已闭合的拒绝/中止结果；否则放行并携带最新 shell 与审计字段。 */
export interface ToolApprovalOutcome {
  result?: ToolResultBlock;
  shell?: ShellScope;
  /** 仅放行路径携带；拒绝路径为 undefined，调用方以空对象兜底。 */
  auditFields?: Record<string, unknown>;
}

/**
 * 工具执行前的完整裁决循环：硬拒绝 → 策略 → 宿主审批 → 审计 → 目标身份复核。
 *
 * 保证与边界：
 * - 最多两轮：shell 指纹在审批后发生变化时重跑一轮裁决（防 TOCTOU），第二轮再变
 *   即 TARGET_CHANGED fail-closed；MCP 身份四元组变化同理拒绝；
 * - 审计写入失败一律返回 AUDIT_UNAVAILABLE（not_sent），工具绝不无审计执行；
 * - 中止信号或拒绝都以 after_user_action 闭合，调用方据此短路同批后续调用；
 * - 函数不抛出工具裁决错误——所有失败都以 isError 结果闭合返回。
 */
export async function resolveToolApproval(deps: ToolApprovalDeps): Promise<ToolApprovalOutcome> {
  const {
    call,
    finalInput,
    tool,
    rootDir,
    executionCwd,
    sandbox,
    mode,
    permissionRules,
    resolvePermissionRuleEntries,
    onPersistApprovalRule,
    preApproved,
    approvalChannel,
    approvalCache,
    hardDenial,
    neverFailures,
    policy,
    signal,
    audit,
    failure,
  } = deps;
  let shell = deps.shell;
  const executionIdentity = deps.executionIdentity;
  let auditFields: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 2; attempt++) {
    const activeMode: SessionMode = typeof mode === 'function' ? mode() : mode;
    const repeatKey = createHash('sha256')
      .update(stableJsonStringify([call.name, finalInput]))
      .digest('hex');
    if (neverFailures.has(repeatKey)) {
      try {
        await audit('tool.decided', { decision: 'deny', decisionSource: 'repeat_block' });
        await audit('tool.finished', { status: 'blocked', errorCode: 'REPEAT_BLOCKED' });
      } catch {
        return {
          result: failure(
            'Audit unavailable; tool was not started',
            'AUDIT_UNAVAILABLE',
            'after_user_action',
            {
              version: 1,
              dispatchOutcome: 'not_sent',
              hostError: { phase: 'audit', code: 'AUDIT_UNAVAILABLE' },
            },
          ),
        };
      }
      return {
        result: failure(
          'Identical failed tool call cannot be repeated in this run',
          'REPEAT_BLOCKED',
        ),
      };
    }

    const hostScopedRules = resolvePermissionRuleEntries?.() ?? [];
    const prepared = prepareToolApproval({
      call,
      finalInput,
      tool,
      shell,
      executionIdentity,
      rootDir,
      sandbox,
      mode: activeMode,
      permissionRules,
      scopedPermissionRules: hostScopedRules,
      approvalCache,
      hardDenial,
      policy,
    });
    const { request, decision, hardDenied: hardDeniedOutcome } = prepared;
    let permitted = decision.decision === 'allow';
    let source: string = decision.source;
    let approvalChoice: ApprovalChoice | undefined;
    if (decision.decision === 'ask') {
      let choice: ApprovalChoice = 'deny_once';
      const usePreApproved =
        attempt === 0 && preApproved && preApproved.inputFingerprint === prepared.inputFingerprint;
      if (usePreApproved) {
        choice = preApproved.choice;
      } else {
        try {
          choice = (await approvalChannel?.requestApproval(request, signal)) ?? 'deny_once';
        } catch {
          choice = 'cancel';
        }
      }
      approvalChoice = choice;
      if (choice === 'allow_session' && request.sessionAllowed) {
        if (request.suggestedRule && !request.executionIdentity && !request.shell?.scriptDigest) {
          approvalCache.upsertRule({
            action: request.suggestedRule.action,
            resource: request.suggestedRule.resource,
            effect: 'allow',
            maxClass: request.suggestedRule.maxClass,
          });
        } else {
          approvalCache.set(request, 'allow');
        }
      }
      if (choice === 'deny_session') {
        approvalCache.set(request, 'deny');
      }
      if (
        (choice === 'allow_project' || choice === 'allow_global') &&
        request.suggestedRule &&
        (!usePreApproved || !preApproved.persisted) &&
        onPersistApprovalRule
      ) {
        const persistScope = choice === 'allow_project' ? 'project' : 'global';
        if (persistScope === 'global' || request.projectRuleAllowed) {
          const entry: PermissionRuleEntry = {
            id: `${persistScope}_${randomUUID().slice(0, 8)}`,
            action: request.suggestedRule.action,
            resource: request.suggestedRule.resource,
            effect: 'allow',
            maxClass: request.suggestedRule.maxClass,
            createdAt: Date.now(),
          };
          try {
            await onPersistApprovalRule(persistScope, entry, request);
          } catch {
            // 持久化受项目信任或摘要门禁拦截时，仅本次放行不静默扩大持久化授权
          }
        }
      }
      permitted =
        choice === 'allow_once' ||
        (choice === 'allow_session' && request.sessionAllowed) ||
        (choice === 'allow_project' && Boolean(request.projectRuleAllowed)) ||
        (choice === 'allow_global' && !isExternalDelegation(request.capabilities));
      source = request.autoReview?.layer
        ? 'auto_review'
        : approvalChannel || usePreApproved
          ? 'human'
          : 'non_interactive';
    }
    auditFields = shell
      ? {
          shell: shell.interpreter,
          cwdDigest: createHash('sha256').update(shell.cwd).digest('hex'),
          executableDigest: shell.executableDigest,
          executionFingerprint: shell.executionFingerprint,
          ...commandAuditSummary(shell.command),
        }
      : executionIdentity
        ? {
            serverIdentity: executionIdentity.serverIdentity,
            connectionGeneration: executionIdentity.connectionGeneration,
            catalogEpoch: executionIdentity.catalogEpoch,
            toolDigest: executionIdentity.toolDigest,
          }
        : {};
    try {
      await audit('tool.decided', {
        decision: permitted ? 'allow' : 'deny',
        decisionSource: source,
        ...(request.autoReview?.layer ? { layer: request.autoReview.layer } : {}),
        ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
        ...(decision.ruleScope ? { ruleScope: decision.ruleScope } : {}),
        ...(request.riskClass ? { maxClass: request.riskClass } : {}),
        ...(approvalChoice ? { approvalChoice } : {}),
        ...(hardDeniedOutcome?.fields ?? {}),
        ...auditFields,
      });
    } catch {
      return {
        result: failure(
          'Audit unavailable; tool was not started',
          'AUDIT_UNAVAILABLE',
          'after_user_action',
          {
            version: 1,
            dispatchOutcome: 'not_sent',
            hostError: { phase: 'audit', code: 'AUDIT_UNAVAILABLE' },
          },
        ),
      };
    }
    if (!permitted || signal?.aborted) {
      const code = signal?.aborted ? 'ABORTED' : (hardDeniedOutcome?.code ?? 'PERMISSION_DENIED');
      try {
        await audit('tool.finished', { status: 'denied', errorCode: code });
      } catch {
        return {
          result: failure('Audit result unavailable', 'AUDIT_UNAVAILABLE', 'after_user_action', {
            version: 1,
            dispatchOutcome: 'not_sent',
            hostError: { phase: 'audit', code: 'AUDIT_UNAVAILABLE' },
          }),
        };
      }
      return {
        result: failure(
          signal?.aborted
            ? 'Operation cancelled'
            : (hardDeniedOutcome?.message ?? 'Tool permission denied'),
          code,
          signal?.aborted
            ? 'after_user_action'
            : (hardDeniedOutcome?.retryPolicy ?? 'after_user_action'),
        ),
      };
    }
    if (shell) {
      try {
        const next = tool.approvalScope?.(finalInput, rootDir, executionCwd);
        if (next?.executionFingerprint !== shell.executionFingerprint) {
          if (attempt === 0 && next) {
            try {
              await audit('tool.target_changed', { status: 'redeciding' });
            } catch {
              return {
                result: failure(
                  'Audit unavailable; tool was not started',
                  'AUDIT_UNAVAILABLE',
                  'after_user_action',
                  {
                    version: 1,
                    dispatchOutcome: 'not_sent',
                    hostError: { phase: 'audit', code: 'AUDIT_UNAVAILABLE' },
                  },
                ),
              };
            }
            shell = next;
            continue;
          }
          await audit('tool.finished', { status: 'target_changed', errorCode: 'TARGET_CHANGED' });
          return {
            result: failure(
              'Execution target changed after approval',
              'TARGET_CHANGED',
              'after_user_action',
            ),
          };
        }
      } catch {
        return {
          result: failure(
            'Execution target changed after approval',
            'TARGET_CHANGED',
            'after_user_action',
          ),
        };
      }
    }
    if (executionIdentity) {
      try {
        const nextIdentity = tool.executionIdentity?.(finalInput, rootDir);
        if (
          !nextIdentity ||
          nextIdentity.serverIdentity !== executionIdentity.serverIdentity ||
          nextIdentity.connectionGeneration !== executionIdentity.connectionGeneration ||
          nextIdentity.catalogEpoch !== executionIdentity.catalogEpoch ||
          nextIdentity.toolDigest !== executionIdentity.toolDigest
        ) {
          await audit('tool.finished', {
            status: 'identity_changed',
            errorCode: 'MCP_TOOL_CHANGED',
          });
          return {
            result: failure(
              'Tool execution identity changed after approval',
              'MCP_TOOL_CHANGED',
              'after_user_action',
              {
                version: 1,
                dispatchOutcome: 'not_sent',
                hostError: { phase: 'validation', code: 'MCP_TOOL_CHANGED' },
              },
            ),
          };
        }
      } catch {
        return {
          result: failure(
            'Tool execution identity check failed after approval',
            'MCP_TOOL_CHANGED',
            'after_user_action',
            {
              version: 1,
              dispatchOutcome: 'not_sent',
            },
          ),
        };
      }
    }
    break;
  }
  return { shell, auditFields };
}
