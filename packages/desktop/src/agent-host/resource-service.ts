import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  type AgentMetadata,
  AgentRegistry,
  type EventLogger,
  digestLogPath,
} from '@kiturone/kapibala';
import { BUILTIN_PROFILES } from '@kiturone/kapibala-host/host';
import {
  HostObservabilityHub,
  InsightsService,
  type McpImportCandidate,
  McpServerApprovalStore,
  PluginsService,
  ProjectMemoryStore,
  getCliAgentRoots,
  importMcpServers,
  installRemoteSkill,
  loadSettings,
  mutateGlobalSettings,
  mutateMcpConfig,
  readMcpApprovalEntries,
  readMcpResourceSnapshot,
  readProvenance,
  readSkillsResourceSnapshot,
  importAgents as runAgentImport,
  importSkills as runSkillImport,
  scanImportableAgents,
  scanImportableMcpServers,
  scanImportableSkills as scanSkillImport,
  uninstallLocalSkill,
} from '@kiturone/kapibala-host/internal';
import type { Output, Params } from '../shared/contracts.js';
import type { Workspaces } from './workspaces.js';

/**
 * 资源管理服务：MCP 服务器配置与技能开关/清单的宿主侧投影。
 *
 * 约束与边界：
 * - 全部写操作走宿主层短事务（mutateMcpConfig / mutateGlobalSettings），服务层不自行落盘；
 *   项目级 MCP 写入的信任门由 `mutateMcpConfig` 统一判定，未信任必然失败；
 * - MCP 编辑保留面板外字段（env/headers/required 等原文），密钥类值不进服务层往返；
 * - MCP 导入只向页面返回脱敏投影，候选携带的完整配置（含 env / headers 值）留在宿主进程。
 */
export class ResourceService {
  constructor(
    private readonly workspaces: Workspaces,
    private readonly eventLogger?: EventLogger,
  ) {}

  private context(workspaceId: string): {
    root: string;
    trusted: boolean;
    home: string;
  } {
    const workspace = this.workspaces.get(workspaceId);
    return { root: workspace.root, trusted: workspace.trusted, home: this.workspaces.home };
  }

  /** 当前工作区对应的 MCP 配置事务目标；项目级信任门在宿主事务内复核。 */
  private mcpTarget(
    context: { root: string; trusted: boolean; home: string },
    scope: 'global' | 'project' | undefined,
  ): {
    scope?: 'global' | 'project';
    homeDir: string;
    projectRoot: string;
    projectTrusted: boolean;
  } {
    return {
      ...(scope ? { scope } : {}),
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
    };
  }

  /** 全局 + 项目声明的只读投影；诊断已过脱敏管道，并并入逐服务器批准状态。 */
  readMcp(workspaceId: string): Output<'resources.readMcp'> {
    const context = this.context(workspaceId);
    const snapshot = readMcpResourceSnapshot({
      homeDir: context.home,
      projectRoot: context.root,
      isProjectTrusted: context.trusted,
    });
    const entries = readMcpApprovalEntries({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
    });
    const store = new McpServerApprovalStore({
      homeDir: context.home,
      projectRoot: context.root,
    });
    return {
      projectTrusted: snapshot.projectTrusted,
      servers: snapshot.servers.map((server) => {
        const entry = entries.get(server.name);
        // 未进入条目表（未信任项目声明、配置损坏）不展示批准态：它本来就不会启动。
        if (!entry) return server;
        let approval: { approved: boolean; approvedAt?: string };
        try {
          const status = store.status({
            name: server.name,
            source: entry.source,
            config: entry.config,
            ...(entry.provenance ? { provenance: entry.provenance } : {}),
          });
          approval = {
            approved: status.approved,
            ...(status.approvedAt ? { approvedAt: status.approvedAt } : {}),
          };
        } catch {
          approval = { approved: false };
        }
        return { ...server, approval };
      }),
      diagnostics: snapshot.diagnostics,
    };
  }

