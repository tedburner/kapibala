# 多 Agent 协作流与外部历史导入

`v0.1.15` 在内置引擎与会话生命周期之上增加了一组不改写主历史的协作能力：旁路问询 `/btw`、只读顾问 `/advisor`、结构化交接 `/handoff`，以及本机 Claude Code / Codex 历史的一次性只读导入。命令均可在交互终端 `kpbl` 使用，桌面端对应入口位于会话顶栏与设置中心。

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

## 日志与审计

协作流动作写入 `host.collaboration` 日志域，审计事件包括 `collaboration.side_ask`、`collaboration.advisor_started`、`collaboration.handoff_created` 与 `external.history_imported`；字段仅记录模型 ID、协作类型、导入/跳过条数等白名单信息，不记录完整对话正文与密钥。
