import { z } from 'zod';
import { botParams } from '../bots-contracts.js';
import { workspaceSortSchema } from '../observations.js';
import { swarmRequest } from '../swarm-contracts.js';
import { teamParams } from '../teams-contracts.js';
import { V0118_PARAM_SCHEMAS } from './browser-steer.js';
import { V0115_PARAMS } from './channels-privacy.js';
import { V019_PARAMS } from './cron-sandbox.js';
import { V0116_PARAMS } from './cross-project-collab.js';
import { preferencesPatch } from './external-terminal.js';
import { conversation, worktreeCreateOption } from './presentation.js';
import {
  ProjectNameSchema,
  empty,
  id,
  message,
  mode,
  profile,
  role,
  session,
  settings,
  text,
  workspace,
} from './primitives.js';
import { projectRequest } from './project-boards.js';
import { mcpImportHarness, skillHarness } from './resources.js';
import { V0114_PARAMS } from './workbench-review.js';

/** 桌面核心与资源、配置、外部代理相关 RPC 入参校验表。 */
export const PARAMS_CORE = {
  ...V019_PARAMS,
  'app.getInfo': empty,
  'app.checkUpdate': empty,
  'app.downloadUpdate': empty,
  'app.cancelUpdateDownload': empty,
  'app.requestQuit': empty,
  'app.reconnect': empty,
  'app.reload': empty,
  'app.openExternal': z.object({ url: z.url().max(2048) }).strict(),
  ...V0114_PARAMS,
  ...V0115_PARAMS,
  ...V0116_PARAMS,
  ...V0118_PARAM_SCHEMAS,
  'project.tools': projectRequest,
  'bots.workbench': botParams,
  'teams.workbench': teamParams,
  'preferences.read': empty,
  'preferences.update': preferencesPatch,
  'workspace.openDefault': empty,
  'workspace.pick': empty,
  'workspace.addProject': z
    .object({
      workspaceId: id,
      name: ProjectNameSchema,
      trustToken: id,
      acceptTrust: z.boolean(),
    })
    .strict(),
  'workspace.openRecent': z.object({ recentId: id }).strict(),
  'workspace.confirmTrust': z
    .object({ workspaceId: id, trustToken: id, accept: z.boolean() })
    .strict(),
  'settings.read': z.object({ workspaceId: id.optional() }).strict(),
  /** 一次落盘：配置与密钥一起写进本地 settings.json，不做预览令牌或二次提交。 */
  'settings.saveProfile': z
    .object({
      profile,
      /** 本次输入的新密钥；留空则沿用同组已存凭证，都不存在时由 host 拒绝保存。 */
      apiKey: z.string().min(1).max(32_768).optional(),
      editId: id.optional(),
    })
    .strict(),
  /**
   * 批量原子保存多模型草稿并同步停用取消勾选的同端点已有模型：
   * 单次事务落盘 settings.json，按端点+协议+模型名自动去重，同组共享一份 API Key。
   */
  'settings.saveProfiles': z
    .object({
      profiles: z.array(profile).max(200),
      /** 取消勾选的已有模型 id 列表：仅置为 disabled=true 并迁移默认/路由引用，不物理删除。 */
      disableIds: z.array(id).max(200).optional(),
      /** 本次输入的新密钥；留空沿用同组已存凭证，写入时同凭证组只留一份。 */
      apiKey: z.string().min(1).max(32_768).optional(),
    })
    .strict()
    .refine((value) => value.profiles.length > 0 || (value.disableIds?.length ?? 0) > 0, {
      message: 'profiles or disableIds must be non-empty',
    }),
  'settings.listModels': z
    .object({
      baseURL: z.url(),
      /** 本次输入的临时密钥，不落盘；留空时由 host 按 profileId 复用已存凭证。 */
      apiKey: z.string().min(1).max(32_768).optional(),
      profileId: id.optional(),
      /** 端点协议族；决定鉴权头形状（anthropic 需 x-api-key），缺省按已存 Profile 或 openai-compatible。 */
      provider: z.enum(['openai-compatible', 'anthropic', 'openai-responses']).optional(),
    })
    .strict(),
  'settings.setDefault': z.object({ profileId: id }).strict(),
  /** 只允许三个常规档位；FullAccess 必须由本次会话显式确认，不能写进全局默认。 */
  'settings.setPermissionMode': z.object({ mode: z.enum(['Approval', 'Plan', 'Auto']) }).strict(),
  /** 启用/停用单个模型；停用当前默认模型时由 host 迁移默认与路由引用。 */
  'settings.setEnabled': z.object({ profileId: id, enabled: z.boolean() }).strict(),
  /** 删除模型：自定义模型移除条目，内置模型只写停用态并保留已存密钥。 */
  'settings.deleteProfile': z.object({ profileId: id }).strict(),
  /** 探测一次连接：复用已存或免密钥端点，只发 GET /models 请求。 */
  'settings.testProfile': z.object({ profileId: id }).strict(),
  'settings.setRouting': z
    .object({
      role: z.enum(['planning', 'execution', 'fast', 'summary']),
      profileId: id.optional(),
    })
    .strict(),

  'resources.readMcp': z.object({ workspaceId: id }).strict(),
  'resources.saveMcpServer': z
    .object({
      workspaceId: id,
      /** 写入目标；项目级要求已信任，宿主事务内强制校验，未信任必然失败。 */
      scope: z.enum(['global', 'project']).optional(),
      /** 编辑模式提供原名称；新增时省略。编辑保留声明中面板外的字段（env/headers/required）。 */
      editName: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,64}$/)
        .optional(),
      /**
       * 原传输声明不满足面板编辑条件（快照未提供未脱敏回填面）时置位：
       * 服务端保留原 type/command/args/url 原文，仅允许改名与启停。
       */
      keepTransport: z.boolean().optional(),
      draft: z
        .object({
          name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
          type: z.enum(['stdio', 'http']),
          command: z.string().min(1).max(4096).optional(),
          args: z.array(z.string().max(4096)).max(64).optional(),
          url: z.string().min(1).max(4096).optional(),
          enabled: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
  'resources.deleteMcpServer': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    })
    .strict(),
  'resources.toggleMcpServer': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      enabled: z.boolean(),
    })
    .strict(),
  /** 逐服务器启动批准：绑定当前配置摘要，不回显任何配置值。 */
  'resources.approveMcpServer': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    })
    .strict(),
  'resources.revokeMcpServer': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    })
    .strict(),
  /** MCP 导入预览；只扫描一次，不预热也不轮询外部配置文件。 */
  'resources.inspectMcpImport': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
    })
    .strict(),
  /** 执行 MCP 导入：只传来源身份与目标作用域，配置正文由宿主重新扫描得到。 */
  'resources.importMcp': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
      items: z
        .array(
          z
            .object({
              harness: mcpImportHarness,
              name: z.string().min(1).max(256),
              expectedSourceRef: z.string().min(1).max(4096),
            })
            .strict(),
        )
        .max(200),
      overwrite: z.boolean().optional(),
    })
    .strict(),
  'resources.readSkills': z.object({ workspaceId: id }).strict(),
  'resources.setSkillsEnabled': z.object({ workspaceId: id, enabled: z.boolean() }).strict(),
  'resources.setSkillDisabled': z
    .object({
      workspaceId: id,
      name: z.string().min(1).max(128),
      disabled: z.boolean(),
    })
    .strict(),
  'resources.inspectSkills': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
    })
    .strict(),
  /** 只传来源身份，不传正文；`items` 为空数组表示导入全部候选。 */
  'resources.importSkills': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
      items: z
        .array(
          z
            .object({
              harness: skillHarness,
              name: z.string().min(1).max(128),
              expectedSourceRef: z.string().min(1).max(4096),
            })
            .strict(),
        )
        .max(200),
      overwrite: z.boolean().optional(),
    })
    .strict(),
  /** 远程安装：只接受 github: 或 codeload.github.com HTTPS 来源，宿主再做下载与归档门禁。 */
  'resources.installRemoteSkill': z
    .object({
      workspaceId: id,
      source: z.string().min(1).max(4096),
      skill: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .optional(),
      scope: z.enum(['global', 'project']),
      force: z.boolean().optional(),
    })
    .strict(),
  /** 远程更新：`all` 与 `name` 互斥；只更新带 v2 溯源条的技能。 */
  'resources.updateRemoteSkill': z
    .object({
      workspaceId: id,
      name: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .optional(),
      all: z.boolean().optional(),
      scope: z.enum(['global', 'project']),
    })
    .strict(),
  'resources.uninstallRemoteSkill': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      scope: z.enum(['global', 'project']),
    })
    .strict(),
  'resources.readPlugins': z.object({ workspaceId: id }).strict(),
  'resources.togglePlugin': z
    .object({
      workspaceId: id,
      pluginId: z.string().min(1).max(128),
      scope: z.enum(['project', 'global']),
      enabled: z.boolean(),
    })
    .strict(),
  'resources.approveProjectPlugin': z
    .object({
      workspaceId: id,
      pluginId: z.string().min(1).max(128),
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  'resources.readAgents': z.object({ workspaceId: id }).strict(),
  'resources.inspectAgent': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    })
    .strict(),
  /** 跨生态代理导入预览；来源只以 sha256 摘要回传，不回显绝对路径。 */
  'resources.scanAgentImports': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
    })
    .strict(),
  /** 执行代理导入：只传摘要与目标作用域，正文由宿主按来源重新读取。 */
  'resources.importAgents': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
      items: z
        .array(
          z
            .object({
              harness: z.enum(['claude-code', 'codex', 'opencode']),
              name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
              sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .strict(),
        )
        .max(256),
      overwrite: z.boolean().optional(),
    })
    .strict(),
  /**
   * 读取项目记忆；`workspaceRoot` 由宿主按 workspaceId 的登记根解析，页面不传裸绝对路径。
   * `sessionId` 仅用于跟随已打开会话的工作树归属，缺省时按项目根归并，仍是同一 project-key。
   */
  'memory.state': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
    })
    .strict(),
  /** 写入或删除记忆文件；默认目标为 `MEMORY.md`，`createOnly` 在同名文件存在时拒绝覆盖。 */
  'memory.write': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      path: text.optional(),
      content: z.string().max(131072).optional(),
      delete: z.boolean().optional(),
      createOnly: z.boolean().optional(),
    })
    .strict(),
  /** 读取单个主题笔记正文（桌面专用只读面，宿主按记忆根目录做路径越界校验）。 */
  'memory.read': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      path: text,
    })
    .strict(),
  /** 7/30 天洞察快照；`days` 限定 1..90，缺省按 7 天窗口。 */
  'insights.snapshot': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      days: z.number().int().min(1).max(90).optional(),
    })
    .strict(),
  /** 删除派生索引并完整重建近 90 天统计，返回重建后的 7 天窗口快照。 */
  'insights.rebuild': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
    })
    .strict(),
  'session.list': z
    .object({
      workspaceId: id,
      page: z.number().int().positive().default(1),
      query: z.string().trim().max(128).optional(),
    })
    .strict(),
  /** 只返回已归档会话；列表页与过滤都在 Host 侧完成，页面不自行拼装分页。 */
  'session.archived': z
    .object({ workspaceId: id, page: z.number().int().positive().default(1) })
    .strict(),
  /** 只读预览单条归档会话的正文与工具摘要，不解除归档状态、不驻留活跃句柄。 */
  'session.readArchived': conversation,
  'session.runtimeSubscribe': z.object({ subscriptionId: z.uuid() }).strict(),
  'session.runtimeUnsubscribe': z.object({ subscriptionId: z.uuid() }).strict(),
  'session.inspect': session.extend({ subscriptionId: z.uuid() }),
  'session.create': z
    .object({
      workspaceId: id,
      profileId: id.optional(),
      worktree: worktreeCreateOption.optional(),
    })
    .strict(),
  'session.open': z.object({ workspaceId: id, conversationId: id }).strict(),
  'session.close': session,
  /** 只追加 archive_state 控制记录，历史正文保持不动，可 restore 还原。 */
  'session.archive': conversation,
  'session.restore': conversation,
  /** 物理删除正文与缓存，不可逆；Host 会先拒绝仍在运行的会话。 */
  'session.delete': conversation,
  'session.configure': session.extend({
    profileId: id.optional(),
    role: role.optional(),
    mode: mode.optional(),
    confirmFullAccess: z.boolean().optional(),
  }),
  /** 标题是独立耐久记录：先 trim 再落盘，运行中的会话也可改名，不打断任务。 */
  'session.rename': conversation.extend({
    title: z.string().trim().min(1).max(200),
  }),
  /** 置顶只写控制记录并改变列表次序，不改活动时间，因此不需要停止在途任务。 */
} as const;
