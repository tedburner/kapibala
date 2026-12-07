# 技能使用与宿主边界

技能是按需加载的文件指令包。发现元数据、加载正文、工具权限和消息提交沿用同一个 AgentSession；技能文本本身不授予执行权限。

基础发现与执行闭环自 v0.0.5 起交付（[v0.0.5 迁移说明](migration/v0.0.5.md)），生命周期诊断（`/skills inspect`）与跨工具显式导入（`/skill import`）于 v0.1.4 交付（[v0.1.4 迁移说明](migration/v0.1.4.md)）。v0.1.8 完成 K2–K4 收官：运行时修饰与零延迟自动激活提示、`context: fork` 两阶段隔离子会话、连接级 IP 固定与双层有界 tar 的远程 GitHub 安装/更新/卸载。

## 放置与信任

CLI 依次选择项目 `.kapibala/skills`、项目 `.agents/skills`、全局 `~/.kapibala/skills`、全局 `~/.agents/skills`、宿主提供的内置来源。项目根按当前工作目录的 Git 根检测，无 Git 时使用当前目录；恢复历史仍使用本次项目与信任。

项目技能需要用户永久信任真实项目根，只有技能而没有 settings 文件也会询问。非交互启动或拒绝技能信任时，排除项目技能执行，继续使用全局来源；未信任的项目 settings 文件仍按既有规则阻止启动。只将信任路径写入原始全局配置，不反写合并后的内置模型清单。

同名有效高优先级来源胜出；无效、不可执行或未信任候选不遮蔽合法低层来源。显式禁用按名称生效，不回退到低层副本。`/skills [query]` 可查看来源、调用控制、不可用原因、覆盖诊断、目录遗漏数和本轮活动状态。

```json
{
  "skills": { "enabled": true, "disabled": ["deploy-production"] }
}
```

缺省开启、禁用列表为空。已信任项目配置使用 enabled 逻辑与、disabled 集合并集，只能收紧全局限制。关闭不删除历史、技能文件或配置。

## SKILL.md 格式

```markdown
---
name: review-guide
description: >-
  审查代码的权限边界和错误处理，
  用于用户要求代码审查时。
allowed-tools: [Read, Glob, Grep]
metadata:
  author: local-team
---
先读取 references/checklist.md，再按实际证据说明问题。
```

每个包必须包含 SKILL.md。支持 UTF-8/BOM、LF/CRLF、字符串、单双引号、引号外注释、布尔值、字符串列表、一层字符串 metadata、`|`/`>` 及 `+`/`-` 尾部语义。双引号转义采用 JSON 子集。不是完整 YAML：嵌套对象、标签、锚点、别名、合并键和复杂结构拒绝；单文件失败不影响其他来源。

name 为最多64字符的小写字母/数字及单连字符，缺省回退目录名并产生诊断。description 必填；长描述保留，模型目录只使用最多250 code points 的摘要。license、compatibility、when/when_to_use、argument-hint 可选。未知普通字段只诊断。`model`、`effort`、`context`、`agent`、`autoinvoke` 自 v0.1.8 起正式解析：`effort` 只接受 `low`/`medium`/`high`/`inherit`，`context` 只接受 `inline`/`fork`，`agent` 仅在 `context: fork` 时生效（否则告警），`autoinvoke: false` 关闭本地自动建议。`hooks`、`shell` 与动态 shell 表达式仍不可执行，也不能静默转成 inline。

### 运行时修饰与自动激活（K2）

请求准备阶段用纯本地词法评分（中英文分词、n-gram、路径扩展名与 `name`/`description`/`when_to_use` 权重）挑选 Top 3 候选，在不改动 systemPrompt 前缀的前提下把 `<suggested-skills>` 追加到最近一条含文本的用户消息尾部。提示不加载正文、不授予权限，模型仍需显式调用 `load_skill`；`autoinvoke: false` 或仅用户可调用的技能不会进入建议集合，全程零额外模型调用。

### `context: fork` 隔离子会话（K3）

命中 `context: fork` 的 `load_skill` 不再返回正文，而是走与 `spawn_agent` 同构的两阶段事务：执行期 `prepareSpawn` 预留槽位并注册 `onCommitted`/`onRollback`，工具立即返回 `{ status: 'accepted', forked: true, agentId, taskId }` 受理回执；父事务落盘后才真正启动子会话，终态经 `SubagentOutbox`/`SessionInbox` 幂等投递回父会话。未注入 Fork 启动器的宿主返回 `SKILL_FORK_UNAVAILABLE`；Plan 模式与子代理深度上限沿用既有派生门禁。

### 远程安装与更新（K4）