  /**
   * 新增或编辑服务器；编辑保留声明中面板外的字段，改名即移动键位。
   * `keepTransport` 表示原传输声明不满足面板编辑条件（目标串内嵌密钥，快照未提供
   * 未脱敏回填面）：此时保留原 type/command/args/url 原文，仅允许改名与启停，
   * 绝不能用脱敏摘要回写传输字段。
   */
  saveMcpServer(params: Params<'resources.saveMcpServer'>): Output<'resources.readMcp'> {
    const context = this.context(params.workspaceId);
    mutateMcpConfig(
      (file) => {
        file.mcpServers ??= {};
        const sourceName = params.editName ?? params.draft.name;
        const original = (file.mcpServers[sourceName] ?? {}) as Record<string, unknown>;
        if (params.editName && params.editName !== params.draft.name)
          delete file.mcpServers[params.editName];
        const next: Record<string, unknown> = { ...original };
        if (!params.keepTransport && params.draft.type === 'http') {
          next.type = 'http';
          next.url = params.draft.url;
          next.command = undefined;
          next.args = undefined;
        } else if (!params.keepTransport) {
          next.type = 'stdio';
          next.command = params.draft.command;
          if (params.draft.args?.length) next.args = params.draft.args;
          else next.args = undefined;
          next.url = undefined;
        }
        // 编辑不改变启停状态：enabled 是独立开关（resources.toggleMcpServer）；
        // 未显式提供时保留原声明值，新增缺省启用。
        next.enabled =
          params.draft.enabled ?? (typeof original.enabled === 'boolean' ? original.enabled : true);
        file.mcpServers[params.draft.name] = next;
      },
      this.mcpTarget(context, params.scope),
    );
    return this.readMcp(params.workspaceId);
  }

  /** 删除服务器；目标作用域内不存在即拒绝，不跨作用域误删同名声明。 */
  deleteMcpServer(params: Params<'resources.deleteMcpServer'>): Output<'resources.readMcp'> {
    const context = this.context(params.workspaceId);
    mutateMcpConfig(
      (file) => {
        if (file.mcpServers?.[params.name] === undefined)
          throw new Error(
            `MCP_SERVER_NOT_FOUND: '${params.name}' 不在${params.scope === 'project' ? '项目' : '全局'}配置中`,
          );
        delete file.mcpServers[params.name];
      },
      this.mcpTarget(context, params.scope),
    );
    return this.readMcp(params.workspaceId);
  }

  /** 服务器启停（enabled 字段写回目标作用域）；项目级只在受信项目上可写。 */
  toggleMcpServer(params: Params<'resources.toggleMcpServer'>): Output<'resources.readMcp'> {
    const context = this.context(params.workspaceId);
    mutateMcpConfig(
      (file) => {
        const raw = file.mcpServers?.[params.name];
        if (raw === undefined)
          throw new Error(
            `MCP_SERVER_NOT_FOUND: '${params.name}' 不在${params.scope === 'project' ? '项目' : '全局'}配置中`,
          );
        file.mcpServers = file.mcpServers ?? {};
        file.mcpServers[params.name] = {
          ...(raw as Record<string, unknown>),
          enabled: params.enabled,
        };
      },
      this.mcpTarget(context, params.scope),
    );
    return this.readMcp(params.workspaceId);
  }

  /** 批准单个服务器启动：以当前配置摘要落盘，不读取也不回显任何配置值。 */
  approveMcpServer(params: Params<'resources.approveMcpServer'>): Output<'resources.readMcp'> {
    const context = this.context(params.workspaceId);
    const entry = readMcpApprovalEntries({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
    }).get(params.name);
    if (!entry)
      throw new Error(`MCP_SERVER_NOT_FOUND: '${params.name}' 不在可批准的配置中（检查 mcp.json）`);
    new McpServerApprovalStore({
      homeDir: context.home,
      projectRoot: context.root,
      eventLogger: this.eventLogger,
    }).approve({ name: params.name, ...entry });
    return this.readMcp(params.workspaceId);
  }

