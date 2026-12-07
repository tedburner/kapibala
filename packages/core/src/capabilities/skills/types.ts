import type { ResourceProvenance } from '../../types/index.js';

/** 技能知识来源；层级决定覆盖顺序，不授予文件或执行权限。 */
export type SkillScope = 'builtin' | 'global' | 'project';
/** 技能生命周期阶段：进入目录、发现期排除、正文成功加载。 */
export type SkillLifecyclePhase = 'discovered' | 'skipped' | 'loaded';
/** 生命周期事件；只记录发现事实与受控原因码，不携带正文、凭据或模型可见承诺。 */
export interface SkillLifecycleEvent {
  phase: SkillLifecyclePhase;
  name: string;
  scope: SkillScope;
  sourceRoot: string;
  filePath: string;
  /** 跳过或加载失败的受控原因码；`discovered` / `loaded` 缺省。 */
  code?: string;
  /** 人类可读说明，来自既有诊断或调用控制，不含技能正文。 */
  message?: string;
}
/** 生命周期日志上限；长会话反复刷新与加载时丢最旧事件，避免无界增长。 */
export const SKILL_LIFECYCLE_LIMIT = 200;
/** 结构化技能诊断；路径及文案需由宿主安全展示，不包含正文或凭据。 */
export interface SkillDiagnostic {
  code: string;
  level: 'warn' | 'error';
  path: string;
  message: string;
  winnerPath?: string;
  loserPath?: string;
}
/** 已校验的文件内容；available=false 的执行扩展仅供诊断，不得激活。 */
export interface SkillDocument {
  name: string;
  description: string;
  body: string;
  when?: string;
  license?: string;
  compatibility?: string;
  argumentHint?: string;
  metadata?: Readonly<Record<string, string>>;
  frontmatter: Readonly<Record<string, unknown>>;
  allowedTools?: readonly string[];
  /** 受控模型覆写：已启用 Profile id 或场景角色；非法值缺失时由调用方降级当前模型。 */
  model?: string;
  /** 受控推理力度覆写。 */
  effort?: 'low' | 'medium' | 'high' | 'inherit';
  /** 技能执行上下文；`fork` 走两阶段隔离子会话，不阻塞父工具事务。 */
  context?: 'inline' | 'fork';
  /** 仅 `context: fork` 时生效的自定义代理名称。 */
  agent?: string;
  /** 是否允许本地词法自动激活提示；缺省 true，显式 false 时只保留手动调用。 */
  autoinvoke?: boolean;
  modelInvocable: boolean;
  userInvocable: boolean;
  available: boolean;
  unavailableReason?: string;
  diagnostics: readonly SkillDiagnostic[];
}
/** 宿主显式提供的扫描根；项目缺省不可信，boundary 必须是授权物理边界。 */
export interface SkillRoot {
  path: string;
  scope: SkillScope;
  kind?: 'native' | 'agents' | 'plugin';
  priority?: number;
  provenance?: ResourceProvenance;
  trusted?: boolean;
  boundary?: string;
}
/** 可查询元数据；文件指纹来自发现快照，加载前必须重新核验。 */
export interface SkillMetadata extends Omit<SkillDocument, 'body' | 'frontmatter' | 'diagnostics'> {
  scope: SkillScope;
  provenance?: ResourceProvenance;
  sourceRoot: string;
  filePath: string;
  baseDir: string;
  contentDigest: string;
  /** 原词法发现身份；加载重核根链接，不以旧物理文件继续授权。 */
  discoveryRoot: string;
  discoveryPath: string;
  priority: number;
  disabled: boolean;
}
/** 完整快照实体；正文仅在校验通过后按需进入模型历史。 */
export interface SkillDefinition extends SkillMetadata {
  body: string;
}
/** 已批准资产的物理路径及原字节摘要；读取必须在字节上复核，并受宿主的包大小预算限制。 */
export interface SkillApprovedAssets {
  readonly digests: ReadonlyMap<string, string>;
  readonly maxFileBytes: number;
}
/** 会话技能选项；无根即不扫描 home，disabled 名称不能由项目配置重新启用。 */
export interface SkillOptions {
  roots: readonly SkillRoot[];
  enabled?: boolean;
  disabled?: readonly string[];
  /** 宿主复核受摘要批准的扫描根；键为绝对扫描路径，null 表示批准失效，缺键表示无需摘要批准。 */
  readAssetApprovals?: () => Promise<ReadonlyMap<string, SkillApprovedAssets | null>>;
}
/** 技能正文持久来源；只追踪事实，历史来源不恢复授权。 */
export interface SkillContentSource {
  version: 1;
  name: string;
  scope: SkillScope;
  filePath: string;
  baseDir: string;
  contentDigest: string;
  renderedDigest: string;
  caller: 'user' | 'model';
  runId: string;
  invocationId: string;
}
/** 本轮活动记录；pending 只收紧，committed 后才可受控读取资源。 */
export interface SkillActivation {
  definition: SkillDefinition;
  source: SkillContentSource;
  state: 'pending' | 'committed';
  allowedTools?: ReadonlySet<string>;
}
/** 统一默认限额；宿主不得另算一套目录、文件或响应预算。 */
export const SKILL_LIMITS = Object.freeze({
  fileBytes: 128 * 1024,
  frontmatterBytes: 16 * 1024,
  depth: 6,
  directories: 2000,
  entries: 20000,
  descriptionChars: 250,
  catalogTokens: 2000,
  queryTokens: 1000,
  resourceBytes: 64 * 1024,
  resourceFiles: 20,
});
