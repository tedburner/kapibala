import {
  type ApprovalBatchItem,
  type ApprovalImpact,
  type ApprovalRequest,
  type SuggestedPermissionRule,
  extractPatchTargetPaths,
} from '@kiturone/kapibala';
import type {
  WireApprovalBatchItem,
  WireApprovalImpact,
  WireSuggestedPermissionRule,
} from '@kiturone/kapibala-host/protocol';
import { escapeApprovalText } from '../ui/approval.js';
import { containsSensitiveMarker, redactCommonSecrets, sanitizeDisplayText } from './redaction.js';

/** 审批提示的总长度上限；命令必须完整展示，超限拒绝而非截断。 */
const MAX_TARGET_LENGTH = 2_000;
/** 单个字段上限；命令与说明仍需完整可读，路径类字段应远小于此值。 */
const MAX_FIELD_LENGTH = 400;
/** 审批卡 `suggestedRule.resource` 跨进程长度硬上限（与 Wire Schema 对齐）。 */
const MAX_SUGGESTED_RESOURCE_LENGTH = 512;
/** 审批卡 `impact.writes` 跨进程条目数上限（与 Wire Schema 对齐）。 */
const MAX_IMPACT_WRITES = 64;
/** 审批卡单条写入路径跨进程长度上限（与 Wire Schema 对齐）。 */
const MAX_IMPACT_WRITE_LENGTH = 1_024;
/** 审批卡批次明细跨进程条目数上限（与 Wire Schema 对齐）。 */
const MAX_BATCH_ITEMS = 32;
/** MCP 工具输入只展示少量常见定位字段，其余参数不进入审批通道。 */
const MCP_INPUT_FIELDS = ['path', 'file', 'command', 'query', 'url', 'name', 'pattern'] as const;

type Sanitizer = (value: unknown, maximum?: number) => string | undefined;

/** 先替换已知凭据，再拒绝残留敏感词；打码后的值不足以说明副作用时整体拒绝。 */
function createSanitizer(redact?: (text: string) => string): Sanitizer {
  return (value, maximum = MAX_FIELD_LENGTH) => {
    if (typeof value !== 'string' || containsSensitiveMarker(value)) return undefined;
    const redacted = redact ? redact(value) : redactCommonSecrets(value);
    return sanitizeDisplayText(redacted, maximum);
  };
}

/** 执行身份字段必须完整且未被脱敏改写；控制字符可见转义后再检查预算。 */
function describeExecutionField(
  value: string,
  maximum: number,
  redact?: (text: string) => string,
): string | undefined {
  if (!value || containsSensitiveMarker(value)) return undefined;
  const redacted = redact ? redact(value) : redactCommonSecrets(value);
  if (redacted !== value) return undefined;
  // 先转义原有反斜线，区分字面量 \n 与真正的换行，避免显示身份混淆。
  const shown = escapeApprovalText(value.replaceAll('\\', '\\\\'));
  return shown.length <= maximum ? shown : undefined;
}

function describeMcpStart(input: Record<string, unknown>, safe: Sanitizer): string | undefined {
  const serverName = safe(input.serverName, 120);
  const source = safe(input.source, 20);
  const type = safe(input.type, 20);
  const target = safe(input.target, 400);
  const cwd = safe(input.cwd, 300);
  if (!serverName || !target) return undefined;
  const lines = [`启动 MCP 服务: ${serverName}`];
  if (source) lines.push(`来源: ${source}`);
  if (type) lines.push(`传输: ${type}`);
  lines.push(`目标: ${target}`);
  if (cwd) lines.push(`工作目录: ${cwd}`);
  // args、env 与 scriptDigest 可能夹带凭据，审批只展示可解释的身份与目标。
  return lines.join('\n');
}

/**
 * 脱敏并限幅审批卡自动推导的建议规则预览；若 `resource` 命中敏感词、经凭据脱敏改写或超过 `512` 字符则省略（返回 `undefined`），
 * 绝不向远端客户端回传截断或含密钥的规则模式。
 */