`/skill install <github:owner/repo[@ref][/subpath]> [--skill <name>] [--project] [--force]` 和 `/skill update [name|--all] [--project]` 使用 `pinned-http` 连接级 IP 固定下载：每跳先校验全部 A/AAAA 记录，再把 socket 连到已校验 IP 并保留 Host/SNI，拒绝私网、云元数据与 HTTPS→HTTP 降级。归档采用双层预算——整仓扫描最多 10 000 条目 / 50 MiB，所选技能提取最多 256 文件、单文件 512 KiB、累计 5 MiB；目标子树内拒绝 `..`、绝对路径、驱动器号、符号链接/硬链接与保留元数据。解压到同卷临时目录并通过 `SKILL.md` 校验后才原子替换；`.imported-from.json` 为 v2 溯源（来源、ref、摘要），摘要一致时返回 `unchanged`。`/skill uninstall <name> [--project]` 仅卸载带有效 v2 远程溯源的技能，并与安装、导入共用目标锁。桌面「智能体 → 技能」提供同源的安装、更新和卸载入口，未信任项目只能安装到全局。

`disable-model-invocation: true` 表示仅供用户显式调用；`user-invocable: false` 禁止用户入口，两者独立。`/skill <name> [task...]` 省略任务时使用宿主约定的启动任务（与桌面端同一常量），否则保留任务引号、空格和换行，不执行 shell 参数插值。

## 发现与预算

文件上限128 KiB，Frontmatter 上限16 KiB；单根最多深度6、目录2000、条目20000。找到 SKILL.md 后停止递归发现其内部技能。忽略 `.git`、`node_modules`、`dist`；支持声明目录隔离的 .gitignore 子集：`*`、`?`、`**`、目录模式、根锚定和否定规则；父目录已排除时不下钻。字符组、复杂转义等不支持并诊断，不承诺完整 Git 兼容。

符号链接/junction 按物理边界校验并防环；规则匹配声明目录下的词法路径，不让兄弟目录规则相互污染。运行开始刷新快照，加载与资源读取重新核验发现根、文件身份和原始字节摘要；变动返回 SKILL_CHANGED，需开始新运行。

模型目录 L2.5 整段估算不超过 min(2000 tokens, 窗口1%) 和请求可用空间，包含标签、转义和遗漏提示。目录不足时按稳定顺序整条省略，模型可用 list_skills 分页搜索；缺省20、上限50，响应预算1000 tokens，过期游标可重试。查询不激活技能。正文预算包含完整包装、来源元数据、JSON 序列化换行转义和事务余量；剩余空间还须扣除在途 assistant 消息及同批已完成工具结果，成功技能正文只预留一次。临时预算视图不提前写入正式历史。无法放入剩余输入预算时拒绝，不能截断后继续执行。

## 权限、资源与审计

allowed-tools 只收紧权限，不代表预批准。固定别名 Read/Write/Glob/Grep/Bash 映射到既有工具；未知工具和 Bash(git:*) 等参数模式拒绝。多个活动技能取白名单交集；未声明不增设限制，空列表禁止业务工具。FullAccess、普通 allow 或会话缓存均不能绕过技能硬拒绝。

load_skill 成功通过结果钩子和执行审计后立即安装 pending 限制，同批后续写操作已受约束。正文消息完整提交并完成 skill.loaded 审计后才发布 skill_loaded 与资源资格；同批提前读取返回 SKILL_NOT_COMMITTED，可在下一步重试。失败不回滚已提交的真实历史，也不把失败加载当作授权。

控制工具以真实定义实例豁免技能白名单，仍受宿主 deny/ask/Plan 等读取权限裁决。`--disable-shell` 只关闭命令工具，文件技能仍可用。脚本执行仍走原命令目标识别、内容摘要及审批流程。

read_skill_resource 只读取本轮已提交技能目录内的相对文本资源，不扩大普通 read_file 沙箱。绝对路径、UNC、盘符、越界、外部 junction、二进制与非法 UTF-8 拒绝。支持 startLine/endLine，每页最多64 KiB UTF-8；超限返回 truncated/nextOffset，用 offset 接续（不可与行范围混用）。目录最多展示20个资源名，不向模型预载资源正文。原生技能资源更新后仍可读取，审计只记录本次返回片段的摘要、范围与字节数。

项目插件技能与会话创建时已批准的整包摘要绑定。清单刷新、技能加载和资源读取都复核包版本与批准状态，实际读取的原字节也须匹配对应资产摘要。插件改动后须批准新摘要并重新打开会话。撤销批准会阻止现有会话继续读取该插件技能和资源。

取消、异常、clear、切换和提前结束迭代都先等工具回收并闭合事务，再清除活动资格及释放锁。新任务必须重新激活，历史 source 字段不恢复权限。

