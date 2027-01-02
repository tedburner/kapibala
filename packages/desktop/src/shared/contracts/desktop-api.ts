import type { PickedPreviewElement } from '../preview-picker.js';
import type { V0118DesktopApiExtension } from './browser-steer.js';
import type { V0115DesktopApiExtension } from './channels-privacy.js';
import type { V019DesktopApiExtension } from './cron-sandbox.js';
import type { V0116DesktopApiExtension } from './cross-project-collab.js';
import type { Notification } from './notifications.js';
import type { Params } from './params.js';
import type { Output, RunReceipt, Workspace } from './results.js';
import type { V0114DesktopApiExtension } from './workbench-review.js';

/** 页面注入的 API 由每个命名方法组成；底层请求、通道和端口不暴露。 */
export type DesktopAPI = V019DesktopApiExtension &
  V0114DesktopApiExtension &
  V0115DesktopApiExtension &
  V0116DesktopApiExtension &
  V0118DesktopApiExtension & {
    projectTools?(params: Params<'project.tools'>): Promise<Output<'project.tools'>>;
    bots?(params: Params<'bots.workbench'>): Promise<Output<'bots.workbench'>>;
    teams?(params: Params<'teams.workbench'>): Promise<Output<'teams.workbench'>>;
    /** 首帧仅返回 Main 验证来源后的主题枚举，不访问文件或提供同步业务调用。 */
    initialTheme(): 'light' | 'dark';
    ready(): Promise<void>;
    app: {
      getInfo(): Promise<Output<'app.getInfo'>>;
      /** 用户显式触发的一次性检查；离线或响应异常返回 `unknown`，不影响启动。 */
      checkUpdate(): Promise<Output<'app.checkUpdate'>>;
      /** 下载最近一次检查到的安装包（无参数，URL 只保存在主进程），校验通过后才打开。 */
      downloadUpdate(): Promise<Output<'app.downloadUpdate'>>;
      /** 取消在途下载；没有下载时是空操作。 */
      cancelUpdateDownload(): Promise<void>;
      requestQuit(): Promise<void>;
      reconnect(): Promise<void>;
      reload(): Promise<void>;
      openExternal(url: string): Promise<void>;
      openInEditor(params: Params<'app.openInEditor'>): Promise<Output<'app.openInEditor'>>;
      revealInFolder(params: Params<'app.revealInFolder'>): Promise<void>;
      saveExportFile(params: Params<'app.saveExportFile'>): Promise<Output<'app.saveExportFile'>>;
    };
    preview: {
      /** 登记一份预览文档并取回独立来源的地址；超过预览上限或来源不合法时拒绝。 */
      url(html: string): Promise<string>;
      /**
       * 按路径读取本地图片并返回 data URL；相对路径以传入的 root 解析。
       * 只接受图片扩展名白名单与大小上限内的文件，其余一律拒绝。
       */
      file(params: { path: string; root?: string }): Promise<string>;
      /** 在当前主窗口已校验的沙箱或本机回环预览子帧内一次性拾取 DOM 元素快照；取消返回 `null`。 */
      pickElement?(targetUrl: string): Promise<PickedPreviewElement | null>;
    };
    preferences: {
      read(): Promise<Output<'preferences.read'>>;
      update(patch: 'light' | 'dark' | 'system' | Params<'preferences.update'>): Promise<void>;
    };
    workspace: {
      openDefault(): Promise<Workspace>;
      pick(): Promise<Workspace | null>;
      addProject(params: Params<'workspace.addProject'>): Promise<Workspace>;
      openRecent(recentId: string): Promise<Workspace>;
      confirmTrust(params: Params<'workspace.confirmTrust'>): Promise<Workspace>;
      listFiles(
        workspaceIdOrParams: string | Params<'workspace.listFiles'>,
      ): Promise<Output<'workspace.listFiles'>>;
      readFile(params: Params<'workspace.readFile'>): Promise<Output<'workspace.readFile'>>;
    };
    settings: {
      read(workspaceId?: string): Promise<Output<'settings.read'>>;
      /** 直接写入本地配置并回读结果；不经过预览令牌。 */
      saveProfile(params: Params<'settings.saveProfile'>): Promise<Output<'settings.saveProfile'>>;
      /** 批量原子保存多模型并同步停用取消勾选的同端点已有模型。 */
      saveProfiles(
        params: Params<'settings.saveProfiles'>,
      ): Promise<Output<'settings.saveProfiles'>>;
      /** 只读探测：按 Base URL 拉取模型目录，供自定义端点直接选模型。 */
      listModels(params: Params<'settings.listModels'>): Promise<Output<'settings.listModels'>>;
      setDefault(profileId: string): Promise<void>;
      /** 写入新建会话的默认审批档位；只接受常规档位，完全访问不进全局默认。 */
      setPermissionMode(mode: 'Approval' | 'Plan' | 'Auto'): Promise<void>;
      /** 启用/停用模型；停用后从选择入口消失，配置与密钥保留。 */
      setEnabled(params: Params<'settings.setEnabled'>): Promise<void>;
      /** 删除模型：内置模型等价于停用，自定义模型移除条目。 */
      deleteProfile(profileId: string): Promise<void>;
      /** 探测连接；失败也以 ok=false 正常返回，不当作 RPC 错误。 */
      testProfile(profileId: string): Promise<Output<'settings.testProfile'>>;
      setRouting(params: Params<'settings.setRouting'>): Promise<void>;
    };
    resources: {
      readMcp(workspaceId: string): Promise<Output<'resources.readMcp'>>;
      saveMcpServer(
        params: Params<'resources.saveMcpServer'>,
      ): Promise<Output<'resources.saveMcpServer'>>;
      deleteMcpServer(
        params: Params<'resources.deleteMcpServer'>,
      ): Promise<Output<'resources.deleteMcpServer'>>;
      toggleMcpServer(
        params: Params<'resources.toggleMcpServer'>,
      ): Promise<Output<'resources.toggleMcpServer'>>;
      /** 批准单个服务器启动；绑定当前配置摘要，配置改动后需重新批准。 */
      approveMcpServer(
        params: Params<'resources.approveMcpServer'>,
      ): Promise<Output<'resources.approveMcpServer'>>;
      /** 撤销批准；下一次启动会重新请求确认。 */
      revokeMcpServer(
        params: Params<'resources.revokeMcpServer'>,
      ): Promise<Output<'resources.revokeMcpServer'>>;
      /** 扫描外部工具的 MCP 声明；只返回脱敏投影，不返回配置正文。 */
      inspectMcpImport(
        params: Params<'resources.inspectMcpImport'>,
      ): Promise<Output<'resources.inspectMcpImport'>>;
      /** 执行 MCP 导入；冲突默认跳过，`overwrite` 才替换。 */
      importMcp(params: Params<'resources.importMcp'>): Promise<Output<'resources.importMcp'>>;
      readSkills(workspaceId: string): Promise<Output<'resources.readSkills'>>;
      setSkillsEnabled(
        params: Params<'resources.setSkillsEnabled'>,
      ): Promise<Output<'resources.setSkillsEnabled'>>;
      setSkillDisabled(
        params: Params<'resources.setSkillDisabled'>,
      ): Promise<Output<'resources.setSkillDisabled'>>;
      /** 扫描外部 Harness 的可导入技能；打开导入抽屉或切换目标作用域时调用。 */
      inspectSkills(
        workspaceId: string,
        scope?: 'global' | 'project',
      ): Promise<Output<'resources.inspectSkills'>>;
      /** 执行导入；项目作用域在未信任项目上由 host 直接拒绝。 */
      importSkills(
        params: Params<'resources.importSkills'>,
      ): Promise<Output<'resources.importSkills'>>;
      /** 远程安装技能；来源仅限 github: 与 codeload.github.com HTTPS tar.gz。 */
      installRemoteSkill(
        params: Params<'resources.installRemoteSkill'>,
      ): Promise<Output<'resources.installRemoteSkill'>>;
      /** 按 v2 溯源更新远程技能；只影响带 `.imported-from.json` 的目录。 */
      updateRemoteSkill(
        params: Params<'resources.updateRemoteSkill'>,
      ): Promise<Output<'resources.updateRemoteSkill'>>;
      /** 卸载远程安装技能；手工与内置技能拒绝通过该入口删除。 */
      uninstallRemoteSkill(
        params: Params<'resources.uninstallRemoteSkill'>,
      ): Promise<Output<'resources.uninstallRemoteSkill'>>;
      /** 读取 4 层声明式插件包快照（含信任摘要与已剥离可执行字段诊断）。 */
      readPlugins(workspaceId: string): Promise<Output<'resources.readPlugins'>>;
      /** 切换插件包全局启停开关（持久化于 ~/.kapibala/settings.json）。 */
      togglePlugin(
        params: Params<'resources.togglePlugin'>,
      ): Promise<Output<'resources.togglePlugin'>>;
      /** 显式批准项目级声明式插件包当前内容 SHA-256 摘要。 */
      approveProjectPlugin(
        params: Params<'resources.approveProjectPlugin'>,
      ): Promise<Output<'resources.approveProjectPlugin'>>;
      /** 读取四层声明式自定义代理目录与诊断（不返回正文与绝对路径）。 */
      readAgents(workspaceId: string): Promise<Output<'resources.readAgents'>>;
      /** 查看单个代理元数据与受控正文预览。 */
      inspectAgent(
        params: Params<'resources.inspectAgent'>,
      ): Promise<Output<'resources.inspectAgent'>>;
      /** 预览跨生态代理导入候选；来源以摘要标识。 */
      scanAgentImports(
        params: Params<'resources.scanAgentImports'>,
      ): Promise<Output<'resources.scanAgentImports'>>;
      /** 执行跨生态代理导入到自有 `.kapibala/agents`。 */
      importAgents(
        params: Params<'resources.importAgents'>,
      ): Promise<Output<'resources.importAgents'>>;
    };
    memory: {
      /** 读取项目 `MEMORY.md` 水位与主题笔记清单；宿主按 workspaceId 解析项目身份。 */
      state(workspaceId: string, sessionId?: string): Promise<Output<'memory.state'>>;
      /** 写入或删除单个记忆文件；正文上限 128 KiB，删除必须显式标记。 */
      write(params: Params<'memory.write'>): Promise<Output<'memory.write'>>;
      /** 读取单个主题笔记正文，供编辑前回填；路径越界由宿主拒绝。 */
      read(params: Params<'memory.read'>): Promise<Output<'memory.read'>>;
    };
    insights: {
      /** 读取 7/30 天洞察快照；`days` 缺省 7，非法值由宿主契约拒绝。 */
      snapshot(
        workspaceId: string,
        days?: number,
        sessionId?: string,
      ): Promise<Output<'insights.snapshot'>>;
      /** 删除派生索引并完整重建近 90 天统计。 */
      rebuild(workspaceId: string, sessionId?: string): Promise<Output<'insights.rebuild'>>;
    };
    session: {
      runtimeSubscribe(subscriptionId: string): Promise<Output<'session.runtimeSubscribe'>>;
      runtimeUnsubscribe(subscriptionId: string): Promise<void>;
      inspect(params: Params<'session.inspect'>): Promise<Output<'session.inspect'>>;
      list(workspaceId: string, page?: number, query?: string): Promise<Output<'session.list'>>;
      /** 已归档会话单独分页读取；不混进活跃列表，避免归档项挤占侧栏页码。 */
      archived(workspaceId: string, page?: number): Promise<Output<'session.archived'>>;
      /** 只读预览已归档会话正文与工具调用摘要，不改变归档状态。 */
      readArchived(params: Params<'session.readArchived'>): Promise<Output<'session.readArchived'>>;
      create(
        workspaceIdOrParams: string | Params<'session.create'>,
        profileId?: string,
      ): Promise<Output<'session.create'>>;
      open(params: Params<'session.open'>): Promise<Output<'session.open'>>;
      close(params: Params<'session.close'>): Promise<void>;
      archive(params: Params<'session.archive'>): Promise<void>;
      restore(params: Params<'session.restore'>): Promise<void>;
      /** 永久删除会话历史；运行中的会话由 Host 拒绝，页面必须先停止任务。 */
      delete(params: Params<'session.delete'>): Promise<void>;
      configure(params: Params<'session.configure'>): Promise<Output<'session.configure'>>;
      /** 重命名只写标题记录；已打开与未打开的会话都可用，不要求先停止任务。 */
      rename(params: Params<'session.rename'>): Promise<void>;
      /** 置顶只改列表次序，可随时切换。 */
      pin(params: Params<'session.pin'>): Promise<void>;
      /** 会话看板只读聚合；面板与摘要 chip 消费同一份结果。 */
      evidence(params: Params<'session.evidence'>): Promise<Output<'session.evidence'>>;
      /** 按需采样当前本地或外部会话的 8 维上下文构成、工具定义体积与编队账本。 */
      contextInspect(
        params: Params<'session.contextInspect'>,
      ): Promise<Output<'session.contextInspect'>>;
      /** 在当前分支或指定记录处分叉并自动生成前序背景摘要。 */
      branchWithSummary(
        params: Params<'session.branchWithSummary'>,
      ): Promise<Output<'session.branchWithSummary'>>;
      /** 提交或跳过 `ask_question` 结构化交互澄清卡答案。 */
      answerQuestion(
        params: Params<'session.answerQuestion'>,
      ): Promise<Output<'session.answerQuestion'>>;
    };
    run: {
      start(params: Params<'run.start'>): Promise<RunReceipt>;
      regenerate(params: Params<'run.regenerate'>): Promise<RunReceipt>;
      cancel(params: Params<'run.cancel'>): Promise<RunReceipt>;
      status(params: Params<'run.status'>): Promise<RunReceipt | null>;
      swarm(params: Params<'run.swarm'>): Promise<Output<'run.swarm'>>;
      command(params: Params<'run.command'>): Promise<Output<'run.command'>>;
      commandList(): Promise<Output<'run.commandList'>>;
      /** 会话技能目录（`/` 补全技能组）；未打开会话时由页面不发请求。 */
      skillCatalog(params: Params<'run.skillCatalog'>): Promise<Output<'run.skillCatalog'>>;
    };
    approval: { reply(params: Params<'approval.reply'>): Promise<void> };
    reference: {
      candidates(params: Params<'reference.candidates'>): Promise<Output<'reference.candidates'>>;
      search(params: Params<'reference.search'>): Promise<Output<'reference.search'>>;
      read(params: Params<'reference.read'>): Promise<Output<'reference.read'>>;
      readFile(params: Params<'reference.readFile'>): Promise<Output<'reference.readFile'>>;
      resolveFiles(
        params: Params<'reference.resolveFiles'>,
      ): Promise<Output<'reference.resolveFiles'>>;
      resolveDroppedFiles(
        workspaceId: string,
        files: readonly File[],
      ): Promise<Output<'reference.resolveFiles'>>;
    };
    checkpoint: {
      list(params: Params<'checkpoint.list'>): Promise<Output<'checkpoint.list'>>;
      diff(params: Params<'checkpoint.diff'>): Promise<Output<'checkpoint.diff'>>;
      restore(params: Params<'checkpoint.restore'>): Promise<Output<'checkpoint.restore'>>;
    };
    worktree: {
      list(workspaceIdOrParams: string | Params<'worktree.list'>): Promise<Output<'worktree.list'>>;
      checkout(params: Params<'worktree.checkout'>): Promise<Output<'worktree.checkout'>>;
      create(params: Params<'worktree.create'>): Promise<Output<'worktree.create'>>;
      status(params: Params<'worktree.status'>): Promise<Output<'worktree.status'>>;
      diff(params: Params<'worktree.diff'>): Promise<Output<'worktree.diff'>>;
      previewMerge(
        params: Params<'worktree.previewMerge'>,
      ): Promise<Output<'worktree.previewMerge'>>;
      applyMerge(params: Params<'worktree.applyMerge'>): Promise<Output<'worktree.applyMerge'>>;
      remove(params: Params<'worktree.remove'>): Promise<Output<'worktree.remove'>>;
    };
    terminal: {
      listShells(workspaceId: string): Promise<Output<'terminal.listShells'>>;
      ensure(params: Params<'terminal.ensure'>): Promise<Output<'terminal.ensure'>>;
      create(params: Params<'terminal.create'>): Promise<Output<'terminal.create'>>;
      write(params: Params<'terminal.write'>): Promise<void>;
      resize(params: Params<'terminal.resize'>): Promise<void>;
      clear(params: Params<'terminal.clear'>): Promise<void>;
      close(params: Params<'terminal.close'>): Promise<Output<'terminal.close'>>;
    };
    interaction: { reply(params: Params<'interaction.reply'>): Promise<void> };
    presentation: {
      subscribe(params: Params<'presentation.subscribe'>): Promise<void>;
      unsubscribe(params: Params<'presentation.unsubscribe'>): Promise<void>;
      resync(params: Params<'presentation.resync'>): Promise<void>;
      installed(params: Params<'presentation.installed'>): Promise<void>;
    };
    external: {
      harnesses(workspaceId?: string): Promise<Output<'external.harnesses'>>;
      saveHarness(params: Params<'external.saveHarness'>): Promise<Output<'external.saveHarness'>>;
      resetHarness(id: string): Promise<Output<'external.resetHarness'>>;
      toggleHarness(
        params: Params<'external.toggleHarness'>,
      ): Promise<Output<'external.toggleHarness'>>;
      deleteHarness(id: string): Promise<Output<'external.deleteHarness'>>;
      testHarness(params: Params<'external.testHarness'>): Promise<Output<'external.testHarness'>>;
      /** 查询当前配置的账户，仅返回有界额度字段和安全状态。 */
      quota(params: Params<'external.quota'>): Promise<Output<'external.quota'>>;
      list(workspaceId: string): Promise<Output<'external.list'>>;
      open(params: Params<'external.open'>): Promise<Output<'external.open'>>;
      snapshot(params: Params<'external.snapshot'>): Promise<Output<'external.snapshot'>>;
      subscribe(params: Params<'external.subscribe'>): Promise<Output<'external.subscribe'>>;
      unsubscribe(subscriptionId: string): Promise<void>;
      prompt(params: Params<'external.prompt'>): Promise<Output<'external.prompt'>>;
      setConfig(params: Params<'external.setConfig'>): Promise<Output<'external.setConfig'>>;
      approve(params: Params<'external.approve'>): Promise<void>;
      cancel(params: Params<'external.cancel'>): Promise<void>;
      close(params: Params<'external.close'>): Promise<void>;
      archive(params: Params<'external.archive'>): Promise<Output<'external.archive'>>;
      unarchive(params: Params<'external.unarchive'>): Promise<Output<'external.unarchive'>>;
      archived(workspaceId: string): Promise<Output<'external.archived'>>;
      delete(params: Params<'external.delete'>): Promise<Output<'external.delete'>>;
      rename(params: Params<'external.rename'>): Promise<Output<'external.rename'>>;
    };
    diagnostics: {
      queryLogs(filter?: Params<'diagnostics.queryLogs'>): Promise<Output<'diagnostics.queryLogs'>>;
      getLogStats(): Promise<Output<'diagnostics.getLogStats'>>;
      openLogsDir(): Promise<Output<'diagnostics.openLogsDir'>>;
      exportBundle(): Promise<Output<'diagnostics.exportBundle'>>;
      reportClientError(params: Params<'diagnostics.reportClientError'>): Promise<void>;
    };
    permissions?: {
      list(params?: Params<'permissions.list'>): Promise<Output<'permissions.list'>>;
      upsert(params: Params<'permissions.upsert'>): Promise<Output<'permissions.upsert'>>;
      remove(params: Params<'permissions.remove'>): Promise<Output<'permissions.remove'>>;
      approveProject(
        params: Params<'permissions.approveProject'>,
      ): Promise<Output<'permissions.approveProject'>>;
    };
    hooks?: {
      list(params?: Params<'hooks.list'>): Promise<Output<'hooks.list'>>;
      toggle(params: Params<'hooks.toggle'>): Promise<Output<'hooks.toggle'>>;
      approveProject(
        params: Params<'hooks.approveProject'>,
      ): Promise<Output<'hooks.approveProject'>>;
    };
    media?: {
      stageBlob(params: Params<'media.stageBlob'>): Promise<Output<'media.stageBlob'>>;
      stageWorkspaceFile(
        params: Params<'media.stageWorkspaceFile'>,
      ): Promise<Output<'media.stageWorkspaceFile'>>;
      readBlobDataUrl(params: Params<'media.readBlobDataUrl'>): Promise<string | null>;
    };
    onEvent(listener: (event: Notification) => void | Promise<void>): () => void;
  };
