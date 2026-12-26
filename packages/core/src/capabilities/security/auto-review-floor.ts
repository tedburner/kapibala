/**
 * @fileoverview 两层式 AI 审批风险守卫 Layer 1：确定性安全底线（借鉴 CodeWhale `AUTO_REVIEW`）。
 *
 * 设计约束：
 * - Layer 1 永不交由大模型裁决：可证明安全的只读/常规验证命令直接放行，硬禁区与发包/无人值守破坏操作直接拦截；
 * - 严禁跨信任域：外部代理请求一律不走本地 Auto-Review 放行；
 * - 灰区命令统一返回 `judge`，交由 Layer 2 只读副模型单次裁决。
 */

/** Layer 1 确定性底线判定结果。 */
export type AutoReviewFloorVerdict = 'allow' | 'deny' | 'judge';

/** 运行值守模式：交互式值守 vs 无人值守（Watch / 后台子代理）。 */
export type AutoReviewRunMode = 'attended' | 'unattended';

/** Layer 1 裁决输入。 */
export interface AutoReviewFloorInput {
  readonly toolName: string;
  readonly command?: string;
  readonly targetPath?: string;
  readonly isExternalAgent?: boolean;
  readonly runMode: AutoReviewRunMode;
}

/** Layer 1 裁决输出。 */
export interface AutoReviewFloorResult {
  readonly verdict: AutoReviewFloorVerdict;
  readonly ruleId: string;
  readonly reason: string;
}

const PROTECTED_PATH_RE =
  /(?:^|[/\\])(?:\.git|\.env(?:\.[^/\\]+)?|\.envrc|\.kapibala|\.agents)(?:[/\\]|$)/i;
const PUBLISH_COMMAND_RE =
  /(?:^|\s)(?:npm|pnpm|yarn|cargo)\s+publish(?:\s|$)|(?:^|\s)gh\s+release\s+(?:create|delete|upload)(?:\s|$)/i;
const UNATTENDED_DESTRUCTIVE_RE =
  /(?:^|\s)git\s+(?:push|tag|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D)(?:\s|$)|(?:^|\s)rm\s+-[a-z]*r[a-z]*f(?:\s|$)|(?:^|\s)rm\s+-[a-z]*f[a-z]*r(?:\s|$)/i;
const SHELL_META_RE = /[;&|`$<>()]/;
const SAFE_REDIRECT_SUFFIX_RE = /\s+(?:2>&1|>\/dev\/null)\s*$/g;

const SAFE_READONLY_TOOLS = new Set([
  'read_file',
  'list_dir',
  'grep_search',
  'find_by_name',
  'glob',
  'ls',
]);

const SAFE_ROUTINE_COMMAND_RES: readonly RegExp[] = [
  /^(?:pnpm|npm)\s+(?:test|typecheck|lint|verify|check)(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
  /^(?:vitest|jest|pytest)\s+run(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
  /^(?:cargo|go)\s+test(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
  /^git\s+(?:status|diff|log|rev-parse)(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
];

function stripSafeRedirects(command: string): string {
  let current = command.trim();
  let prev = '';
  while (current !== prev) {
    prev = current;
    current = current.replace(SAFE_REDIRECT_SUFFIX_RE, '').trim();
  }
  return current;
}

/**
 * 执行 Layer 1 确定性安全底线评估。
 *
 * 失败边界：任何无法明确归类为安全只读或已知常规测试命令的调用，均保守落入 `judge` 或 `deny`。
 */
export function evaluateAutoReviewFloor(input: AutoReviewFloorInput): AutoReviewFloorResult {
  if (input.isExternalAgent) {
    return {
      verdict: 'deny',
      ruleId: 'external_trust_boundary',
      reason: '外部代理审批请求严禁由本地 Auto-Review 自动放行',
    };
  }

  if (input.targetPath && PROTECTED_PATH_RE.test(input.targetPath)) {
    return {
      verdict: 'deny',
      ruleId: 'protected_path',
      reason: '目标路径命中受保护敏感目录/文件，底线硬拦截',
    };
  }

  const rawCommand = input.command?.trim();
  if (rawCommand) {
    if (PUBLISH_COMMAND_RE.test(rawCommand)) {
      return {
        verdict: 'deny',
        ruleId: 'release_publish_blocked',
        reason: '发包或正式发布命令由安全底线硬拦截',
      };
    }
    if (input.runMode === 'unattended' && UNATTENDED_DESTRUCTIVE_RE.test(rawCommand)) {
      return {
        verdict: 'deny',
        ruleId: 'unattended_destructive_blocked',
        reason: '无人值守模式下禁止自动执行推送、打标或破坏性清理命令',
      };
    }
    const normalized = stripSafeRedirects(rawCommand);
    if (!SHELL_META_RE.test(normalized)) {
      for (const pattern of SAFE_ROUTINE_COMMAND_RES) {
        if (pattern.test(normalized)) {
          return {
            verdict: 'allow',
            ruleId: 'safe_routine_command',
            reason: '命中确定性只读或常规构建测试命令白名单',
          };
        }
      }
    }
    return {
      verdict: 'judge',
      ruleId: 'gray_zone_command',
      reason: '命令超出确定性白名单，转交只读副模型裁决',
    };
  }

  if (SAFE_READONLY_TOOLS.has(input.toolName)) {
    return {
      verdict: 'allow',
      ruleId: 'safe_readonly_tool',
      reason: '只读检视工具且未命中敏感路径',
    };
  }

  return {
    verdict: 'judge',
    ruleId: 'gray_zone_tool',
    reason: '变更类工具调用超出确定性白名单，转交只读副模型裁决',
  };
}