  /** 撤销批准；条目已不存在时同时尝试两个作用域，避免改名后残留无法清理。 */
  revokeMcpServer(params: Params<'resources.revokeMcpServer'>): Output<'resources.readMcp'> {
    const context = this.context(params.workspaceId);
    const store = new McpServerApprovalStore({
      homeDir: context.home,
      projectRoot: context.root,
      eventLogger: this.eventLogger,
    });
    const entry = readMcpApprovalEntries({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
    }).get(params.name);
    if (entry) store.revoke(params.name, entry.source);
    else {
      store.revoke(params.name, 'global');
      store.revoke(params.name, 'project');
    }
    return this.readMcp(params.workspaceId);
  }

  /** 扫描外部工具的 MCP 声明；返回脱敏投影，配置正文不进入 renderer。 */
  inspectMcpImport(
    params: Params<'resources.inspectMcpImport'>,
  ): Output<'resources.inspectMcpImport'> {
    const context = this.context(params.workspaceId);
    const scope = params.scope ?? 'global';
    this.assertImportScope(context.trusted, scope);
    const scan = scanImportableMcpServers({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
      scope,
    });
    return {
      sources: scan.sources,
      candidates: scan.candidates.map(projectMcpImportCandidate),
      diagnostics: scan.diagnostics,
    };
  }

  /** 执行导入；冲突默认跳过，`overwrite` 才替换，写入复用宿主配置事务。 */
  importMcp(params: Params<'resources.importMcp'>): Output<'resources.importMcp'> {
    const context = this.context(params.workspaceId);
    this.assertImportScope(context.trusted, params.scope);
    return importMcpServers({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
      scope: params.scope,
      items: params.items,
      overwrite: params.overwrite,
    });
  }

  /** 项目级导入在未信任项目上直接拒绝，不进入确认流程、不读取仓库来源。 */
  private assertImportScope(trusted: boolean, scope: 'global' | 'project'): void {
    if (scope === 'project' && !trusted)
      throw new Error('MCP_PROJECT_UNTRUSTED: 项目未被信任，拒绝写入项目级 MCP 配置');
  }

  /** 技能清单快照（无会话轻投影，与会话装配同源）。 */
  async readSkills(workspaceId: string): Promise<Output<'resources.readSkills'>> {
    const { root, trusted, home } = this.context(workspaceId);
    const loaded = loadSettings({
      homeDir: home,
      cwd: root,
      includeProject: trusted,
    });
    const snapshot = await readSkillsResourceSnapshot({
      settings: loaded.settings,
      homeDir: home,
      cwd: root,
      projectRoot: root,
    });
    return toSkillsOutput(snapshot);
  }

  /** 全局技能开关；写回后回读清单。 */
  async setSkillsEnabled(
    params: Params<'resources.setSkillsEnabled'>,
  ): Promise<Output<'resources.readSkills'>> {
    const { home } = this.context(params.workspaceId);
    mutateGlobalSettings(
      (draft) => {
        draft.skills = { ...(draft.skills ?? {}), enabled: params.enabled };
      },
      { homeDir: home },
    );
    return await this.readSkills(params.workspaceId);
  }

  /** 逐技能禁用/恢复；未知名称允许登记（目录出现同名技能时继续排除）。 */
  async setSkillDisabled(
    params: Params<'resources.setSkillDisabled'>,
  ): Promise<Output<'resources.readSkills'>> {
    const { home } = this.context(params.workspaceId);
    mutateGlobalSettings(
      (draft) => {
        const list = new Set(draft.skills?.disabled ?? []);
        if (params.disabled) list.add(params.name);
        else list.delete(params.name);
        draft.skills = { ...(draft.skills ?? {}), disabled: [...list] };
      },
      { homeDir: home },
    );
    return await this.readSkills(params.workspaceId);
  }

