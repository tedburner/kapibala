import type { Output, ProfileDraft } from '../../../shared/contracts.js';
import { type ResolvedDesktopLocale, translateDesktop } from '../../../shared/i18n/index.js';
import type { SettingsTabId } from '../../stores/index.js';
import type { IconName } from '../../ui/index.js';

/** 宿主 `settings.read` 完整目录快照类型。 */
export type SettingsCatalog = Output<'settings.read'>;

/** 公开模型配置条目类型（仅含凭证状态布尔位与分组键，绝不含密钥明文）。 */
export type SettingsModelProfile = SettingsCatalog['profiles'][number];

/** MCP 服务器与诊断目录快照类型。 */
export type McpCatalog = Output<'resources.readMcp'>;

/** 单条 MCP 服务器视图投影类型。 */
export type McpServerView = McpCatalog['servers'][number];

/** 技能目录与诊断快照类型。 */
export type SkillsCatalog = Output<'resources.readSkills'>;

/** 声明式插件包目录与诊断快照类型。 */
export type PluginsCatalog = Output<'resources.readPlugins'>;

/** 单条声明式插件包视图投影类型。 */
export type PluginSummaryView = PluginsCatalog['summaries'][number];

/** 声明式自定义代理目录快照。 */
export type AgentsCatalog = Output<'resources.readAgents'>;
/** 单个自定义代理摘要。 */
export type AgentView = AgentsCatalog['agents'][number];
/** 单个代理详情与正文预览。 */
export type AgentInspectView = Output<'resources.inspectAgent'>;
/** 跨生态代理导入预览。 */
export type AgentImportScanView = Output<'resources.scanAgentImports'>;
/** 跨生态代理导入结果。 */
export type AgentImportResultView = Output<'resources.importAgents'>;

/** 设置中心左侧栏一级分组标识（020 §3.1.3）。 */
export type SettingsNavGroupId = 'general' | 'agents' | 'workflow' | 'operations';

/** 壳内设置中心左轨单个分组元数据定义。 */
export interface SettingsNavItem {
  readonly id: SettingsTabId;
  readonly group: SettingsNavGroupId;
  readonly label: string;
  readonly icon: IconName;
  readonly description: string;
  readonly wide?: boolean;
  readonly keywords?: string;
}

/** 分组后的设置中心左轨导航段。 */
export interface SettingsNavGroup {
  readonly id: SettingsNavGroupId;
  readonly label: string;
  readonly items: readonly SettingsNavItem[];
}

const SETTINGS_NAV_GROUP_ORDER: readonly SettingsNavGroupId[] = [
  'general',
  'agents',
  'workflow',
  'operations',
];

