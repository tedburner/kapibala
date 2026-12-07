import type { ResourceProvenance } from '../../types/index.js';
import type { SubagentRole } from '../security/subagent-policy.js';

/** 代理可见范围；`primary` 只能由用户显式切换，模型不得经 spawn_agent 拉起。 */
export type AgentMode = 'subagent' | 'primary' | 'all';
/** 推理力度覆写；`inherit` 表示沿用父轮或场景默认。 */
export type AgentEffort = 'low' | 'medium' | 'high' | 'inherit';
/** 物理隔离模式；`worktree` 需宿主提供受管 Git Worktree 提供者。 */
export type AgentIsolation = 'inherit' | 'worktree';
/** 代理定义来源层级；项目来源默认不可信，全局来源不因项目未信任而消失。 */
export type AgentScope = 'project' | 'global';

/** 单条代理诊断；只包含路径与受控文案，不携带正文或凭据。 */
export interface AgentDiagnostic {
  code: string;
  level: 'warn' | 'error';
  path: string;
  message: string;
  /** 被覆盖或冲突时给出对手路径，便于设置页展示来源关系。 */
  winnerPath?: string;
  loserPath?: string;
}

/** Frontmatter 规范化后的声明字段；正文单独保存为系统提示词。 */
export interface AgentDeclaration {
  name: string;
  description: string;
  mode: AgentMode;
  role: SubagentRole;
  tools?: readonly string[];
  disallowedTools?: readonly string[];
  /** 场景角色名、已启用 profileId 或 `inherit`。 */
  model?: string;
  effort?: AgentEffort;
  /** 启动时预加载的技能名称列表；仅提示模型加载，不直接授予技能资源权限。 */
  skills?: readonly string[];
  isolation?: AgentIsolation;
  maxSteps?: number;
  /** 仅对普通声明式派生生效；Fork 路径禁止覆写。 */
  omitProjectInstructions?: boolean;
}

/** 已校验代理元数据；正文只在 `load` 复核指纹后进入系统提示词。 */
export interface AgentMetadata extends AgentDeclaration {
  scope: AgentScope;
  provenance?: ResourceProvenance;
  sourceRoot: string;
  filePath: string;
  baseDir: string;
  contentDigest: string;
  /** 原词法发现身份；加载时重核根链接，不以旧物理文件继续授权。 */
  discoveryRoot: string;
  discoveryPath: string;
  priority: number;
  available: boolean;
  unavailableReason?: string;
}

/** 完整代理实体；正文即声明式系统提示词。 */
export interface AgentDefinition extends AgentMetadata {
  body: string;
}

/** 宿主显式提供的代理扫描根；项目缺省不可信，boundary 必须是授权物理边界。 */
export interface AgentRoot {
  path: string;
  scope: AgentScope;
  kind?: 'native' | 'agents' | 'plugin';
  priority?: number;
  provenance?: ResourceProvenance;
  trusted?: boolean;
  boundary?: string;
}

/** 注册表查询过滤；宿主可查看不可用条目，模型只能看到可派生代理。 */
export interface AgentListFilter {
  includeUnavailable?: boolean;
  mode?: 'subagent' | 'primary';
}

/** 单根扫描结果；诊断可包含无效候选，扫描结束后只保留元数据。 */
export interface AgentScanResult {
  agents: AgentMetadata[];
  diagnostics: AgentDiagnostic[];
}

/** 统一代理限额；宿主不得另算一套文件、目录或名称预算。 */
export const AGENT_LIMITS = Object.freeze({
  fileBytes: 128 * 1024,
  frontmatterBytes: 16 * 1024,
  maxAgents: 256,
  entries: 4000,
  depth: 4,
  nameLength: 64,
  descriptionChars: 1024,
  maxSteps: 100,
});