  /**
   * 扫描外部 Harness 的可导入技能（打开导入抽屉或切换目标作用域时调用）。
   *
   * 边界：未信任项目只扫描全局来源；项目来源目录不读取，避免在用户确认信任前触碰仓库内容。
   */
  async inspectSkills(
    params: Params<'resources.inspectSkills'>,
  ): Promise<Output<'resources.inspectSkills'>> {
    const { root, trusted, home } = this.context(params.workspaceId);
    const loaded = loadSettings({ homeDir: home, cwd: root, includeProject: trusted });
    return await scanSkillImport({
      homeDir: home,
      projectRoot: root,
      projectTrusted: trusted,
      settings: loaded.settings,
      scope: params.scope,
    });
  }

  /** 执行导入；正文与原子写全部交给宿主导入服务，服务层不另起写路径。 */
  async importSkills(
    params: Params<'resources.importSkills'>,
  ): Promise<Output<'resources.importSkills'>> {
    const { root, trusted, home } = this.context(params.workspaceId);
    const loaded = loadSettings({ homeDir: home, cwd: root, includeProject: trusted });
    return await runSkillImport({
      homeDir: home,
      projectRoot: root,
      projectTrusted: trusted,
      settings: loaded.settings,
      scope: params.scope,
      items: params.items,
      overwrite: params.overwrite,
    });
  }

  /**
   * 远程 GitHub/HTTPS 技能安装。
   *
   * 边界：来源白名单、连接级 IP 固定、双层有界解压与原子替换全部在宿主导入器内完成；
   * 项目级写入在未信任项目上直接拒绝，页面不进入下载流程。
   */
  async installRemoteSkill(
    params: Params<'resources.installRemoteSkill'>,
  ): Promise<Output<'resources.installRemoteSkill'>> {
    const { root, trusted, home } = this.context(params.workspaceId);
    this.assertImportScope(trusted, params.scope);
    const result = await installRemoteSkill({
      homeDir: home,
      projectRoot: root,
      projectTrusted: trusted,
      scope: params.scope,
      source: params.source,
      ...(params.skill ? { skill: params.skill } : {}),
      overwrite: params.force === true,
      eventLogger: this.eventLogger,
    });
    return {
      status: result.status,
      skillName: result.skillName,
      fileCount: result.fileCount,
      ...(result.message ? { message: result.message } : {}),
    };
  }

