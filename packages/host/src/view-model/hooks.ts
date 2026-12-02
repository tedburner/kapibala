/**
 * 声明式生命周期钩子（`.kapibala/hooks.json`）视图模型（0 Node 内置依赖，供桌面渲染层与本地协议共用）。
 */

/** 声明式生命周期钩子事件名联合（与 Core `HookConfigEvent` 同词表）。 */
export type ViewHookEvent = 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop';

/** 钩子配置作用域（用户全局 `~/.kapibala/hooks.json` 或当前项目 `<projectRoot>/.kapibala/hooks.json`）。 */
export type ViewHookScope = 'global' | 'project';

/** 展示与启停管理用的单条声明式生命周期钩子条目。 */
export interface ViewHookEntry {
  readonly id: string;
  readonly scope: ViewHookScope;
  readonly event: ViewHookEvent;
  readonly command: string;
  readonly matcher?: string;
  readonly timeoutMs: number;
  /** 用户当前启停开关状态（持久化于 `~/.kapibala/hooks-state.json` 或配置文件）。 */
  readonly enabled: boolean;
  /** 当前是否真实处于生效状态（项目钩子还须同时满足工作区已信任且 SHA-256 摘要已确认）。 */
  readonly active: boolean;
  readonly description?: string;
}

/** 当前工作区 `.kapibala/hooks.json` 的信任与 SHA-256 摘要确认状态。 */
export interface ViewHooksProjectStatus {
  readonly exists: boolean;
  readonly trusted: boolean;
  readonly approved: boolean;
  readonly pendingApproval: boolean;
  readonly currentSha256?: string;
  readonly approvedSha256?: string;
  readonly invalidCount: number;
  readonly hooks: readonly ViewHookEntry[];
}

/** 声明式生命周期钩子聚合快照（用户全局、当前项目及项目摘要确认状态）。 */
export interface ViewHooksSnapshot {
  readonly globalHooks: readonly ViewHookEntry[];
  readonly projectHooks: readonly ViewHookEntry[];
  readonly projectStatus: ViewHooksProjectStatus;
}