/** 按当前解析语言动态构造十五项设置分类导航项，隶属四大一级分组（首项固定为「常规 / General」）。 */
export function buildSettingsNavItems(
  locale: ResolvedDesktopLocale = 'zh-CN',
): readonly SettingsNavItem[] {
  const tr = (key: Parameters<typeof translateDesktop>[1]) => translateDesktop(locale, key);
  return [
    {
      id: 'general',
      group: 'general',
      label: tr('settings.nav.general'),
      icon: 'sliders',
      description: tr('settings.nav.generalDesc'),
      keywords: 'theme dark light font size appearance 主题 浅色 深色 字体 字号',
    },
    {
      id: 'providers',
      group: 'general',
      label: tr('settings.nav.providers'),
      icon: 'plugs-connected',
      description: tr('settings.nav.providersDesc'),
      wide: true,
      keywords: 'model provider api key vendor 模型 密钥 服务商',
    },
    {
      id: 'routing',
      group: 'general',
      label: tr('settings.nav.routing'),
      icon: 'shuffle',
      description: tr('settings.nav.routingDesc'),
      keywords: 'routing default planning execution fast summary 路由 默认',
    },
    {
      id: 'pool',
      group: 'general',
      label: locale === 'en' ? 'Pool & Vision' : '额度池与视觉桥',
      icon: 'sliders',
      description:
        locale === 'en'
          ? 'Multi-account failover pools, balances, models.dev catalog, and Vision Bridge'
          : '同厂商多账号额度池、余额查询、models.dev 目录刷新与纯文本视觉桥',
      keywords: 'pool failover balance models.dev vision bridge 额度池 余额 视觉桥',
    },
    {
      id: 'channels',
      group: 'workflow',
      label: locale === 'en' ? 'IM Channels' : '外部通道',
      icon: 'plugs-connected',
      description:
        locale === 'en'
          ? 'Feishu long-connection and Slack Socket Mode bridges'
          : '飞书官方长连接与 Slack Socket Mode 出站机器人桥接',
      keywords: 'feishu lark slack bot channel bridge 飞书 机器人 通道',
    },
    {
      id: 'privacy',
      group: 'operations',
      label: locale === 'en' ? 'Privacy Redaction' : '隐私脱敏',
      icon: 'shield-check',
      description:
        locale === 'en'
          ? 'Transparent pre-model secret/PII redaction, lossless putback & offline sandbox'
          : '发模型前本地透明隐私脱敏、流式无损回填、Fail-Closed 与离线试测',
      keywords: 'privacy redact mask pii secret fail-closed 隐私 脱敏 占位符',
    },
    {
      id: 'agents',
      group: 'agents',
      label: tr('settings.nav.agents'),
      icon: 'cpu',
      description: tr('settings.nav.agentsDesc'),
      keywords: 'agent custom subagent fork .agents 代理 子代理 派生',
    },
    {
      id: 'skills',
      group: 'agents',
      label: tr('settings.nav.skills'),
      icon: 'sparkle',
      description: tr('settings.nav.skillsDesc'),
      keywords: 'skill skills .agents import github 技能 导入',
    },
    {
      id: 'mcp',
      group: 'agents',
      label: tr('settings.nav.mcp'),
      icon: 'plugs-connected',
      description: tr('settings.nav.mcpDesc'),
      keywords: 'mcp server stdio http .agents 工具服务 批准',
    },
    {
      id: 'plugins',
      group: 'agents',
      label: tr('settings.nav.plugins'),
      icon: 'package',
      description: tr('settings.nav.pluginsDesc'),
      keywords: 'plugin plugins bundle .agents .kapibala 插件 插件包',
    },
    {
      id: 'external',
      group: 'agents',
      label: tr('settings.nav.external'),
      icon: 'terminal',
      description: tr('settings.nav.externalDesc'),
      wide: true,
      keywords: 'external acp claude codex pi antigravity opencode 外部代理',
    },
    {
      id: 'memory',
      group: 'workflow',
      label: tr('settings.nav.memory'),
      icon: 'brain',
      description: tr('settings.nav.memoryDesc'),
      keywords: 'memory MEMORY.md persistent 记忆',
    },
    {
      id: 'hooks',
      group: 'workflow',
      label: tr('settings.nav.hooks'),
      icon: 'code',
      description: tr('settings.nav.hooksDesc'),
      keywords: 'hooks PreToolUse PostToolUse Stop 钩子',
    },
    {
      id: 'lsp',
      group: 'workflow',
      label: tr('settings.nav.lsp'),
      icon: 'file-code',
      description: tr('settings.nav.lspDesc'),
      keywords: 'lsp typescript pyright rust go diagnostics 代码诊断 类型',
    },
    {
      id: 'permissions',
      group: 'operations',
      label: tr('settings.nav.permissions'),
      icon: 'shield-check',
      description: tr('settings.nav.permissionsDesc'),
      keywords: 'permission approval trust protected 权限 审批 信任',
    },
    {
      id: 'archives',
      group: 'operations',
      label: tr('settings.nav.archives'),
      icon: 'archive',
      description: tr('settings.nav.archivesDesc'),
      keywords: 'archive worktree restore delete 归档 工作树 恢复',
    },
    {
      id: 'diagnostics',
      group: 'operations',
      label: tr('settings.nav.diagnostics'),
      icon: 'pulse',
      description: tr('settings.nav.diagnosticsDesc'),
      wide: true,
      keywords: 'diagnostics logs runtime reconnect 诊断 日志 运行状态',
    },
    {
      id: 'remote',
      group: 'operations',
      label: tr('settings.nav.remote'),
      icon: 'globe',
      description: tr('settings.nav.remoteDesc'),
      wide: true,
      keywords: 'remote lan pairing invite device fingerprint share 远程 局域网 配对 邀请 设备',
    },
  ];
}