  /**
   * 远程安装技能更新：按 `.imported-from.json` 的 v2 溯源重放来源。
   *
   * 手安装、内置或不含溯源的技能不会进入更新集合；单个失败不阻断其余技能，
   * 失败原因只返回技能名与稳定错误消息，不回传下载内容。
   */
  async updateRemoteSkill(
    params: Params<'resources.updateRemoteSkill'>,
  ): Promise<Output<'resources.updateRemoteSkill'>> {
    const { root, trusted, home } = this.context(params.workspaceId);
    this.assertImportScope(trusted, params.scope);
    if (params.all && params.name) throw new Error('--all 不能与单个技能名同时使用');
    if (!params.all && !params.name) throw new Error('必须指定技能名或 all');
    const skillRoot =
      params.scope === 'project'
        ? path.join(root, '.kapibala', 'skills')
        : path.join(home, '.kapibala', 'skills');
    let entries: string[] = [];
    try {
      entries = await fs.readdir(skillRoot);
    } catch {
      entries = [];
    }
    const targets: Array<{ source: string; skillName: string }> = [];
    for (const entry of entries) {
      if (!params.all && entry !== params.name) continue;
      const provenance = await readProvenance(path.join(skillRoot, entry, '.imported-from.json'));
      if (provenance) {
        targets.push({ source: provenance.source.locator, skillName: provenance.skillName });
      }
    }
    if (targets.length === 0) {
      return { updated: 0, unchanged: 0, skipped: 0, failures: [] };
    }
    let updated = 0;
    let unchanged = 0;
    let skipped = 0;
    const failures: string[] = [];
    for (const target of targets) {
      try {
        const result = await installRemoteSkill({
          homeDir: home,
          projectRoot: root,
          projectTrusted: trusted,
          scope: params.scope,
          source: target.source,
          skill: target.skillName,
          overwrite: true,
          eventLogger: this.eventLogger,
        });
        if (result.status === 'installed') updated += 1;
        else if (result.status === 'unchanged') unchanged += 1;
        else skipped += 1;
      } catch (error) {
        failures.push(
          `${target.skillName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { updated, unchanged, skipped, failures };
  }

  /** 卸载远程安装技能；手工技能与内置技能不允许通过该入口删除。 */
  async uninstallRemoteSkill(
    params: Params<'resources.uninstallRemoteSkill'>,
  ): Promise<Output<'resources.uninstallRemoteSkill'>> {
    const { root, trusted, home } = this.context(params.workspaceId);
    this.assertImportScope(trusted, params.scope);
    const result = await uninstallLocalSkill({
      homeDir: home,
      projectRoot: root,
      projectTrusted: trusted,
      scope: params.scope,
      name: params.name,
      eventLogger: this.eventLogger,
    });
    return { removed: result.removed };
  }

  private pluginsService(workspaceId: string): PluginsService {
    const { root, trusted, home } = this.context(workspaceId);
    const logger =
      this.eventLogger ??
      new HostObservabilityHub({ homeDir: home, process: 'agent-host' }).forDomain('host.plugin');
    return new PluginsService({
      homeDir: home,
      projectRoot: root,
      projectTrusted: trusted,
      eventLogger: logger,
    });
  }

  /** 读取 4 层声明式插件包快照（含信任摘要与已剥离可执行字段诊断）。 */
  readPlugins(workspaceId: string): Output<'resources.readPlugins'> {
    return toPluginsOutput(this.pluginsService(workspaceId).getSnapshot());
  }

  /** 切换全局插件包启停状态（写回 ~/.kapibala/settings.json 的 disabledPlugins）。 */
  togglePlugin(params: Params<'resources.togglePlugin'>): Output<'resources.togglePlugin'> {
    return toPluginsOutput(
      this.pluginsService(params.workspaceId).togglePlugin(
        params.pluginId,
        params.scope,
        params.enabled,
      ),
    );
  }

  /** 显式批准项目级声明式插件包 SHA-256 摘要（需项目已被信任且摘要一致）。 */
  approveProjectPlugin(
    params: Params<'resources.approveProjectPlugin'>,
  ): Output<'resources.approveProjectPlugin'> {
    return toPluginsOutput(
      this.pluginsService(params.workspaceId).approveProjectPlugin(
        params.pluginId,
        params.expectedSha256,
      ),
    );
  }

  /** 发现四层自定义代理；返回脱敏摘要，正文只在 inspect 中按需读取。 */
  async readAgents(workspaceId: string): Promise<Output<'resources.readAgents'>> {
    const context = this.context(workspaceId);
    const { settings } = loadSettings({ homeDir: context.home });
    const registry = new AgentRegistry(
      getCliAgentRoots(settings, {
        homeDir: context.home,
        projectRoot: context.root,
      }),
    );
    await registry.refresh();
    return {
      projectTrusted: context.trusted,
      agents: registry
        .list({ includeUnavailable: true })
        .map((agent) => toAgentOutput(agent, context.root)),
      diagnostics: registry.diagnostics.map((diagnostic) => ({
        code: diagnostic.code,
        level: diagnostic.level,
        message: scrubPathText(diagnostic.message, context.root),
      })),
    };
  }

  /** 查看单个代理元数据与正文预览；正文最多 4000 字符。 */
  async inspectAgent(
    params: Params<'resources.inspectAgent'>,
  ): Promise<Output<'resources.inspectAgent'>> {
    const context = this.context(params.workspaceId);
    const { settings } = loadSettings({ homeDir: context.home });
    const registry = new AgentRegistry(
      getCliAgentRoots(settings, {
        homeDir: context.home,
        projectRoot: context.root,
      }),
    );
    await registry.refresh();
    const agent = registry.get(params.name);
    if (!agent) throw new Error('AGENT_NOT_FOUND');
    const loaded = await registry.load(params.name).catch(() => undefined);
    return {
      agent: toAgentOutput(agent, context.root),
      ...(loaded ? { instructionsPreview: loaded.body.slice(0, 4_000) } : {}),
    };
  }

  /** 预览三家外部 Harness 的代理候选；来源身份仅以 sha256 摘要回传。 */
  async scanAgentImports(
    params: Params<'resources.scanAgentImports'>,
  ): Promise<Output<'resources.scanAgentImports'>> {
    const context = this.context(params.workspaceId);
    if (params.scope === 'project' && !context.trusted) throw new Error('PROJECT_NOT_TRUSTED');
    const scan = await scanImportableAgents({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
      scope: params.scope,
    });
    return {
      scope: params.scope,
      candidates: scan.candidates.map((candidate) => ({
        harness: candidate.harness,
        name: candidate.name,
        description: candidate.description,
        mode: candidate.mode,
        origin: candidate.origin,
        files: candidate.files,
        bytes: candidate.bytes,
        strippedFields: [...candidate.strippedFields],
        conflict: candidate.conflict,
        sourceDigest: digestAgentSource(candidate.sourceRef),
        ...(candidate.unpublished ? { unpublished: candidate.unpublished } : {}),
      })),
      diagnostics: scan.diagnostics.map((diagnostic) => ({
        code: diagnostic.code,
        level: diagnostic.level,
        message: scrubPathText(diagnostic.message, context.root),
      })),
      partial: scan.partial,
    };
  }

  /** 执行导入；页面只传来源摘要，服务端重新扫描比对后再写盘。 */
  async importAgents(
    params: Params<'resources.importAgents'>,
  ): Promise<Output<'resources.importAgents'>> {
    const context = this.context(params.workspaceId);
    if (params.scope === 'project' && !context.trusted) throw new Error('PROJECT_NOT_TRUSTED');
    const preview = await scanImportableAgents({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
      scope: params.scope,
    });
    const byDigest = new Map(
      preview.candidates.map((candidate) => [
        `${candidate.harness}:${candidate.name}:${digestAgentSource(candidate.sourceRef)}`,
        candidate.sourceRef,
      ]),
    );
    const result = await runAgentImport({
      homeDir: context.home,
      projectRoot: context.root,
      projectTrusted: context.trusted,
      scope: params.scope,
      items: params.items.map((item) => ({
        harness: item.harness,
        name: item.name,
        expectedSourceRef:
          byDigest.get(`${item.harness}:${item.name}:${item.sourceDigest}`) ?? '<missing>',
      })),
      overwrite: params.overwrite === true,
    });
    return {
      scope: result.scope,
      items: result.items.map((item) => ({
        harness: item.harness,
        name: item.name,
        status: item.status,
        ...(item.message ? { message: item.message } : {}),
        ...(item.strippedFields ? { strippedFields: [...item.strippedFields] } : {}),
      })),
      imported: result.imported,
      unchanged: result.unchanged,
      skippedConflict: result.skippedConflict,
      skippedLimit: result.skippedLimit,
      failed: result.failed,
    };
  }

  /**
   * 项目记忆存储；`homeDirectory` 与 `workspaceRoot` 都来自登记簿，
   * 页面不传裸路径，避免以伪造根把读写引到其它项目桶。
   */
  private memoryStore(workspaceId: string): ProjectMemoryStore {
    const { root } = this.workspaces.get(workspaceId, true);
    return new ProjectMemoryStore({
      homeDirectory: this.workspaces.home,
      workspaceRoot: root,
      eventLogger: this.eventLogger,
    });
  }

  /**
   * 读取 `MEMORY.md`；`files` 只含相对文件名与水位，绝对路径不出宿主进程。
   * 正文已按 200 行 / 25 KB 双上限截断，页面仍展示磁盘真实 `bytes` / `lines` 供用户判断是否拆分。
   */
  async memoryState(params: Params<'memory.state'>): Promise<Output<'memory.state'>> {
    const state = await this.memoryStore(params.workspaceId).readIndex();
    return {
      path: state.path,
      content: state.content,
      bytes: state.bytes,
      lines: state.lines,
      truncated: state.truncated,
      exists: state.exists,
      maxLines: state.maxLines,
      maxBytes: state.maxBytes,
      files: state.files.map((file) => ({ ...file })),
    };
  }

  /**
   * 仅在受信工作区修改记忆；先持久化审计意图，失败时保持文件原状。
   * 写入成功后以同一操作 ID 记录结果；结果审计失败时退回运行日志，避免把已生效的修改报成失败。
   */
  async memoryWrite(params: Params<'memory.write'>): Promise<Output<'memory.write'>> {
    const store = this.memoryStore(params.workspaceId);
    const target = params.path ?? store.indexPath;
    const deleted = params.delete === true;
    const content = params.content;
    if (!deleted && typeof content !== 'string') throw new Error('MEMORY_CONTENT_REQUIRED');
    const auditContext = {
      domain: 'host.memory' as const,
      sessionId: params.sessionId ?? 'desktop-memory',
      operationId: randomUUID(),
    };
    const pathDigest = digestLogPath(target);
    await this.eventLogger?.recordAudit({
      ...auditContext,
      level: 'info',
      event: 'memory.write_requested',
      fields: { pathDigest, status: deleted ? 'delete' : params.createOnly ? 'create' : 'write' },
    });
    let bytes: number;
    let lines: number;
    if (deleted) {
      if (!(await store.remove(target))) throw new Error('MEMORY_NOT_FOUND');
      bytes = 0;
      lines = 0;
    } else {
      ({ bytes, lines } = await store.write(target, content ?? '', {
        createOnly: params.createOnly,
      }));
    }
    const fields = {
      pathDigest,
      memoryBytes: bytes,
      memoryLines: lines,
      status: deleted ? 'deleted' : params.createOnly ? 'created' : 'written',
    };
    try {
      await this.eventLogger?.recordAudit({
        ...auditContext,
        event: 'memory.written',
        level: 'info',
        fields,
      });
    } catch {
      try {
        await this.eventLogger?.record({
          ...auditContext,
          event: 'memory.write_audit_unavailable',
          level: 'warn',
          fields,
        });
      } catch {
        // 审计意图已经持久化，后续日志故障不能撤销磁盘上的成功结果。
      }
    }
    return { path: target, bytes, lines, deleted };
  }

  /** 读取单个主题笔记正文；不存在的笔记返回空快照，由页面提示重新创建。 */
  async memoryRead(params: Params<'memory.read'>): Promise<Output<'memory.read'>> {
    const read = await this.memoryStore(params.workspaceId).read(params.path);
    return {
      path: params.path,
      content: read?.content ?? '',
      bytes: read?.bytes ?? 0,
      lines: read?.lines ?? 0,
      truncated: read?.truncated ?? false,
    };
  }

  /**
   * 全局洞察服务；会话根固定为用户主目录下的统一桶，
   * 单价同时来自内置目录与用户配置，未配置单价的用量只计 token 不伪造费用。
   */
  private insightsService(workspaceId: string): InsightsService {
    const { home } = this.context(workspaceId);
    const { settings } = loadSettings({ homeDir: home });
    const pricing = new Map(
      [...BUILTIN_PROFILES, ...settings.profiles]
        .filter((profile) => profile.pricing)
        .map((profile) => [profile.id, profile.pricing!]),
    );
    return new InsightsService({
      homeDirectory: home,
      sessionsDirectory: path.join(home, '.kapibala', 'sessions'),
      resolvePricing: (modelId) => pricing.get(modelId),
      eventLogger: new HostObservabilityHub({ homeDir: home, process: 'agent-host' }).forDomain(
        'host.insights',
      ),
    });
  }

  /** 7/30 天洞察快照；`days` 已在契约层限定 1..90，这里只做窗口透传。 */
  insightsSnapshot(params: Params<'insights.snapshot'>): Output<'insights.snapshot'> {
    return this.insightsService(params.workspaceId).snapshot(params.days ?? 7);
  }

  /** 删除派生索引并完整重建近 90 天统计。 */
  rebuildInsights(params: Params<'insights.rebuild'>): Output<'insights.rebuild'> {
    return this.insightsService(params.workspaceId).rebuild();
  }
}

/** 来源绝对路径只用于进程内匹配，出站统一转 sha256。 */
function digestAgentSource(sourceRef: string): string {
  return createHash('sha256').update(sourceRef).digest('hex');
}

function scrubPathText(text: string, projectRoot: string): string {
  return text
    .split(projectRoot)
    .join('<project>')
    .replace(/(?:[A-Za-z]:)?[\\/][^\s:'"]+/g, '<path>');
}

function toAgentOutput(
  agent: AgentMetadata,
  projectRoot: string,
): Output<'resources.readAgents'>['agents'][number] {
  return {
    name: agent.name,
    description: agent.description,
    mode: agent.mode,
    role: agent.role,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.tools ? { tools: [...agent.tools] } : {}),
    ...(agent.disallowedTools ? { disallowedTools: [...agent.disallowedTools] } : {}),
    ...(agent.skills ? { skills: [...agent.skills] } : {}),
    scope: agent.scope,
    origin: agent.provenance?.origin ?? 'kapibala',
    available: agent.available,
    ...(agent.unavailableReason
      ? { unavailableReason: scrubPathText(agent.unavailableReason, projectRoot) }
      : {}),
    diagnostics: agent.available
      ? []
      : [
          {
            code: 'AGENT_UNAVAILABLE',
            level: 'warn' as const,
            message: scrubPathText(agent.unavailableReason ?? '代理当前不可用', projectRoot),
          },
        ],
  };
}

function toPluginsOutput(
  snap: ReturnType<PluginsService['getSnapshot']>,
): Output<'resources.readPlugins'> {
  return {
    projectTrusted: snap.projectTrusted,
    summaries: snap.summaries.map((s) => ({
      ...s,
      strippedExecutableFields: [...s.strippedExecutableFields],
      diagnostics: s.diagnostics.map((d) => ({ ...d })),
    })),
    diagnostics: snap.diagnostics.map((d) => ({ ...d })),
  };
}

/** 候选投影：丢弃完整配置与摘要，只保留页面可安全展示的发现事实。 */
function projectMcpImportCandidate(candidate: McpImportCandidate) {
  return {
    harness: candidate.harness,
    name: candidate.name,
    sourceRef: candidate.sourceRef,
    origin: candidate.origin,
    transport: candidate.transport,
    target: candidate.target,
    hasSecretSurface: candidate.hasSecretSurface,
    strippedFields: candidate.strippedFields,
    ...(candidate.nameProblem ? { nameProblem: candidate.nameProblem } : {}),
    conflict: candidate.conflict,
    ...(candidate.previouslyImported ? { previouslyImported: candidate.previouslyImported } : {}),
  };
}

function toSkillsOutput(
  snapshot: Awaited<ReturnType<typeof readSkillsResourceSnapshot>>,
): Output<'resources.readSkills'> {
  return {
    enabled: snapshot.enabled,
    skills: snapshot.skills,
    diagnostics: snapshot.diagnostics,
  };
}