export function sanitizeSuggestedRule(
  rule: SuggestedPermissionRule,
  redact?: (text: string) => string,
): WireSuggestedPermissionRule | undefined {
  const action = sanitizeDisplayText(rule.action, 256);
  if (!action) return undefined;
  if (
    typeof rule.resource !== 'string' ||
    !rule.resource ||
    rule.resource.length > MAX_SUGGESTED_RESOURCE_LENGTH ||
    containsSensitiveMarker(rule.resource)
  ) {
    return undefined;
  }
  const redacted = redact ? redact(rule.resource) : redactCommonSecrets(rule.resource);
  if (redacted !== rule.resource) return undefined;
  const resource = sanitizeDisplayText(redacted, MAX_SUGGESTED_RESOURCE_LENGTH + 1);
  if (!resource || resource.length > MAX_SUGGESTED_RESOURCE_LENGTH) return undefined;
  return {
    action,
    resource,
    maxClass: rule.maxClass,
  };
}

/**
 * 脱敏并限幅审批影响面摘要（`writes <= 64` 条，每条脱敏且 `<= 1024` 字符）；
 * 任一写入路径命中敏感标记或无法净化时返回 `undefined`（调用方须 fail-closed）。
 */
export function sanitizeApprovalImpact(
  impact: ApprovalImpact,
  redact?: (text: string) => string,
): WireApprovalImpact | undefined {
  const safe = createSanitizer(redact);
  const writes: string[] = [];
  for (const rawPath of impact.writes.slice(0, MAX_IMPACT_WRITES)) {
    const cleaned = safe(rawPath, MAX_IMPACT_WRITE_LENGTH);
    if (!cleaned) return undefined;
    writes.push(cleaned);
  }
  return {
    writes,
    network: Boolean(impact.network),
  };
}

/**
 * 逐项校验、脱敏并限幅 `P2.1` 批次合并审批明细（`<= 32` 条）；
 * 任一子项的 `summary`、`toolName`、`id` 或 `impact.writes` 命中敏感词、无法净化或在 `run_command` 中含已知凭据时返回 `undefined`（fail-closed）。
 */
export function sanitizeApprovalBatchItems(
  items: readonly ApprovalBatchItem[],
  redact?: (text: string) => string,
): WireApprovalBatchItem[] | undefined {
  const safe = createSanitizer(redact);
  const sanitized: WireApprovalBatchItem[] = [];
  for (const item of items.slice(0, MAX_BATCH_ITEMS)) {
    const id = sanitizeDisplayText(item.id, 256);
    const toolName = sanitizeDisplayText(item.toolName, 256);
    if (!id || !toolName) return undefined;
    const summary =
      toolName === 'run_command'
        ? describeExecutionField(item.summary, MAX_FIELD_LENGTH, redact)
        : safe(item.summary, MAX_FIELD_LENGTH);
    if (!summary) return undefined;
    const impact = sanitizeApprovalImpact(item.impact, redact);
    if (!impact) return undefined;
    sanitized.push({
      id,
      toolName,
      summary,
      impact,
    });
  }
  return sanitized;
}

/**
 * 生成跨进程审批展示文本；无法安全说明目标时返回 undefined，调用方必须拒绝。
 * 子代理与 MCP 工具只展示工具名、角色和目标摘要，不搬运完整 prompt 或参数对象；
 * 若请求包含 `batchItems`（`length > 1`），会同步逐项校验全部批次子项，任一项不安全即整体返回 `undefined`。
 */
