import type { CanonicalMessage, ModelRequest, ToolFileChangeFacts } from '../../types/index.js';

/**
 * 运行时钩子契约：宿主与插件在固定切点观察或调整流程。
 * 通知型切点由 HookRegistry.emit 串行触发；需要返回值的 prompt:submit / model:before /
 * tool:before / tool:after / turn:stop 由执行方（AgentSession / AgentLoop / ToolExecutor）
 * 自行遍历并消费返回值。
 */

/** 声明式 `.kapibala/hooks.json` 支持的四个确定性生命周期事件名（019 §7.1）。 */
export const HOOK_CONFIG_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
] as const;

/** 声明式 `.kapibala/hooks.json` 事件名联合。 */
export type HookConfigEvent = (typeof HOOK_CONFIG_EVENTS)[number];

/** 单条声明式钩子配置项；`matcher` 仅对 `PreToolUse` / `PostToolUse` 按工具名生效。 */
export interface HookConfigEntry {
  /** 可选稳定标识；缺省时由宿主按来源与位置推导确定性 ID，供启停开关与 UI 引用。 */
  readonly id?: string;
  /** 经宿主解释器执行的命令字符串（单帧 JSON 经 stdin 传入）。 */
  readonly command: string;
  /** 可选工具名匹配正则或竖线分隔模式（如 `write_file|edit_file`）；省略或 `*` 匹配全部工具。 */
  readonly matcher?: string;
  /** 可选单次执行超时（毫秒），默认 `10_000`，硬上限 `60_000`。 */
  readonly timeoutMs?: number;
  /** 可选启用开关；缺省视为 `true`。 */
  readonly enabled?: boolean;
  /** 可选人类可读说明，用于 CLI `/hooks` 与桌面资源页展示。 */
  readonly description?: string;
}

/** 声明式钩子配置文件结构（`~/.kapibala/hooks.json` 与 `<projectRoot>/.kapibala/hooks.json` 共用）。 */
export interface HookConfigFile {
  readonly version: 1;
  readonly hooks: Partial<Record<HookConfigEvent, HookConfigEntry[]>>;
}

/** 钩子返回 `additionalContext` 注入上下文时的硬字节上限（8 KiB），防止单个钩子撑爆上下文窗口。 */
export const HOOK_ADDITIONAL_CONTEXT_MAX_BYTES = 8 * 1024;

/** 单轮交互中 `turn:stop`（`Stop`）钩子最多阻断并续跑模型的次数硬上限，杜绝失败检查造成死循环。 */
export const MAX_STOP_HOOK_CONTINUATIONS = 3;

/**
 * 将钩子返回的附加文本按 UTF-8 字节边界安全截断至 `maxBytes`（默认 8 KiB），
 * 绝不切坏多字节字符（如中文或 emoji）。
 */
export function clampHookAdditionalContext(
  text: string,
  maxBytes = HOOK_ADDITIONAL_CONTEXT_MAX_BYTES,
): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

/** 钩子切点；session:start / session:end 由会话初始化与销毁触发，其余在单次交互流程内触发。 */
export type HookPoint =
  | 'session:start'
  | 'session:end'
  | 'prompt:submit'
  | 'model:before'
  | 'model:after'
  | 'tool:before'
  | 'tool:after'
  | 'turn:stop'
  | 'error';

/** 传给每个钩子的运行上下文；signal 与当前执行的取消联动，未提供表示该切点不可取消。 */
export interface HookContext {
  readonly signal?: AbortSignal;
  readonly logger?: (msg: string) => void;
}

/**
 * `prompt:submit`（`UserPromptSubmit`）切点裁决结果：
 * - `continue`：放行本轮提交，可选附带 `additionalContext`（注入前统一裁剪至 `<= 8 KiB`）；
 * - `block`：硬阻断本轮提交，不持久化消息、不调用模型并向用户报告 `reason`。
 */
export type PromptSubmitDecision =
  | { action: 'continue'; additionalContext?: string }
  | { action: 'block'; reason: string };

/**
 * tool:before 的裁决结果：continue 放行；skip 不执行工具，以 result 作为工具结果落盘；
 * block（退出码 2）硬拒绝该工具调用并将 reason 作为错误回传模型；
 * modify 用替换后的入参继续（仍会经过后续 Core 硬禁区与人工权限审批，绝不构成绕过通道）。
 */
export type ToolDecision =
  | { action: 'continue' }
  | { action: 'skip'; result: string; isError?: boolean }
  | { action: 'block'; reason: string }
  | { action: 'modify'; input: Record<string, unknown> };

/**
 * `tool:after`（`PostToolUse`）切点可选返回：
 * 可附加 `additionalContext` 或退出码 `2` 产生的 `block + reason` 反馈，拼接回工具结果供模型下一步修复。
 */
export interface ToolAfterFeedback {
  readonly additionalContext?: string;
  readonly block?: boolean;
  readonly reason?: string;
}

/**
 * `turn:stop`（`Stop`）切点裁决结果：
 * - `continue`：允许模型结束本轮交互；
 * - `block`：阻断结束并将 `reason` 包装为系统反馈续跑下一步（单轮硬上限 `MAX_STOP_HOOK_CONTINUATIONS = 3` 次）。
 */
export type TurnStopDecision = { action: 'continue' } | { action: 'block'; reason: string };

/** 各切点的处理器签名；未注册的切点直接跳过，处理器抛出的异常向上传播。 */
export interface HookHandlers {
  'session:start'?: (ctx: HookContext) => void | Promise<void>;
  'session:end'?: (ctx: HookContext) => void | Promise<void>;
  'prompt:submit'?: (
    ctx: HookContext,
    payload: { prompt: string; runId: string; sessionId: string },
  ) => PromptSubmitDecision | void | Promise<PromptSubmitDecision | undefined> | Promise<void>;
  'model:before'?: (ctx: HookContext, req: ModelRequest) => ModelRequest | Promise<ModelRequest>;
  /** 收到的是即将进入历史的完整 assistant 消息；执行方会校验钩子未改动身份与受保护内容。 */
  'model:after'?: (ctx: HookContext, res: { message: CanonicalMessage }) => void | Promise<void>;
  'tool:before'?: (
    ctx: HookContext,
    call: { id: string; name: string; input: Record<string, unknown> },
  ) => ToolDecision | Promise<ToolDecision>;
  'tool:after'?: (
    ctx: HookContext,
    call: { id: string; name: string; input: Record<string, unknown> },
    result: {
      output: string;
      isError: boolean;
      /** 内置文件工具成功提交后提供的独立副本；缺省时无法从结果确定改动清单。 */
      fileChanges?: readonly Pick<ToolFileChangeFacts, 'path' | 'operation'>[];
    },
  ) => ToolAfterFeedback | void | Promise<ToolAfterFeedback | undefined> | Promise<void>;
  'turn:stop'?: (
    ctx: HookContext,
    payload: { message: CanonicalMessage; step: number; continuationCount: number },
  ) => TurnStopDecision | void | Promise<TurnStopDecision | undefined> | Promise<void>;
  error?: (ctx: HookContext, err: Error) => void | Promise<void>;
}
