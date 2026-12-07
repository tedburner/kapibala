import fs from 'node:fs/promises';
import {
  compareSkillPaths,
  readBoundedSkillText,
  skillDigest,
  skillPathKey,
} from '../skills/scanner.js';
import { parseAgentDocument } from './frontmatter.js';
import { scanAgentRoot } from './scanner.js';
import {
  AGENT_LIMITS,
  type AgentDefinition,
  type AgentDiagnostic,
  type AgentListFilter,
  type AgentMetadata,
  type AgentRoot,
} from './types.js';

/**
 * 声明式代理注册表；刷新原子替换快照，加载时重新核验文件指纹。
 *
 * 优先级：项目 `.kapibala/agents` → 项目 `.agents/agents` → 全局 `.kapibala/agents`
 * → 全局 `.agents/agents` → 插件包；同名代理由高优先级来源胜出。
 */
export class AgentRegistry {
  private definitions = new Map<string, AgentMetadata>();
  private warnings: AgentDiagnostic[] = [];
  private revisionValue = '';
  private readonly rootList: readonly AgentRoot[];

  constructor(roots: readonly AgentRoot[]) {
    this.rootList = structuredClone(roots);
  }

  /** 获取独立诊断副本；调用方不能修改生效候选。 */
  get diagnostics(): AgentDiagnostic[] {
    return structuredClone(this.warnings);
  }

  /** 扫描根副本（含信任与物理边界声明）。 */
  get roots(): AgentRoot[] {
    return structuredClone([...this.rootList]);
  }

  /** 快照标识；正文、来源或可用性变化都会改变它。 */
  get revision(): string {
    return this.revisionValue;
  }

  /** 每轮开始重新发现；取消不发布半个快照，坏文件仅产生诊断。 */
  async refresh(signal?: AbortSignal): Promise<void> {
    const candidates: AgentMetadata[] = [];
    const diagnostics: AgentDiagnostic[] = [];
    for (const root of this.rootList) {
      const result = await scanAgentRoot(root, signal);
      candidates.push(...result.agents);
      diagnostics.push(...result.diagnostics);
    }
    candidates.sort((a, b) => a.priority - b.priority || compareSkillPaths(a.filePath, b.filePath));
    const definitions = new Map<string, AgentMetadata>();
    const physical = new Set<string>();
    for (const candidate of candidates) {
      const existing = definitions.get(candidate.name);
      if (existing?.available) {
        diagnostics.push({
          code: 'AGENT_SHADOWED',
          level: 'warn',
          path: candidate.filePath,
          message: '同名代理被更高优先级来源覆盖',
          winnerPath: existing.filePath,
          loserPath: candidate.filePath,
        });
        continue;
      }
      if (!candidate.available && existing) continue;
      const identity = skillPathKey(candidate.filePath);
      if (physical.has(identity)) continue;
      if (candidate.available) physical.add(identity);
      definitions.set(candidate.name, candidate);
    }
    signal?.throwIfAborted();
    this.definitions = definitions;
    this.warnings = diagnostics;
    this.revisionValue = skillDigest(
      JSON.stringify(
        [...definitions.values()].map((agent) => [
          agent.name,
          agent.scope,
          agent.priority,
          agent.sourceRoot,
          agent.filePath,
          agent.contentDigest,
          agent.available,
        ]),
      ),
    );
  }

  /** 按名称查询胜出元数据副本；未知名称返回 undefined，正文仅由 `load` 懒读取。 */
  get(name: string): AgentMetadata | undefined {
    const value = this.definitions.get(name);
    return value ? structuredClone(value) : undefined;
  }

  /** 列出代理；默认只看可用条目，设置页可显式包含不可用候选与诊断。 */
  list(filter: AgentListFilter = {}): AgentMetadata[] {
    return [...this.definitions.values()]
      .filter((agent) => filter.includeUnavailable || agent.available)
      .filter((agent) => !filter.mode || agent.mode === 'all' || agent.mode === filter.mode)
      .sort((a, b) => a.priority - b.priority || compareSkillPaths(a.name, b.name))
      .map((agent) => structuredClone(agent));
  }

  /**
   * 复核配置根、词法发现路径与原文件字节后返回正文。
   *
   * 失败边界：
   * - 代理不存在 → `AGENT_NOT_FOUND`；
   * - 未信任或被剥离执行扩展 → `AGENT_UNAVAILABLE`；
   * - 文件漂移或摘要不符 → `AGENT_CHANGED`，要求开始新运行刷新。
   */
  async load(name: string, signal?: AbortSignal): Promise<AgentDefinition> {
    const agent = this.get(name);
    if (!agent) {
      throw new Error(`Agent not found: ${name}`);
    }
    if (!agent.available) {
      throw new Error(agent.unavailableReason ?? `Agent "${name}" is unavailable`);
    }
    try {
      const root = await fs.realpath(agent.discoveryRoot);
      const target = await fs.realpath(agent.discoveryPath);
      if (
        skillPathKey(root) !== skillPathKey(agent.sourceRoot) ||
        skillPathKey(target) !== skillPathKey(agent.filePath)
      )
        throw new Error('changed');
      const raw = await readBoundedSkillText(target, AGENT_LIMITS.fileBytes, signal);
      if (skillDigest(raw) !== agent.contentDigest) throw new Error('changed');
      const parsed = parseAgentDocument(raw, target, agent.scope);
      if (!parsed.available)
        throw new Error(parsed.unavailableReason ?? 'agent became unavailable');
      return { ...agent, body: parsed.body };
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`Agent "${name}" changed or is unavailable`);
    }
  }
}