| 错误 | retryPolicy | 调用方处理 |
| --- | --- | --- |
| SKILL_NOT_COMMITTED / SKILL_CURSOR_EXPIRED | immediate | 等待提交后下一步读取，或重新查询游标；不进入确定性失败缓存 |
| SKILL_CHANGED / SKILL_UNTRUSTED / SKILL_BODY_BUDGET_EXCEEDED / SKILL_CONTEXT_LOST | after_user_action | 停止本轮，由用户处理来源、信任或预算后开始新运行 |
| 未找到、调用禁止、不支持格式/工具、非法输入或资源越界等其他技能错误 | never | 修正输入或配置，不能原样循环重试 |

加载器不根据 retryPolicy 自动重试。

## Headless / SDK

```typescript
const session = new AgentSession({
  defaultProfile, defaultProvider, rootDir: projectRoot,
  skills: { roots: [
    { path: `${projectRoot}/.agents/skills`, scope: 'project', trusted: true, boundary: projectRoot },
    { path: globalSkillsPath, scope: 'global', trusted: true },
  ] },
});
await session.init();
const snapshot = session.getSkills();
for await (const event of session.runSkill('review-guide', '审查修改')) {
  // 宿主自行消费 SessionEvent，Core 不读终端。
}
```

Core 不隐式读取 home，不自动信任项目。技能控制工具随会话集合注册，禁止用同名插件冒充。无 Store 时用完整内存事务提交，事件 persistence=memory；提供 Store 时三类消息逐消息 append，skillSource v1 是 TextBlock/ToolResultBlock 的可选扩展，无 schema 或记录类型升级。旧/未知来源保持普通文本，自定义 Store 丢字段不会恢复授权。原文件 contentDigest 保留 BOM/换行，renderedDigest 校验实际包装文本。

当前运行完整正文作为事务单元保护；投影被钩子改写或移除时停止。旧轮次正文移出摘要投影后生成 requires_reload 事实，最多50条并标记遗漏；不重放脚本、不继承旧权限。同轮完整正文仍在实际投影中时可返回 already_present 引用，工具事务仍正常闭合。

## 终端过程详情

默认 summary 显示思考状态、工具脱敏参数摘要/结果状态/耗时与技能名称；所有 text_delta 完整显示，错误、取消、预算异常及审批始终可见。TTY Ctrl+O 展开本轮详情并影响后续过程，缓存默认最多1 MiB UTF-8，超限明确标记；不修改 Core 历史。

工具行仅在可靠的有界锚点内回写；resize 重算宽度并使旧锚点失效。审批、菜单、提示符或其他输出打断后，详情以带标签快照追加。收起只改变后续显示，不能回收任意 scrollback。Ctrl+O 由同一 CliInputCoordinator 路由，菜单/密钥/审批期间禁用。

REPL 和 one-shot 均支持 `--output-detail summary|detailed`。非 TTY detailed 输出完整协议公开思考、工具输入/结果和回答，不受1 MiB缓存截断，没有 ANSI 或动态计时；不输出签名、加密状态或凭空生成思考。debug 独立 stderr，仍过滤终端控制序列并脱敏敏感字段。

## 桌面资源管理面

桌面客户端在设置的「资源管理」页提供技能的可见性与开关管理（会话内的 `/skills` 仍是运行时视图，两者同源）：

- 清单与诊断：面板展示经同一发现/信任规则扫描的技能列表（名称、scope、可用状态、描述摘要）与扫描诊断；项目未信任时其技能以「不可用」形态可见，不展示正文。
- 全局开关：`settings.skills.enabled` 经全局配置短事务写回，关闭后新建会话不注册技能工具；运行中的会话不受影响。
- 逐技能禁用：`settings.skills.disabled` 事务写回；被禁用技能从后续会话目录排除，目录中不存在的禁用项保留登记。
- 授权不变：面板的任何操作不改变技能加载授权——显式加载仍走同一读取策略、精确缓存与宿主审批，资源读取审计与物理边界校验保持不变。

### 跨工具导入（v0.1.4）

技能只从**自有目录**读取与写入；其它 Agent Harness 的技能不会进入运行期发现链，只能在用户显式操作时
**一次性拷贝**进来。CLI 使用 `/skill import`。在桌面「设置 → 资源管理 → 技能」点击「从其它工具导入」，技能区标题下方会显示扫描状态和导入预览。

| 来源 | 全局目录 | 项目目录 |
|---|---|---|
| Claude Code | `~/.claude/skills` | `<project>/.claude/skills` |
| Codex | `~/.codex/skills` | `<project>/.codex/skills` |
| Cursor | `~/.cursor/skills` | `<project>/.cursor/skills` |
| opencode | `~/.config/opencode/skills` | `<project>/.opencode/skills` |

- **打开时扫描一次**：目录不存在直接跳过；存在但不可读产生 `import_source_unreadable`；单来源上限
  200 个候选 / 64 MiB，超出按目录名排序截断并标记 `partial`。
