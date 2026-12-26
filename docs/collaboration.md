# 多 Agent 协作流与外部历史导入

`v0.1.15` 在内置引擎与会话生命周期之上增加了一组不改写主历史的协作能力：旁路问询 `/btw`、只读顾问 `/advisor`、结构化交接 `/handoff`，以及本机 Claude Code / Codex 历史的一次性只读导入。命令均可在交互终端 `kpbl` 使用，桌面端对应入口位于会话顶栏与设置中心。

`v0.1.16` 在此基础上增加受限隔离代码审查与跨项目引用，见下文对应两节；本版已核实的已知问题集中登记在 [设计 027 §8](design/027-v0.1.16-version-design.md#8-实施状态核对2026-12-26)。

## `/btw <问题>`：旁路单轮问询

在不打断当前任务、不污染主会话历史 JSONL 的前提下，向当前模型发起一次无工具的单轮提问。

- **隔离方式**：临时复制父会话历史前缀并追加旁路提问，不改写主会话状态；主会话仍在进行的流式生成不受影响。
- **无工具约束**：请求显式传入 `tools: []`，并附带 `<side-question-reminder>` 系统提示，禁止模型承诺读文件、改文件或执行命令。
- **复用 Prompt Cache**：沿用父会话模型、系统提示与思考配置，不额外改写历史前缀；回答只用于本轮展示，不落盘。
- **当前模型输出**：结果兼容流式 `text_delta` 与终态 `finalContent`，拍平全部 `text` 块；模型仅输出思考内容时给出明确的"无可见文本"提示。

桌面端入口：会话顶栏右侧的 `/btw` 按钮打开 `SideAskPopover`，仅对本地会话（非 `external:` 会话）可用。

```text
/btw 这个接口的超时时间是多少？
```

## `/advisor`：只读异构顾问

拉起一个仅提供分析与审查意见的顾问模型，默认优先选择与当前主模型不同厂商的可用模型，提供异构视角二意见。

```text
/advisor 审阅这套脱敏架构的 Fail-Closed 边界
/advisor --model claude-opus-5 评估迁移风险
/advisor --keep 帮我评审输入法组合态处理
/advisor --external codex 给出独立评审意见
```

| 选项 | 说明 |
|---|---|
| `--model <id>` | 显式指定顾问模型；找不到该模型时直接报错，不静默回退 |
| `--keep` | 把顾问意见保留为可续聊的委派会话 |
| `--external <harness>` | 直接交给指定外部代理执行 |

默认选择规则：在当前设置中挑选「已配置可用密钥、未停用、且与主模型不同厂商族」的 Profile；没有异构厂商可用时才回退当前主模型。无论走单次补全还是委派会话，请求都会追加只读约束尾注（严禁编辑、创建、删除文件或执行变更性命令）。`--keep` 与 `--external` 会改变会话状态，可能产生新的委派或外部会话。

## `/handoff`：结构化交接

把当前会话浓缩为 8 段自包含交接简报，并派发到一个全新独立会话；原会话及其历史保留不动。

简报固定包含以下 8 个章节：

1. `Task`
2. `Context`
3. `Relevant files`
4. `Current state`
5. `What was tried`
6. `Decisions`
7. `Acceptance criteria`
8. `Constraints`

若当前没有可用模型生成简报，会退化为确定性的本地模板摘要（`usedFallback`），保证交接流程不中断。

```text
/handoff 接力完成集成测试与文档校对
/handoff --worktree 在隔离工作树中完成后续修复
/handoff --worktree=feat/docs --branch feat/docs 接力文档补充
/handoff --external codex --model gpt-6-astra 继续实现
```

| 选项 | 说明 |
|---|---|
| `--model <id>` | 指定生成简报使用的模型 |
| `--external <harness>` | 将交接任务派发给指定外部代理 |
| `--worktree[=<branch>]` | 为接管会话创建受管独立工作树，可同时指定分支名 |
| `--branch <branch>` | 指定分支并隐含开启 `--worktree` |
| `[补充说明]` | 其余文本作为附加交接说明合并进简报 |

## `/history import`：外部 CLI 历史导入

按需只读扫描本机 Claude Code 与 Codex 的历史 JSONL，把选中的会话一次性复制为当前项目下的全新 Kapibala 原生会话，并写入溯源元数据。

```text
/history import
/history import --source claude
/history import --source codex --id <externalId>
```

- **扫描位置**：Claude Code 为 `~/.claude/projects/**/*.jsonl`，Codex 为 `~/.codex/sessions/**/*.jsonl`。
- **只读且不回流**：只读取源文件，不修改、不删除、不做双向同步；导入后与源 CLI 无关联。
- **安全边界**：拒绝符号链接目录与文件、限制递归深度 12 层、单文件上限 20 MiB、单次扫描总量上限 64 MiB、最多 200 个会话候选。
- **内容映射**：仅提取 user / assistant 的可见文本，工具调用折叠为 `[工具调用: <名称>]` 占位，不搬运签名块或二进制块；解析失败的行计入 `skippedLines` 并在结果中返回。
- **耗时字段**：导入完成后返回 `conversationId`、`importedMessages` 与 `skippedLines`，导入的会话按普通历史会话使用。

桌面端入口：**设置 → 归档** 中的「导入本机 Claude Code / Codex 历史会话」区块，点击「只读扫描本机历史」预览候选后逐条「导入」；导入前需先选中工作区。

## 受限隔离代码审查（v0.1.16）

由外部审查者在不接触任何工具的前提下，对主会话或外部代理刚完成的改动做结构化审查，最多三轮，结果回到原会话时间线与右侧 Diff。入口有两个：桌面输入框 `@<审查者>` 与终端 `/review`。

**审查者资格与隔离**。只有标记为可承担受限审查（`restrictedReview`）且已启用的外部代理才能被选为审查者，当前仅 `claude-cli` 传输的预设可能通过；未启用、未安装或未登录的代理不可选，绝不静默换用同名原生模型。审查进程在独占的空临时目录中启动，固定附带 `--tools ""`、`--strict-mcp-config`、`--setting-sources`（先取空，仅在登录态依赖用户级配置时回退 `user`）、`--settings '{"disableAllHooks":true}'`、`--disable-slash-commands` 与 `--no-session-persistence`；宿主协议层一旦收到 `can_use_tool`、Hook 回调或任何工具调用块，立即回 `deny`、终止子进程并把该轮标记为 `sandbox_violation`，不挂起审批、不计入有效轮次。机器上存在企业托管 MCP 配置时 `--strict-mcp-config` 会被 Claude CLI 拒绝：终端 `/review` 在预检阶段报错，桌面端则在该轮以 `review_failed` 结束。真实 CLI 验真记录见 [M0 实测](verification/v0.1.16-runtime-sandbox-spike.md)。

**审查包**。主轮取得排他锁后、首个写操作前由 `CheckpointService` 捕获基线 `B`，轮结束捕获快照 `S1`，第 `i` 轮修复后捕获 `Si`；`git diff B Si` 只包含本轮在用户预存脏改动之上的净增删改。审查包由 `B → Si` 累计 Diff、`Si-1 → Si` 本轮增量、从侧挂对象库 `git cat-file` 读取的源码上下文（不读实时磁盘，防漂移）、任务摘要、检查结果与上一轮未结问题组成，全程脱敏；未跟踪预算跳过的文件、二进制、LFS 指针、子模块与超预算截断记入 `coverageGaps`，超预算时覆盖标记为 `partial`。

**轮次与状态机**。一轮等于一次有效结构化审查，上限 3 审 2 修，第 3 轮固定为终审；每轮使用全新上下文，只输入当前审查包与上一轮问题状态表。仅当结论为 `approved`、无未决阻塞项且覆盖完整时提前结案。报告优先按严格 JSON 解析，外包 Markdown 围栏时按平衡花括号提取后二次校验；解析失败、输出截断、超时或沙箱违规不消耗轮次，停在 `report_invalid` / `review_failed`，供查看脱敏原文后重试或终止。问题按 `(规范化路径, 类别, 证据指纹)` 跨轮追踪，主 Agent 只能声明已修、拒绝或暂缓，唯有下一轮独立复核才翻转为 `verified`；阻塞项分歧交用户裁决。运行记录与每阶段 `intent` / `outcome` 账本落盘在 `~/.kapibala/collaborations/`，重启后未决动作一律转入 `awaiting_confirmation`，不自动重放修复；`B` 与各轮 `Si` 另锚定到侧挂仓引用 `refs/kpbl/collaborations/<runId>/round-<i>`，避免被检查点清理回收。

**回传修复**。`antigravity` 等不可程序化派发的代理固定人工回传；原生会话需显式开启「自动回传修复」才会自动续轮，最多两次。用户阅读报告期间若工作区又有改动，回传时提供两个出口：基于最新文件回传选定问题，或对最新改动重审一轮。桌面端时间线挂载可展开的审查轮次卡片，右侧「变更」标签在对应代码行下方渲染行内问题卡，可「采纳回传」（可补充说明并转为 Diff 批注）或「驳回」。轮数用尽且仍有未决问题的运行显示「仍有未决问题」徽标，不会显示为审查通过；审查启动失败（例如缺少轮前基线快照）时，卡片以「审查异常」呈现并写明原因，该记录随会话持久化，重开会话后仍可查看。

**终端 `/review`**：`/review [--reviewer <id>] [--scope uncommitted|commit:<sha>|advisory] [--rounds <1-3>] [任务说明]`，默认审查者 `claude-code`、默认范围 `uncommitted`、默认 1 轮，固定不自动回传修复（`--auto-fix` 会被拒绝），因此一次调用只完成首轮。

**本版已知问题**：默认范围「本轮改动」的轮后审查在桌面端不会启动（原生与外部代理会话皆然；现以「审查异常」卡片写明原因）；桌面端「指定提交」范围同样启动失败，「未提交变更」范围可以启动但快照库落在项目自身的 `.kapibala/checkpoints/` 目录下，「方案评审」送审的是本轮用户输入而不是模型回复；「立即委派」不委派。详见 [设计 027 §8](design/027-v0.1.16-version-design.md#8-实施状态核对2026-12-26)。

## 跨项目引用（v0.1.16）

把其它已信任项目中的历史会话、文件与代码行段，作为冻结的只读资料引入当前会话。本版仅桌面端提供完整入口（`@` 综合补全、拖拽文件、源码视图选行），终端 `/quote` 仍限于同一项目桶。

- **授权真源**：全局 `~/.kapibala/settings.json` 的 `trustedProjects` 是唯一的跨项目授权边界；每次检索与发送前都用 `fs.realpathSync.native` 复核目录仍存在且物理身份未变，已归档会话与失信路径被排除。协议与日志只使用不透明 `sourceProjectKey`（项目根规范路径的 SHA-256），不携带绝对路径；远程（Relay）连接维持单工作区隔离，不开放跨项目能力。
- **两阶段检索与最小披露**：空查询只列出当前项目最近会话；输入关键词后才检索全部已信任项目，当前项目及其子目录置顶。跨项目候选只显示标题与项目名，用户选定后才读取内容片段。
- **冻结快照**：选定会话即固化 `{ sourceProjectKey, sessionId, branchId, untilRecordId }`，重试、排队与压缩重放都不跟随源分支后续消息漂移；内容沿用既有引用预算与脱敏。
- **文件与行段**：`{ sourceProjectKey, relativePath, startLine?, endLine? }` 由宿主校验——拒绝绝对路径、`..`、`.git`、越界符号链接与非普通文件，单文件上限 1 MiB、默认 200 行，每轮最多 8 个文件引用，并受单轮引用预算约束（外部代理路径下与会话引用共享总额，超限抛 `REFERENCE_BUDGET_EXCEEDED`）；通过后封装为带非指令声明的 `<file-reference>` 块。
- **双项目联合脱敏**：装配时合并源项目与当前项目双方的已知敏感凭证，再叠加通用脱敏规则；发送前复核两个项目的信任态，撤权或文件、分支失效时阻止发送并完整保留草稿与胶囊。
- **外部代理会话**：引用由宿主在运行锁内注入发往 CLI 的提示词，时间线只记录原始提问与胶囊徽标，不把引用正文刷进聊天屏。

本版已知问题（跨项目文件胶囊定位到当前项目、原生会话消息气泡显示完整文件引用正文等）见 [设计 027 §8](design/027-v0.1.16-version-design.md#8-实施状态核对2026-12-26)。

## 日志与审计

协作流动作写入 `host.collaboration` 日志域，审计事件包括 `collaboration.side_ask`、`collaboration.advisor_started`、`collaboration.handoff_created` 与 `external.history_imported`；字段仅记录模型 ID、协作类型、导入/跳过条数等白名单信息，不记录完整对话正文与密钥。

`v0.1.16` 起，受限审查写入 `collaboration.review_started`、`collaboration.round_completed`、`collaboration.fix_dispatched`、`collaboration.sandbox_violation` 与 `collaboration.cancelled`，跨项目读取写入 `reference.cross_project_read`，外部会话重命名写入 `external.session_renamed`（不含标题）；字段仅含协作类型、步骤、状态、问题数与耗时等标量，不含补丁或文件正文。