export function describeApproval(
  request: ApprovalRequest,
  redact?: (text: string) => string,
): string | undefined {
  if (request.batchItems && request.batchItems.length > 1) {
    if (!sanitizeApprovalBatchItems(request.batchItems, redact)) return undefined;
  }
  const safe = createSanitizer(redact);
  const server = request.executionIdentity?.serverIdentity;
  if (typeof server === 'string' && server) {
    const serverName = sanitizeDisplayText(server, 120);
    const toolName = sanitizeDisplayText(request.toolName, 160);
    if (!serverName || !toolName) return undefined;
    const fields: string[] = [];
    for (const key of MCP_INPUT_FIELDS) {
      const value = request.input[key];
      if (typeof value !== 'string') continue;
      const shown = safe(value, 200);
      if (!shown) return undefined;
      fields.push(`${key}: ${shown}`);
      if (fields.length >= 4) break;
    }
    const target = [`MCP ${serverName} · ${toolName}`, ...fields].join('\n');
    return target.length <= MAX_TARGET_LENGTH ? target : undefined;
  }
  switch (request.toolName) {
    case 'write_file':
    case 'edit_file':
    case 'multi_edit': {
      const filePath = safe(request.input.path);
      return filePath ? `${request.toolName} ${filePath}` : undefined;
    }
    case 'apply_patch': {
      const rawPaths =
        request.impactedPaths && request.impactedPaths.length > 0
          ? [...request.impactedPaths]
          : typeof request.input.patch === 'string'
            ? extractPatchTargetPaths(request.input.patch)
            : [];
      if (rawPaths.length === 0 || rawPaths.length > 64) return undefined;
      const shown: string[] = [];
      for (const candidate of rawPaths.slice(0, 8)) {
        const cleaned = safe(candidate, 240);
        if (!cleaned) return undefined;
        shown.push(cleaned);
      }
      const suffix = rawPaths.length > shown.length ? ` 等 ${rawPaths.length} 个文件` : '';
      const target = `apply_patch: ${shown.join(', ')}${suffix}`;
      return target.length <= MAX_TARGET_LENGTH ? target : undefined;
    }
    case 'web_fetch': {
      if (typeof request.input.url !== 'string') return undefined;
      let cleanUrl = request.input.url.trim();
      try {
        const parsed = new URL(cleanUrl);
        cleanUrl = `${parsed.origin}${parsed.pathname}`;
      } catch {
        cleanUrl = cleanUrl.split(/[?#]/)[0] ?? '';
      }
      const shown = safe(cleanUrl, 400);
      return shown ? `web_fetch ${shown}` : undefined;
    }
    case 'run_command': {
      if (!request.shell) return undefined;
      const command = describeExecutionField(request.shell.command, 800, redact);
      const cwd = describeExecutionField(request.shell.cwd, 300, redact);
      const interpreter = describeExecutionField(
        request.shell.executablePath ?? request.shell.interpreter,
        300,
        redact,
      );
      if (!command || !cwd || !interpreter) return undefined;
      const target = `解释器: ${interpreter}\n工作目录: ${cwd}\n完整命令: ${command}`;
      return target.length <= MAX_TARGET_LENGTH ? target : undefined;
    }
    case 'mcp_start':
      return describeMcpStart(request.input, safe);
    case 'spawn_agent': {
      const description = safe(request.input.description, 300);
      if (!description) return undefined;
      const role = safe(request.input.role, 40);
      const cwd = safe(request.input.cwd, 300);
      const lines = [`派生子代理${role ? `（${role}）` : ''}: ${description}`];
      if (cwd) lines.push(`工作目录: ${cwd}`);
      // prompt 是完整指令且常含业务上下文，审批只展示任务摘要。
      return lines.join('\n');
    }
    case 'wait_agent': {
      const ids = Array.isArray(request.input.agentIds) ? request.input.agentIds : [];
      if (!ids.length || ids.length > 64) return undefined;
      const shown: string[] = [];
      for (const id of ids.slice(0, 5)) {
        const value = safe(id, 128);
        if (!value) return undefined;
        shown.push(value);
      }
      const suffix = ids.length > shown.length ? ` 等 ${ids.length} 个` : '';
      return `等待子代理: ${shown.join(', ')}${suffix}`;
    }
    case 'cancel_agent': {
      const agentId = safe(request.input.agentId, 128);
      if (!agentId) return undefined;
      const reason = safe(request.input.reason, 200);
      return reason ? `取消子代理: ${agentId}\n原因: ${reason}` : `取消子代理: ${agentId}`;
    }
    case 'load_skill': {
      const name = safe(request.input.name, 128);
      return name ? `加载技能: ${name}` : undefined;
    }
    default:
      return undefined;
  }
}