/** 按四大分组并结合可选搜索关键词筛选生成设置导航段落。 */
export function groupSettingsNavItems(
  items: readonly SettingsNavItem[],
  locale: ResolvedDesktopLocale = 'zh-CN',
  query = '',
): readonly SettingsNavGroup[] {
  const q = query.trim().toLowerCase();
  const groupLabels: Record<SettingsNavGroupId, string> = {
    general: translateDesktop(locale, 'settings.group.general'),
    agents: translateDesktop(locale, 'settings.group.agents'),
    workflow: translateDesktop(locale, 'settings.group.workflow'),
    operations: translateDesktop(locale, 'settings.group.operations'),
  };
  const filtered = q
    ? items.filter((item) => {
        const groupLabel = groupLabels[item.group].toLowerCase();
        return (
          item.label.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q) ||
          (item.keywords ?? '').toLowerCase().includes(q) ||
          groupLabel.includes(q) ||
          item.id.toLowerCase().includes(q)
        );
      })
    : items;

  return SETTINGS_NAV_GROUP_ORDER.map((groupId) => ({
    id: groupId,
    label: groupLabels[groupId],
    items: filtered.filter((item) => item.group === groupId),
  })).filter((group) => group.items.length > 0);
}

/**
 * 壳内设置与代理中心默认简体中文十五项一级导航真源（020 §3.1.3）。
 */
export const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = Object.freeze(
  buildSettingsNavItems('zh-CN'),
);

/**
 * 将历史或外部入口传入的设置分类标识归一化为标准 `SettingsTabId`，
 * 兼容旧版 `'appearance' | 'models' | 'permission' | 'archived' | 'resources'` 别名以保障切流零断链。
 */
export function normalizeSettingsTab(raw?: string | null): SettingsTabId {
  if (!raw) return 'general';
  if (raw === 'appearance') return 'general';
  if (raw === 'models') return 'providers';
  if (raw === 'permission') return 'permissions';
  if (raw === 'archived') return 'archives';
  if (raw === 'resources') return 'skills';
  const matched = SETTINGS_NAV_ITEMS.find((item) => item.id === raw);
  return matched ? matched.id : 'general';
}

/**
 * 为设置页异步 IPC 请求附加前端超时看门狗：
 * 当宿主重建或控制通道挂起时及时释放按钮加载态，防止表单长期锁死在忙碌态。
 */
export function withSettingsWatchdog<T>(
  task: Promise<T>,
  timeoutMessage: string,
  timeoutMs = 12_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    }),
  ]);
}

/** 将公开模型配置转换为可写回 `settings.saveProfile` 的纯净草稿结构。 */
export function profileToDraft(model: SettingsModelProfile): ProfileDraft {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    modelName: model.modelName,
    baseURL: model.baseURL,
    apiKeyEnv: model.apiKeyEnv,
    vendorName: model.vendorName,
    disabled: model.disabled,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    supportsThinking: model.supportsThinking,
  };
}

/** 构造新建自定义兼容端点模型的空白草稿。 */
export function createBlankCustomProfileDraft(vendorName = ''): ProfileDraft {
  return {
    id: `custom-${crypto.randomUUID().slice(0, 8)}`,
    name: '',
    provider: 'openai-compatible',
    modelName: '',
    baseURL: '',
    apiKeyEnv: 'CUSTOM_API_KEY',
    vendorName,
  };
}