- **不执行来源代码**：脚本、hook、构建步骤都不会运行；不创建 git 工作树。文件按条目读取，只接受
  普通文件与目录，符号链接越界即跳过（`import_symlink_skipped`）。
- **目标根**：默认全局 `~/.kapibala/skills`；`--project` 或界面切换为项目 `.kapibala/skills`，
  项目未信任时直接拒绝。
- **冲突默认跳过**：同名目标存在时不覆盖；`--force` / 显式覆盖才替换，旧副本移到技能根之外的
  `~/.kapibala/.skill-backups/`（项目级同构），失败回滚。
- **幂等**：目标内容摘要与来源相同返回 `unchanged`，不写盘。
- **TOCTOU 防护**：执行导入携带预览阶段的 `expectedSourceRef`；来源身份变化即拒绝并要求重新扫描。
- **frontmatter 归一**：`name` / `description` / `license` / `compatibility` / `when_to_use` /
  `argument-hint` / `metadata` / `allowed-tools` / `disable-model-invocation` / `user-invocable` 保留；
  `context` / `agent` / `model` / `effort` / `hooks` / `shell` 与未知字段剥离并诊断
  （`SKILL_IMPORT_FIELD_STRIPPED`）。`allowed-tools` 含参数模式时整条丢弃（`SKILL_IMPORT_TOOLS_DROPPED`）。
  正文中的动态 shell 不改写，只记 `SKILL_IMPORT_DYNAMIC_SHELL`，落地后仍按既有不可用规则处理。
- **溯源**：目标技能根写入隐藏文件 `.imported-from.json`（不参与资源列表）：

```json
{
  "version": 1,
  "harness": "claude-code",
  "sourceRef": "/Users/me/.claude/skills/review-guide",
  "installedAt": "2026-11-16T10:20:31.000Z",
  "installedDigest": "sha256:9f1c…",
  "strippedFields": ["context", "model"]
}
```

  `sourceRef` 是来源身份，`installedDigest` 是落地副本摘要（路径 + 内容，排除溯源文件）。重新导入时
  对比来源摘要可判断「来源是否仍是当初那份」，并列出差异文件；**不做自动同步**，来源后续变化不会
  影响自有副本。
- **导入后默认保持启用**：成功的技能名会从 `settings.skills.disabled` 移除。当前会话的注册表是启动
  快照，重新打开会话后才能看到新技能。
- **诊断**：`/skills inspect [--json]` 输出发现模式、扫描根、逐技能来源与生命周期事件
  （`discovered` / `skipped` / `loaded`）；桌面设置页与 CLI 使用同一快照口径。

明确不做：长期读外部兼容目录、导入时执行脚本或探测环境、导入后自动更新、跨 Harness 依赖解析。

### 会话内斜杠命令与 @ 文件引用（桌面）

桌面会话输入框支持斜杠命令与 `@` 文件引用，二者与 CLI 共享同一命令系统与授权语义：

- 斜杠命令：`/` 开头的输入走与 CLI 相同的命令分发器，命令反馈在会话界面呈现，未知命令不会被发给模型。补全面板按「命令 / 技能」分组展示并支持前缀搜索；依赖 CLI 宿主回调或收据管线适配的命令（`/model`、`/exit`、`/prompt`）在分发前被明确拦截并给出指引（模型与密钥管理走设置面板），补全面板同步过滤这些条目。
- 技能分组：面板技能组有两个同口径数据源——会话内来自**运行时目录**（只列「现在就能跑」的技能），未打开会话时来自**配置层快照预览**（新会话将可用的技能）；两者都按 `user-invocable` 且可用且未禁用过滤（与 CLI 的 `/skill` 名字补全同口径）。选中后补全 `/skill <名称> `，续写任务回车即经与 `/skill` 命令相同的收据管线执行；**无任务直发**：桌面端 `/skill <名称>` 不带任务回车即执行（与 CLI 一致，宿主合成默认启动任务走同一收据管线）。`/skill ` 的名字段有独立补全（出现任务段后不再弹出）；技能全局关闭或全部禁用时面板给出指引，零匹配时显示「无匹配」提示而不是隐藏面板。
- `@` 引用与图片附件：桌面输入框 `@` 触发双模补全——既可检索沙箱工作区内的文件与同空间历史会话/消息快照胶囊，选中光栅图片（`png / jpeg / gif / webp`）或粘贴/拖拽图片时还直接挂载为多模态图片附件；普通代码/文本文件以 `@<相对路径>` 进入消息由模型按需经既有 `read_file` 读取，不新增授权路径。CLI 同样支持 `@<相对路径.png|jpg|jpeg|gif|webp>` 挂载图片附件。
