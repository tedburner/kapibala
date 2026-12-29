# CLI 使用指南（kpbl）

`kpbl` 是卡皮巴拉的交互式命令行入口。本文是完整使用参考；安装与最小上手见 [README](../README.md#2-命令行与守护进程)。

## 启动方式速览

```bash
kpbl                             # 启动交互式会话终端 (REPL)
kpbl "请帮我查看当前目录结构"    # 免交互单次会话模式 (直接问答并退出)
kpbl -m deepseek-v4-pro          # 指定 DeepSeek V4 Pro 启动终端
kpbl -m deepseek-flash --api-key "sk-xxx"   # 临时传入 Key 快速测试（不修改配置文件）

# 本地源码调试：pnpm dev 进 REPL；或编译后直接运行产物
pnpm build && node packages/cli/dist/bin.js
# 监听源码变化：pnpm dev:cli（tsup --watch，只重建不启动 REPL，需另开终端跑产物）
# 链接为全局命令：pnpm build && pnpm link:cli，之后任意终端直接输入 kpbl
```

## 命令行选项 (CLI Options)

```text
选项:
  -m, --model <id>       指定要使用的模型 profile id (如 deepseek-flash, claude-opus-5)
  --role <role>          显式主任务角色: default|planning|execution|fast
  -p, --prompt <text>    直接执行单次问答并输出结果 (免进入 REPL)
  --base-url <url>       临时覆盖模型 API 端点 (例如使用自建代理/中转)
  --api-key <key>        临时指定 API 密钥
  --debug                向 stderr 输出脱敏开发诊断与每步阶段耗时
  --output-detail <mode> 过程显示: summary|detailed（默认 summary，TTY 可用 Ctrl+O 切换）
  --permission <mode>    本次会话权限: approval|plan|auto|full-access
  --shell <kind>         命令解释器: auto|bash|wsl|pwsh|powershell 或解释器全路径
  --disable-shell        关闭默认命令工具
  --no-mcp               停用 MCP 生态服务与提示词
  --continue             继续当前项目最近有内容的会话
  --resume <id>          按完整 ID 或唯一前缀恢复会话
  -w, --worktree [branch] 在受管独立 Git Worktree 分支中启动会话（避免抢占主目录写锁）
  -v, --version          查看当前版本
  -h, --help             查看帮助信息
```

当前工作区默认保存脱敏的运行日志和强制 `fsync` 永久审计日志于 `~/.kapibala/logs/`、`~/.kapibala/audit/`；使用 `/logs [count] [--level <级别>] [--domain <前缀>] [--session <id>] [--audit]` 多维检索最近记录（`1–200` 条），`/status` 查看路径。审计覆盖工具裁决、权限规则与钩子配置变更、项目信任摘要确认、外部代理审批及 `web_fetch` SSRF/禁区拦截，不保存原始提示词、命令输出、密钥或完整命令。`--debug` 增加的诊断也经过脱敏。命令的大输出与后台子进程输出（`run_command(run_in_background: true)`，单会话上限 4 个后台进程、单日志上限 16 MiB，由 `process_output` / `process_kill` 访问）统一保存在全局受管目录 `~/.kapibala/tool-results/<项目哈希>/<会话ID>/`（项目目录内不落运行时产物；裸 SDK 退回系统临时目录），可用 `read_file` 按行读取——沙箱对本会话的结果桶开放只读豁免，其余会话与写入仍按工作区边界约束；文件按 7 天保留期清理，删除会话时联动清除该会话的产物。

在交互终端（REPL）或单次问答（`kpbl -p`）中，可直接在输入文本内使用 `@<相对路径.png|jpg|jpeg|gif|webp>` 挂载光栅图片附件（单条消息上限 5 张、单图上限 10 MiB，经字节头魔数校验存入 `~/.kapibala/blobs/`；若当前模型不支持视觉输入会自动降级为纯文本占位符而不报错）。

历史正文存放在 `~/.kapibala/sessions/<project-key>/`，每会话独立 JSONL，列表缓存可重建。保护范围外、成功完成旧轮次的成功读取/搜索结果先剪裁，仍超过阈值再滚动摘要；原文保留，各级提交后激活。当前任务、最近成功轮次及失败尾部完整保护，超限明确停止，任务内部压缩留到后续。迁移、命令和 SDK 接入见 [v0.0.3 迁移说明](migration/v0.0.3.md)，实测证据见 [v0.0.3 验收记录](verification/v0.0.3.md)。

## 初次冷启动向导 (Setup Wizard)

初次使用且本机尚未配置任何 API Key 时，系统将自动弹出交互向导。厂商清单取自内置目录，**2 步选择**（先选厂商、再选档位）：

```text
欢迎使用卡皮巴拉 (kpbl)!
检测到当前尚未配置可用的模型服务。请选择您要使用的提供商：

  1) DeepSeek (推荐默认) —— DeepSeek Flash / V4 Pro (2个模型)
  2) OpenAI —— GPT-6 Astra / GPT-5.6 Sol·Terra·Luna (4个模型)
  ...（共 8 家内置厂商 + 自定义 OpenAI 兼容接口）

请输入选项 [1-9] (默认 1): 1
请选择具体模型 [1-2] (默认 1): 1
请输入您的 DeepSeek API Key (sk-...): sk-********************

⏳ 正在验证连接与可用性...
✔ 连接验证成功 (HTTP 200)
✔ 配置已成功持久化至全局：~/.kapibala/settings.json
已就绪！当前默认模型：DeepSeek Flash (V4.1-Flash) (deepseek-flash)
```

> 若探测返回 401/403，会提示「端点可达但密钥被拒绝」；若端点不可达或未实现 `GET /models`，会提示「未能验证连通性」。
> 两种情况都只告警、不阻断 —— 配置照常保存，避免私有网关被误挡在门外。
>
> 若该厂商族已有可用密钥，向导不会让你重新粘贴，而是先问一句：
> `检测到 DeepSeek 的可用 API Key（来自同厂商模型 'deepseek-flash'）。直接复用？[Y/n]:` —— 默认直接复用。

## 终端内置 Slash 命令与快捷键

进入交互终端后，提示符展示当前模型、权限与会话 ID 前缀。普通启动默认新建；`/history` 查看当前项目历史，`/resume [id]` 续答。`--continue` 或 `--resume <id>` 可在启动时恢复。恢复不重放工具、不继承会话批准、不改变工作目录。

### `/model` 两步分级交互式菜单

输入 `/model` 进入两步选择流程（**第一步选提供商，第二步选具体模型**），输入选项编号并按 **`Enter`** 确认，**`Esc`/`Ctrl+C`** 取消；所有菜单、密钥与审批复用同一输入协调器，非 TTY 无参数只列模型：

```text
? 第一步：请选择模型提供商 (Provider)
  ❯ ● 1) DeepSeek [当前提供商] - DeepSeek Flash / V4 Pro · 2个模型 · 🔑 已配置密钥
    ○ 2) OpenAI - GPT-6 Astra / GPT-5.6 Sol·Terra·Luna · 4个模型 · ⚠️ 未配置密钥
    ...（每个厂商直接标注密钥就绪状态；只列有模型的厂商，末尾恒定向导 / 更新密钥 / 设为默认三项）

? 第二步：请选择【DeepSeek】的具体模型
  ❯ ● 1) DeepSeek Flash (V4.1-Flash) [当前使用] - deepseek-flash | 1000k · 🔑 已配置密钥
    ○ 2) DeepSeek V4 Pro - deepseek-v4-pro | 1000k · 🔑 已配置密钥
    ○ 3) ⬅️ 返回上一级 (重新选择提供商)
```

> 徽章 `[当前使用]`（正在用的模型）与 `[默认]`（全局默认模型）是**互斥**的：当前模型同时也是默认模型时，只显示前者。

### API Key 按厂商族共用（一个厂商只需配置一次）

| 行为 | 说明 |
|---|---|
| **复用** | 为 `gpt-5.6-terra` 填过 Key 后，同厂商其它模型自动复用，切换时打印 `🔑 复用 ... 的 API Key（来源）`，菜单里也标注密钥状态 |
| **唯一** | 更新密钥时同厂商族的冗余副本会被自动清理，配置文件里始终只保留一份 |
| **隔离** | 8 家可识别厂商（DeepSeek / OpenAI / Anthropic / Google / 通义千问 / Kimi / 智谱 / Ollama）按厂商归组；**自定义端点按 host 隔离**，两个不同的自建网关不会串用密钥 |
| **不跨厂商** | 绝不做跨厂商兜底 —— 拿 OpenAI 的 Key 去打 DeepSeek 端点只会得到一条没头没尾的 401，排障成本极高 |

解析优先级：**本模型内联密钥 → 同厂商族已存密钥 → 本模型声明的环境变量 → 同族环境变量回退**。

### 常用 Slash 指令一览表

| 指令 | 作用说明 | 示例 |
|---|---|---|
| `/model` | **呼出交互式模型选择菜单**（编号选择；非 TTY 只列模型） | `/model` |
| `/model <id>` | 更新本次 default 绑定并切回 default 角色 | `/model deepseek-v4-pro` |
| `/model <role> <id>` | 保存 planning/execution/fast/summary 模型绑定 | `/model planning claude-opus-5` |
| `/model route <role>` | 选择 default/planning/execution/fast 主任务角色 | `/model route planning` |
| `/model setup` | 重新唤出终端交互配置向导 | `/model setup` |
| `/model key [id]` | 未指定 ID 时更新当前角色模型；同步刷新同组所有角色凭据 | `/model key gpt-5.6-terra` |
| `/model set-default <id>` | 将指定模型持久化为全局默认模型 | `/model set-default gpt-5.6-terra` |
| `/settings`、`/config` | 查看配置；default 设置下次启动模型，setup 打开向导 | `/settings default deepseek-flash` |
| `/new`、`/clear` | 保留旧文件并新建独立会话 | `/new` |
| `/history [page]` | 当前项目历史，每页 20 项 | `/history 2` |
| `/history --tree` | 展示当前会话的分支因果树 | `/history --tree` |
| `/history --search <query>` | 跨项目全文检索（分词、`"短语"`、`project:` / `branch:` / `tag:` 限定） | `/history --search "并发调度"` |
| `/history --all [page]` | 跨项目全局会话漫游 | `/history --all 2` |
| `/history --agents` | 列出后台子代理任务树 | `/history --agents` |
| `/history import [--source claude\|codex] [--id <externalId>]` | 按需只读扫描本机 Claude Code / Codex 历史 JSONL，一次性导入为 Kapibala 原生会话副本（不改源文件） | `/history import --source claude` |
| `/resume [id]` | 选择历史或按 ID/唯一前缀续答（v1 历史续答前自动升级副本） | `/resume` |
| `/branch`、`/branch switch <branchId> [--restore-files [--force]]`、`/branch [recordId [name]] [--summary\|--with-summary] [--restore-files [--force]]` | 列出分支、切换活动分支、以指定记录或当前活动叶子为切点分叉并自动切换；`--summary`（或 `--with-summary`）自动附带源分支结构化背景摘要，`--restore-files` 联动按检查点还原归因磁盘文件；未闭合工具事务拒绝分叉 | `/branch msg-12 perf-lab --summary` |
| `/fork [title]` | 把当前活动分支导出为独立新会话并切换，导入历史不计入新会话费用 | `/fork 性能实验` |
| `/archive <id>`、`/archive list [page]`、`/archive restore <id>` | 逻辑归档、浏览归档清单与恢复；运行中会话禁止归档 | `/archive list` |
| `/agents`、`/agents show <id>`、`/agents cancel <id>`、`/agents collect <id>` | 观测任务树、查看明细、取消任务、把终态通知注入来源分支（异分支拒绝） | `/agents collect a1b2` |
| `/quote`、`/quote <id\|id#record>`、`/quote --search <query>`、`/quote --list [--remove n]` | 引用其它会话历史：菜单选择、`会话ID#记录ID` 精确引用、项目桶内检索、查看并删除本轮已挂载引用；草稿在下一条输入发送时冻结注入 | `/quote --search 并发调度` |
| `/delegate <任务> [--role <角色>] [--model <id>] [--name <名称>] [--worktree [--branch <分支名>]]` | 用户级派发 detached 委派会话（`--worktree` 分配受管独立工作树以解除主目录写租约串行限制，派发前自动回收过期委派），终态保留可续聊 | `/delegate 整理 docs/ 链接 --worktree --branch wt/docs` |
| `/btw <问题>` | 不中断主任务、不污染主历史的单轮无工具旁路问询（复用父会话 Prompt Cache） | `/btw 这个接口的超时时间是多少？` |
| `/advisor [--model <id>] [--external <harness>] [--keep] <问题>` | 拉起强制只读顾问模型提供异构视角二意见（默认优先选异构厂商，`--keep` 保留可续聊委派） | `/advisor --keep 审阅这套脱敏架构` |
| `/handoff [--model <id>] [--external <harness>] [--worktree[=<branch>]] [说明]` | 将当前会话浓缩为 8 段自包含交接简报并派发到全新独立会话（原会话保留） | `/handoff --worktree 接力完成集成测试` |
| `/review [--reviewer <id>] [--scope uncommitted\|commit:<sha>\|advisory] [--rounds <1-3>] [任务说明]` | 由通过无工具隔离门禁的审查者（默认 `claude-code`）在隔离环境中对未提交变更、指定提交或最近一条助手回复发起结构化代码审查；默认范围 `uncommitted`、默认 1 轮，不自动回传修复（`--auto-fix` 会被拒绝并提示），`Ctrl+C` 取消 | `/review --scope commit:a1b2c3d --rounds 2` |
| `/balance [--refresh]` | 查询当前活跃模型所属厂商的剩余账户余额（支持 DeepSeek / Moonshot / OpenRouter，5 分钟缓存） | `/balance --refresh` |
| `/delegations [list\|prune\|show <id>\|open <id>\|cancel <id>\|delete <id>]` | 委派会话面板：元数据跨进程可见，按 ID 或唯一前缀操作；`prune` 清理过期或超额委派，`delete` 物理删除释放保留名额 | `/delegations open a1b2` |
| `/external ...` | 管理外部代理（`harnesses`、`harness test\|add\|enable\|disable\|remove\|reset`）并操作独立外部会话（`list`、`start <harnessId> [--worktree [--branch <name>]] [--model <id>] [--thought <level>] [--mode <mode>] <任务>`，选项可置于 `<harnessId>` 前或后、`config`、`show\|prompt\|approve\|cancel\|close\|delete`） | `/external start codex --worktree 检查测试` |
| `/checkpoints [list\|diff [n]\|restore <n> [--force]]` | 查看本会话 Shadow Git 轮次检查点、审阅真实文件 Diff 或按归因路径回滚磁盘文件（不动用户原有未跟踪文件） | `/checkpoints restore 1` |
| `/worktrees [list\|create [name] [--branch <branch>] [--base <ref>]\|status <id>\|diff <id>\|merge <id> [--commit <msg>]\|remove <id> [--force]\|prune]` | 管理当前仓库受管 Git Worktree：本地切出、双向回链状态核查、差异审阅、冲突隔离合并回主分支与安全清理 | `/worktrees merge a3f9` |
| `/watches [cancel <watchId>]` | 查看当前会话的外部条件监视（文件变化 / 端口就绪 / 后台进程退出 `process_exit`）或取消其中一条 | `/watches cancel w1` |
| `/evidence` | 只读汇总当前会话证据（文件变更行数、跨会话引用、MCP 调用统计、委派会话状态） | `/evidence` |
| `/todos` | 查看当前活动分支最近一次成功写入的会话任务清单（完成度与四态分组） | `/todos` |
| `/rename <title>` | 修改当前会话标题 | `/rename 上下文设计` |
| `/context` | 查看 8 维 Token 构成、最大工具 Schema 归因、保护范围、预算、剪裁与分币种费用账本 | `/context` |
| `/compact` | 空闲时手动摘要旧完整交互 | `/compact` |
| `/permissions [mode\|list\|allow\|deny\|remove\|approve-project]`、`/mode` | 查询/切换权限档位（FullAccess 显式确认）并管理 `session`/`project`/`global` 三级持久化规则与项目 SHA-256 摘要确认 | `/permissions allow run_command "pnpm test*" --project` |
| `/hooks [list\|approve-project [sha256前缀]\|enable <id>\|disable <id>]` | 查看全局与项目 `.kapibala/hooks.json` 四事件声明式钩子、批准项目摘要及启停单条钩子 | `/hooks approve-project` |
| `/status` | 打印当前会话已载入工具列表及运行状态 | `/status` |
| `/logs [count] [--level <级别>] [--domain <前缀>] [--session <id>] [--audit]` | 多维倒序检索最近 1–200 条系统运行或安全审计日志，默认 20 条 | `/logs 50 --level warn --audit` |
| `/instructions` | 查看当前加载的项目指令来源 | `/instructions` |
| `/skills [query]` | 检索已发现且已信任的技能清单（不加载正文） | `/skills pdf` |
| `/skills inspect [--json]` | 输出技能发现环境、扫描根、逐技能来源、生命周期事件与扫描诊断 | `/skills inspect --json` |
| `/skill <name> [task...]` | 按技能名加载其说明并提交任务；省略任务时直接以默认启动语运行 | `/skill pdf-review 检查这份设计` |
| `/skill import [<name>\|--all] [--from <harness>] [--project] [--force]` | 从 Claude Code / Codex / Cursor / opencode 一次性拷贝技能；候选徽标标注来源差异与冲突，边界见 [skills 说明](skills.md) | `/skill import --all --from claude-code` |
| `/plugins [name]` | 查看已挂载插件及其能力贡献；指定名字看明细 | `/plugins mcp` |
| `/mcp` | 查看已配置服务清单、连接状态与能力统计 | `/mcp` |
| `/mcp tools <server>` | 列出该服务导出的工具及只读安全标记 | `/mcp tools git-tools` |
| `/mcp reconnect <server>` | 沿用当前已解析配置安全重连（代次单调递增） | `/mcp reconnect git-tools` |
| `/mcp enable\|disable <server>` | 会话内启停该服务的工具，纯内存生效、忙碌时拦截 | `/mcp disable git-tools` |
| `/mcp add\|remove\|edit <name> ...` | 配置级增删改，直接写 `mcp.json` 事务（`--project` 需已信任项目）；参数按空白切分，含空格的值请用桌面设置页或手编配置；边界见 [MCP 说明](mcp.md) §5 | `/mcp add demo --command npx` |
| `/mcp approve\|revoke <server>` | 逐服务器启动批准：批准绑定完整配置摘要，任一字段变化后需重新批准；见 [MCP 说明](mcp.md) §6 | `/mcp approve demo` |
| `/mcp import [<name>\|--all] [--from <harness>] [--project] [--force]` | 从 Claude Desktop / Claude Code / Cursor 一次性拷贝 MCP 声明（凭据值脱敏不回显） | `/mcp import --all --from claude-code` |
| `/prompts [query]` | 检索已就绪服务的 Prompt 模板元数据（不预取正文） | `/prompts review` |
| `/prompt <server/name> [arguments-json]` | 受控获取模板并作为单条 user 消息进入任务执行流 | `/prompt git-tools/commit "topic=docs"` |
| `/help [command]` | 与注册共用命令目录、别名和参数规则 | `/help resume` |
| `/exit` 或 `/quit` | 退出交互终端（**裸输入 `exit` / `quit` 亦可，无需斜杠**） | `/exit` |

### v0.1.20 开发版 · 蜂群协作

**桌面入口**　在本地原生会话按 `Ctrl+6`（macOS 用 `⌘+6`），或选择工作台「蜂群」。调研和审查的固定分工可免费预览。自动组队和隔离开发会先请求模型生成计划，确认后才派发成员。也可从项目看板中已就绪且依赖满足的待办卡选择调研或审查。

在「成员」中可打开已交付的子会话、定位待审批项和重试任务。「消息」显示最近 32 条消息，可广播或指定收件人。「成果」可查看复核结论、组合差异、逐文件测试证据，确认后应用或撤销。可写启动须单独授权创建分支。原会话显示复核摘要，根卡任务回写看板。「历史」按每页 20 条查看归档和恢复检查点。

在同一会话分支中，用 `/swarm research` 或 `/swarm review` 预览一项调研或审查。默认由两名只读成员独立调查，最后交给一名验证者核对。也可以用带空格的竖线分隔 1 至 6 个自定义分工。只读成员可用父会话允许的 `read_file`、`glob`、`grep`，不能执行测试、写文件或继续派生。隔离开发需另行确认，见下方说明。

**只读范围**　首次派发时在用户目录创建临时文本副本，所有成员和复核者使用同一份内容。Git 根目录包含已跟踪和未忽略的未跟踪文件。跳过隐藏路径、依赖与构建目录、链接、可识别的敏感内容、二进制、非 UTF-8 及大于 1 MiB 的单文件。总文本上限 64 MiB。采集期间请避免修改项目。副本未收录的内容需要单独核对。正常结束或关闭会话时会尝试清理副本。

**中断恢复**　执行宿主重新打开时会补齐事件日志末尾缺失的字节，不会重放成员请求。原进程退出后，用 `/swarm recover` 接管，核实结果后再重试。若源文件与原摘要不符，请停止后重新规划。日志尾部与快照冲突时保留现场，不要手动清空日志。

```text
/swarm research --parallel 2 分析启动耗时 | 追踪初始化入口 | 核查索引加载
/swarm review 检查当前项目的权限边界
```

以上两条是独立示例。每个分支一次只保留一个当前计划，第二次预览会替换未启动的计划。检查分工后，复制预览给出的 `/swarm start <计划ID>` 确认。默认并发 3，可选 1 至 4，受宿主容量进一步限制。启动会消耗模型额度。会话有未结束的运行时，须先停止或等待完成。

| 命令 | 使用时机 |
| --- | --- |
| `/swarm revise <计划ID> @成员 新分工` | 更新待确认成员的说明并生成新计划 ID。保留依赖、文件范围与预算。桌面可点「修改分工」 |
| `/swarm status`、`/swarm board` | 查看当前进度、已记录用量、成员消息和复核报告。已记录用量不代表完整账单 |
| `/swarm post @worker-1 核查空结果` | 给未交付成员补充要求。消息在本次协作中可见，`@all` 公告不强制唤醒 |
| `/swarm pause`、`/swarm resume` | 暂停新派发，在途回合结算后再继续 |
| `/swarm stop` | 停止执行并取消在途成员，旧回执不能恢复任务 |
| `/swarm recover`、`/swarm retry worker-1` | 原宿主异常退出后先接管，核对失败成员后逐个重试。单项自动返工最多两次 |
| `/swarm card <卡片ID> [research 或 review]` | 从已就绪的待办卡生成只读调研或审查计划。确认后占用一张根卡名额，复核通过进入待验收，停止后回到草稿 |
| `/swarm sync` | 看板投影失败时重新同步根卡，不重复执行成员 |

**兼容性提示**　首次从看板确认启动前需结束该项目的普通在途卡片。宿主备份本地 v1 账本至同目录的 `.json.v1.backup` 文件并升级为 v2，旧宿主无法再打开该项目看板。普通聊天发起的蜂群不升级看板。会话退出后需检查中断状态，不能依赖无人值守运行。

#### 动态分工、执行预算与模板

```text
/swarm auto 核对启动性能回归
/swarm auto 修复空页 | src/query.ts | tests/query.test.ts
/swarm budget <计划ID> 800000 USD 5
/swarm template create audit {"template":"review","parallel":2,"members":[{"name":"reader","dependsOn":[]},{"name":"checker","dependsOn":["reader"]}]}
/swarm template use audit 检查缓存失效
```

- `/swarm <目标>` 默认请求规划模型。提供文件即申请隔离开发，文件清单由用户指定。自动规划先消耗额度，不计入随后设置的成员执行预算。
- 预算只可在确认前设置。金额可省略，币种支持 USD、CNY。预算更新后须使用新计划 ID。每次模型请求先按模型声明的最大用量预留，再按回执结算。无法估算所需额度、余额不足或计价不匹配时阻止请求，回执不完整时保留预留。
- `/swarm template list` 列出本地模板，`show 名称` 查看，`edit 名称 JSON` 替换，`copy 原名 新名` 复制，`save 名称` 从已复核运行提取结构。成员可选填 `agent` 指向项目可用的子代理。每次使用重新核验角色和权限，不复制目标、消息、文件或授权。
- `/swarm history [页码]` 查看归档，`/swarm history <运行ID>` 查看指定记录。移动端和远程桌面只显示已附着会话的简要进度，旧宿主不显示。

#### 隔离开发与组合复核

```text
/swarm parallel --parallel 2 增加分页 | src/query.ts :: 修复末页判定 | tests/query.test.ts :: 覆盖空页
/swarm start <计划ID> --create-branches
/swarm status
/swarm diff
```

- 仅在受信任的 Git 主仓使用。列出 1 至 3 项分工，每人一个不同的已跟踪 UTF-8 文本文件，单文件最大 512 KiB。目标须无暂存或未暂存改动，拒绝链接、隐藏路径和敏感文件。带 `.worktreeinclude` 的仓库暂不支持。成员看不到主目录内未提交的改动。
- **确认前请检查基线和文件分工**。普通 `start` 无法启动可写计划。`--create-branches` 授权本次运行在每次执行、重试、返工及复核时分别创建并保留本地分支和受管工作树。默认两人一次复核会创建三个工作树。可用 `/worktrees` 查看，停止或失败后也请检查保留的副本。
- 写者只能用 `edit_file` 修改本人目标，仍受父会话权限和工具审批约束。复核者只读。组合补丁上限 48,000 字节，内容超限、文件越界、基线或产物变动都会阻止使用原结果。使用 `/swarm board` 查看失败原因。
- `/swarm diff` 在静态复核通过后重新检查并按成员和文件显示组合变更。预览不会修改主目录。测试需要明确选择。宿主不会自动提交、合并或推送。

#### 组合测试

在 `/swarm diff` 中复制运行 ID 和组合摘要，选择下列一条命令。文件路径相对于组合工作树根，使用正斜杠，不加 `./` 前缀。

```text
/swarm verify <运行ID> <组合摘要> node tests/query.test.mjs
/swarm verify <运行ID> <组合摘要> vitest --repair tests/query.test.ts tests/page.test.ts
```

- 该命令会执行项目中的代码。工作树仅隔离文件，执行仍取决于当前宿主的命令权限、审批和沙箱。宿主在组合副本内前台运行 `node --test --test-reporter=tap` 或 `pnpm exec vitest run --reporter=json`，超时为 120 秒。接受 1 至 12 个不同的 JS 或 TS 文件，逐个执行，首个未通过即停止，不能传任意 Shell 参数。依赖须已可用，不会自动安装。
- 可选 `--repair` 允许测试失败后交给验证者定位责任成员、退回修复、重新组合并按原清单复测，最多两轮。拒绝执行、超时和证据不完整不能放行。暂停或重启后须重新授权。
- 静态复核后可以自行决定是否运行测试。一旦发起，当前运行绑定所选命令。非零退出、拒绝、超时、跳过、零用例、报告截断或组合变动均不能放行。测试产生的额外未忽略文件也可能使组合失效。重试时先重新预览，再执行同一命令。
- `/swarm status` 显示最近一次命令、耗时、退出码、测试统计与输出摘要。通过后仍需重新执行 `/swarm diff` 核对变更，再由用户确认应用。

#### 应用与撤销

核实组合 Diff 和未测试项后，复制预览末尾带运行 ID 和完整摘要的命令。一次确认仅对该次运行的组合生效。

```text
/swarm diff
/swarm apply <运行ID> <组合摘要>
/swarm status
/swarm undo <运行ID> <组合摘要>
```

- 应用前会复查主仓分支、提交、目标文件、暂存状态、成员副本与组合摘要。工作区正在使用、权限收紧或变更过期时会停止。
- 本地检查点保留目标文件的原文，位于用户目录 `.kapibala/swarm/<会话目录>/<检查点ID>/`。应用按文件逐个替换。中途失败时尝试恢复已写文件，遇到第三方修改会保留现场。通过 `/swarm status` 查看检查点 ID 和恢复命令。
- 同一分支可以恢复历史检查点。先结束进行中的执行，再用原运行 ID 和原摘要撤销。目标已被重新编辑或暂存时不会覆盖。进程中断后可再次执行同一条撤销命令。检查点和工作树会保留，请注意磁盘和源码保密要求。

### v0.1.15 协作流与余额命令说明

- **`/btw <问题>`**：在当前会话上下文前缀上发起单轮无工具提问，不打断运行中的任务、不写入主会话历史，完整复用父会话模型与 `Prompt Cache`。详见 [多 Agent 协作流](collaboration.md)。
- **`/advisor`**：只读顾问模式，默认优先挑选与主模型不同厂商族的可用模型；`--keep` 保留为可续聊委派会话，`--external <harness>` 转交外部代理。详见 [多 Agent 协作流](collaboration.md)。
- **`/handoff`**：把当前会话浓缩为 8 段交接简报并派发到全新独立会话；`--worktree[=<branch>]` / `--branch <branch>` 使用隔离工作树，无可用模型时自动降级本地确定性模板。详见 [多 Agent 协作流](collaboration.md)。
- **`/history import`**：只读扫描本机 `~/.claude/projects` 与 `~/.codex/sessions`，一次性导入为原生会话副本，不修改源文件、不双向同步。详见 [多 Agent 协作流](collaboration.md)。
- **`/balance [--refresh]`**：只读查询当前模型所属厂商余额（DeepSeek / Moonshot / OpenRouter，5 分钟内存缓存；其它厂商显式提示不支持）。详见 [额度池与视觉桥](credential-pools.md)。

> 隐私脱敏、多账号额度池、视觉桥与飞书 / Slack 通道均通过 `~/.kapibala/` 配置或桌面设置中心管理，不在终端内提供对应斜杠命令；详见 [隐私脱敏](privacy-redaction.md)、[额度池与视觉桥](credential-pools.md) 与 [外部通道](channels.md)。

### v0.1.16 受限隔离代码审查与引用边界

- **`/review`**：只允许选择已启用且通过无工具隔离门禁的审查者（当前仅 `claude-cli` 传输的预设），执行前先做一次受限隔离预检，未通过直接报错，不静默换用同名原生模型。审查包由 Shadow Git 快照的净差异与侧挂对象库中的源码上下文组成，审查者进程在独占空目录中运行且没有任何工具；任何工具请求都会让该轮以 `sandbox_violation` 结束且不计入有效轮次。命令输出 `runId`、状态、结论、问题数与阻塞数，并列出至多 10 条问题；完整报告落盘在 `~/.kapibala/collaborations/`。`--rounds` 设定轮数上限，但 CLI 固定不自动回传修复，只有自动回传开启时状态机才会进入下一轮，因此一次调用实际只完成首轮审查；多轮迭代修复请在桌面端进行。详见 [多 Agent 协作流](collaboration.md)。
- **跨项目引用**：跨项目会话与文件引用（`@` 综合补全、拖拽文件、`@path#L10-L25` 行段胶囊）本版仅在桌面端提供；终端内 `/quote` 仍限于同一项目桶，`run/start`、`external/prompt` 等本地 wire 发送方法暂不接受跨项目引用或审查意图。
- **外部会话重命名**：仅通过本地宿主 RPC `external/rename` 提供，终端内暂无对应斜杠命令。

### 快捷键规范 (Claude Code 风格状态机)

- **`Ctrl + C`（模型回答生成中）**：单次按下立即中止当前回答，等候模型、工具、摘要及存储清理，事务闭合落盘后才能切换；
- **`Ctrl + C`（输入框有内容时）**：单次按下立即**清空当前输入行**并重绘提示符；
- **`Ctrl + C`（输入框为空时）**：第 1 次提示 `(再按一次 Ctrl+C 退出程序)`，**1.5 秒内连按 2 次安全退出**；
- **`Ctrl + D`**：随时在空行触发 EOF 退出。

## 本地宿主（daemon / connect / serve）

在本仓库构建后，可使用 `kpbl daemon start` 启动本地宿主，`kpbl connect --workspace /absolute/project` 进入连接模式，`kpbl daemon stop` 等待清理并停止。非交互问答使用 `kpbl connect --workspace /absolute/project -p "解释项目结构"`；父进程托管使用 `kpbl serve --stdio`。

默认 CLI 行为保持不变；能力范围与预算见 [本地宿主说明](local-host.md)，当前协议契约与迁移边界见 [本地宿主协议 2](local-protocol.md)、[v0.1.4 迁移说明](migration/v0.1.4.md)、[v0.1.5 迁移说明](migration/v0.1.5.md)、[v0.1.6 迁移说明](migration/v0.1.6.md)、[v0.1.7 迁移说明](migration/v0.1.7.md) 及 [SDK 兼容性说明](sdk-compatibility.md)。