/** 将字节数格式化为易读的 KB / MB 字符串（用于更新包大小与流式下载进度）。 */
export function formatByteSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** 将更新包下载失败原因码转换为面向用户的中文诊断说明。 */
export function describeUpdateDownloadFailure(reason: string, detail?: string): string {
  if (reason === 'NO_UPDATE_STATE') return '请先重新检查更新，再执行下载。';
  if (reason === 'DOWNLOAD_IN_PROGRESS') return '已有更新安装包正在下载中。';
  if (reason === 'UNTRUSTED_SOURCE') return '下载地址不属于受信任的官方发布源，已拒绝连接。';
  if (reason === 'CHECKSUM_FETCH_FAILED') {
    return `无法拉取 SHA-256 校验清单，已中止下载${detail ? `（${detail}）` : ''}。`;
  }
  if (reason === 'CHECKSUM_MISSING') return '发布资产缺少当前安装包的 SHA-256 摘要，已拒绝下载。';
  if (reason === 'CHECKSUM_MISMATCH') {
    return '安装包 SHA-256 摘要比对不一致，已清除临时文件，请重试。';
  }
  if (reason === 'INVALID_ASSET_NAME') return '安装包文件名不合法，已拒绝写入磁盘。';
  return `下载失败${detail ? `（${detail}）` : ''}，可重试或前往 GitHub Releases 手动下载。`;
}

/** 在浏览器剪贴板可用时复制文本，失败时静默返回 `false` 而不抛出未捕获异常。 */
export async function copyTextSafe(value: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

const PERMISSION_RISK_DEFS = [
  { value: 'read', zh: '只读 (read)', en: 'Read-only (read)' },
  {
    value: 'workspace-write',
    zh: '工作区写入 (workspace-write)',
    en: 'Workspace write (workspace-write)',
  },
  { value: 'vcs-write', zh: '版本库写入 (vcs-write)', en: 'VCS write (vcs-write)' },
  { value: 'network', zh: '网络访问 (network)', en: 'Network (network)' },
  { value: 'destructive', zh: '破坏性操作 (destructive)', en: 'Destructive (destructive)' },
  { value: 'escape', zh: '越界访问 (escape)', en: 'Escape (escape)' },
] as const;

const PERMISSION_ACTION_DEFS = [
  { value: 'run_command', zh: '运行命令 (run_command)', en: 'Run command (run_command)' },
  { value: 'write_file', zh: '写入文件 (write_file)', en: 'Write file (write_file)' },
  { value: 'edit_file', zh: '编辑文件 (edit_file)', en: 'Edit file (edit_file)' },
  { value: 'multi_edit', zh: '批量编辑 (multi_edit)', en: 'Multi-edit (multi_edit)' },
  { value: 'apply_patch', zh: '应用补丁 (apply_patch)', en: 'Apply patch (apply_patch)' },
  { value: 'web_fetch', zh: '访问网页 (web_fetch)', en: 'Web fetch (web_fetch)' },
] as const;

/** 按界面语言生成权限规则的风险上限下拉选项（项目级 allow 封顶为 `workspace-write`）。 */
export function buildPermissionRiskOptions(
  locale: ResolvedDesktopLocale,
  projectAllowCapped: boolean,
) {
  const list = projectAllowCapped ? PERMISSION_RISK_DEFS.slice(0, 2) : PERMISSION_RISK_DEFS;
  return list.map((item) => ({ value: item.value, label: locale === 'en' ? item.en : item.zh }));
}

/** 按界面语言生成权限规则的工具动作下拉选项。 */
export function buildPermissionActionOptions(locale: ResolvedDesktopLocale) {
  return PERMISSION_ACTION_DEFS.map((item) => ({
    value: item.value,
    label: locale === 'en' ? item.en : item.zh,
  }));
}
