# Kapibala SDK 兼容性盘点

## v0.2.0 后台只读执行

Core 的 `SessionOptions` 和 CLI Host 的 `ManagedSessionOptions` 追加可选字段 `nonInteractiveReadOnly?: boolean`。省略时沿用既有行为，原调用方无需迁移。开启后限定会话的工具可见性与执行权限，宿主同时关闭执行类扩展。该约束贯穿会话生命周期，切换模式不会解除。显式选择 Plan 的 Cron 由宿主自动开启此约束。交互式 Plan 仍需交互来源。

会话管理器与目录选项追加可选 `botId`，创建参数、Header 与会话索引追加可选 `botMeta`。普通调用方不传这些字段，继续使用原目录和 v1/v2 索引。助手调用方必须显式指定相同的桶与身份，私有 sidecar 使用版本 3，不能与自定义扫描目录混用。

日志域追加 `host.bots` 和 `host.bots.trigger`。穷举匹配 `LogDomain` 的下游需补齐两个分支，允许写入的字段见 Core 的 `bot-fields.ts`。

### 看板与 CLI

`BoardCard` 追加可选的负责人、执行方式、收件箱来源、绑定状态和共享来源。`Board.imported` 标识导入板。`BoardScheduler.updateCard` 将原有参数命名为 `BoardCardPatch`，普通卡可改字段保持不变。旧执行器拒绝带新绑定的卡片，不能退回默认代理。CLI 新增 `/bots`，命令上下文须显式提供本机运行时。

`BoardsLedgerFile.version` 扩为 `1 | 2 | 3`。穷举版本的读取器需要处理 v3，未实现时应拒绝写入。首次保存新绑定前需先结束旧派发，宿主会保留同目录的 `.v1.backup` 或 `.v2.backup`。旧版无法读取升级后的账本。备份只包含升级前的数据，直接恢复会丢失后续修改。共享文件只输出公开归属，导入后需要本机重新绑定 Bot。

## v0.0.10 稳定整合版

本版（v0.0.10，稳定整合版）对已发布公共面做了 9 处改动，涉及类型/接口种类、导入、并发默认值、客户端运行时结果形状与 runner 装配，**不能合称"完全兼容"**。逐条影响与迁移方式见下表，详细迁移动作见 [v0.0.10 迁移说明](migration/v0.0.10.md)，实测证据见 [验收记录](verification/v0.0.10.md)。

| 变化 | 影响 | 迁移方式 |
|---|---|---|
| `SessionConfig` 至少提供一个根字段，`interface` 改为联合 `type` | 缺少两字段的调用、接口继承/合并用法需要调整；`rootDir`-only 保持有效 | 优先 `workspaceRoot`；兼容 `rootDir`；扩展配置改用交集或 `SessionOptions` |
| 删除 `sharedWorkspaceLeaseCoordinator` 导出 | 导入旧单例的 SDK 代码需要调整 | 显式创建 `WorkspaceLeaseCoordinator` 并注入需要共享的会话 |
| 缺省协调器改为会话独占 | 独立 SDK 会话不再暗含全局串行关系 | 同一业务宿主持有并注入共享实例，见第 5 节 |
| `LocalClient.call()` 结果具体化 | 依赖宽泛结果进行不安全索引的调用可能需收窄类型 | 使用方法结果类型；cursor 快照按分块结果处理 |
| 显式 cursor 从误重组分支改为原始续块返回 | 运行时返回形状/失败路径变化，不能仅称为类型收窄 | 读取正文用无 cursor 调用；手动分页处理 chunk/cursor |
| attach 中途取消、重组或缓冲回放失败明确拒绝并关闭整个连接 | 同一连接的其他控制会话也会断线收口；不再允许异步 `close` 后仍返回快照 | 新建连接后按需重新 attach，不重发写任务；独立控制需求使用独立连接 |
| `SpawnContext` 必须携带协调器，runner 接收第三个运行上下文；CLI runner 工厂协调器必填 | 自定义 `prepareSpawn`/runner 装配及 CLI 工厂调用需更新 | 注入父 Session 实际实例，消费 runner 上下文，不序列化该实例 |
| `LocalTransport` 增加必填 `setLimits(limits: TransportLimits): void` | 自定义传输实现需支持握手后收紧帧与发送队列预算 | 导入公开 `TransportLimits`，修改实现；缺少能力时连接失败，不静默使用默认值 |
| 清理异常改用类型化 code | 部分原先退化为 `INTERNAL_ERROR` 的清理失败会细化到既有 `SESSION_CLEANUP_FAILED` | 调用方按既有业务码处理可重试关闭，不将取消请求失败理解为任务已停止 |

0.x 编号政策不是上述差异的免责理由：本版把每一处都作为公开差异登记，删除审查不因把符号改标为"内部"而绕过。

## v0.1.0 阶段 A 增量（已随 v0.1.0 发布）

以下变更建立在已发布 v0.0.10 之上；上文的 9 项描述保留为 v0.0.10 的历史迁移记录。当前声明快照和 migration.json 已包含本阶段，旧基线仍为固定 v0.0.9 tarball，不重建或覆盖旧证据。

| 新增或变化 | 调用边界与迁移 |
|---|---|
| CLI `@kiturone/kapibala-cli/host` 独立 ESM 与声明 | Node 20+ 可装配受管会话、订阅展示与修改配置；导入无启动副作用。Renderer 继续只依赖 `/view-model`，不能把 Node 服务直接暴露为 IPC |
| 受管装配的显式 `homeDirectory` 贯通 | 用户指令、日志、审计恢复与子代理会话现在统一落在传入的 home；旧 wire 适配器这些路径按 Core 默认回退真实 home。指令读取、AgentRuntime 与子代理能力并非本次新增，变化仅在自定义 homeDir 不再被这些路径忽略。wire 1.0 DTO 形状不变；依赖旧回退行为的自定义宿主必须显式传入 home |
| `SessionManagerOptions.projectRootMode`；`resolveSessionProject(cwd, mode)` | 默认 `git` 保留原桶；`exact` 固定 native realpath 根，共享宿主使用此模式。不迁移已有会话 |
| `HistoryReadOptions`、Manager 的 `maxReadBytes` 与 Store 的可选读取参数 | 不传保持原读取行为；预算为正安全整数；打开、元数据重建、旧历史导入、v1 升级和显式重载均限额。超限使用 `HISTORY_READ_LIMIT`，不是坏尾恢复 |
| `SessionMetadata.unavailableReason` | 超限条目可保留身份并显示不可打开；调用方不能把它当作空历史，或自动新建会话替代 |
| `PresentationStore.subscribeEvents` 与公共脱敏投影 | 每个被接受事件有序交付，原 `subscribe` 的合并通知不变；原始历史不因展示打码而重写 |
| `mutateGlobalSettings` 与 CLI 全部生产配置写入口 | 锁内重读和字段修改；竞争为 `SETTINGS_BUSY`，遗留锁仅人工核验。交互/网络不在锁内，损坏配置中止保存 |

新互斥仅覆盖采用该事务的新 CLI 和后续桌面版本；旧 CLI、外部编辑器及网络文件系统不受该锁约束。不要同时用旧 CLI 修改配置。已打开会话下次 run 刷新模型配置与凭证，保留当前 Profile ID 和角色；全局默认仅影响新建/重新打开的运行时会话。

验证过程与实际限制见 [阶段 A 验收记录](verification/v0.1.0-stage-a.md)。未完成 Node 20、Windows 或桌面签名包的人工证据不能由本机检查替代。

## v0.1.0 阶段 C 增量（已随 v0.1.0 发布）

CLI `/host` 新增导出类型 `ManagedInspection`；`ManagedHostSession` 新增 `inspection()` 和 `subscribeInspection()`，供 Node 宿主只读观察已知状态、Skill/MCP 诊断与直接子任务摘要。文本与条目限额、脱敏，不启动 MCP、不收集结果；原有 wire 1.0 形状和版本不变。自定义实现该新宿主接口的适配器需补齐这两个方法；现役 Core/CLI 调用方式不变。`status().runUsage` 只在所有已完成请求明确给出 usage 时提供，未知不再借默认 metrics 零伪装为实际用量。详见[阶段 C 验收](verification/v0.1.0-stage-c.md)。

本阶段另新增声明模块 `@kiturone/kapibala-cli` 的 `ui/runtime-errors.d.ts`（`describeRuntimeError`）：宿主侧把 core 运行时固定抛出的已知错误文案（如工具等待用户操作导致的暂停）映射为面向用户的可行动提示，未知错误回退脱敏原文；纯增补，不改变既有符号、wire 形状与错误码语义。桌面端同步补齐审批可达性：审批请求到达即自动弹出审批面板，`approval.closed` 通知带 `reason`（`resolved`/`timeout`/`aborted`），审批超时自动拒绝时前端给出明确中文诊断，不再让用户面对无入口的 `PERMISSION_DENIED` 死锁。

## v0.1.0 会话管理增量（已随 v0.1.0 发布）

桌面侧栏的行内操作带出五处公共面变化：Core 的 `SessionManager` 新增 `renameSession(id, title)`、`pinSession(id, pinned)`、`deleteSession(id)`（均自行取锁并在完成后释放），`SessionMetadata` 新增 `pinned`，`SessionRecordType` 增加 `pin_state`，`SessionStore` 新增 `setPinnedState(pinned)`，CLI `/host` 的 `ManagedHostSession` 新增必填成员 `rename(title)` 与 `setPinned(pinned)`，供宿主对已打开句柄原地写入。

`deleteSession` 是不可逆的物理删除（正文 + sidecar），只拒绝本进程持句柄或其它进程持锁的会话，不提供回收站；`pinSession` 只影响 `list()` 的分组次序，不写活动时间。自定义实现 `ManagedHostSession` 的适配器必须补齐新增的两个方法，否则 TypeScript 编译失败；wire 1.0 形状与版本不变，桌面 RPC 契约属客户端内部面，不构成对外承诺。

## 桌面命令系统与资源面板增量（已随 v0.1.0 发布）

> 本节撰写时标记为未发布；桌面命令宿主实际随 v0.1.0 进入发布集，现更正为已发布。以下内容不变。

CLI `/host` 新增导出类型 `LoadedSettings`（`settings`/`sourcePath`/`pendingProject`）：此前该类型仅经 internal 门面提供给仓库内宿主，桌面 agent-host 需要在公共面拿到它与 `loadSettings` 配对使用；纯类型增补，不改变任何函数签名。同批 `ManagedHostSession` 的声明文本随新增 `session` 字段（同进程宿主构造命令上下文专用，禁止跨进程传输）与接口注释修订刷新，成员集合相对上一条记录不变的部分按原样登记。`@kiturone/kapibala-cli` 新增 `./commands` 子路径与声明模块 `commands/assemble.d.ts`、`commands/index.d.ts`（命令目录与装配面，桌面 agent-host 经它接入同一命令系统）。wire 1.0 形状与版本不变。

## v0.1.3 增量（已随 v0.1.3 发布）

本版公共面变化集中在引用、委派与受管结果三条线；**wire 保持 1.0**，方法白名单与契约快照未变（设计 007 的 R3.x 协议 1.1 扩展未实施）。逐条登记如下：

| 变化 | 影响 | 迁移方式 |
|---|---|---|
| `cleanupCommandResults` 更名为 `cleanupManagedResults`（Core 根导出，v0.0.2 起公开） | 旧导入在编译期失败，属破坏性改名 | 改用新名；参数 `(directory, now?)` 与清理语义不变 |
| `ManagedHostSession.configure()` 由同步返回改为 `Promise<void>` | 自定义宿主适配器必须改签名；不 await 会丢失失败 | 实现方返回 Promise，调用方 `await` |
| `ManagedHostSession` 新增 `runWithReferences(input, references, signal?)` 必填成员 | 自定义实现必须补齐，否则编译失败 | 只接收引用身份（`ReferenceSelection`），正文由宿主读取；失败零追加 |
| shell 大输出路径迁至全局受管目录 `~/.kapibala/tool-results/<项目哈希>/<会话ID>/`，`CommandResult.outputPath` 语义随之变化；裸 SDK 退回系统临时目录 | 依赖旧工作区 `.kapibala/tool-results/` 路径的脚本或宿主失效 | 一律读取 `outputPath`，不要硬编码旧目录；按 7 天保留期清理 |
| `PathSandbox.resolveSafePath(target, { mode })`；`SandboxConfig.readOnlyExemptions`；`ToolContext.managedResultsDir` / `ExecutorOptions.managedResultsDir` | 缺省 `mode: 'write'` 行为不变；仅 `read` 允许只读豁免根 | 需要读本会话结果桶的宿主显式开启；`write` 永不豁免 |
| `PermissionRequest.shellSafety`（Auto 模式命令分级）、`SessionStore.setModeState()`、`SessionRecordType` 新增 `mode_state` | Auto 模式对分级 `safe` 的只读 shell 命令自动放行，会话级批准缓存改变审批时机 | 审批策略由宿主/用户显式配置；显式规则仍优先于分级默认值 |
| `ModelProfile.vendorName` / `disabled`、`ProviderMeta.custom`、`CUSTOM_VENDOR_KEY_PREFIX`、`listProviderMetas()` | 纯新增可选字段与导出，类型兼容 | 无迁移动作；停用模型自动迁移默认模型与场景路由引用 |
| 委派与引用新类型：`DelegationHeader`、`DelegationErrorCode`、`SendAgentParams`、`SendAgentReceipt`、`SubagentSessionResumer`、`RestoredDelegationRequest`、`createSendAgentTool`、`formatDelegationTitle`、`SessionReferenceReader`、`ReferenceContentSource`、`ReferenceSelection`、`ReferenceErrorCode`、`MAX_REFERENCE_*` 等 | 纯新增 | 无迁移动作；`SpawnAgentParams.mode` 缺省 `ephemeral`，与旧行为一致 |
| `SessionManager.create({ delegation? })`、`SessionMetadata.mode` / `delegation`、`SessionHeader.delegation`、`AgentTaskRecord` 委派字段、`AgentSession.getLeaseCoordinator()`、`isSessionMode()` | 新增可选面与只读访问器 | 无迁移动作；不使用委派时行为不变 |
| `ViewTool.displayName` | 显示名由宿主统一解析下发，只影响 UI | 自定义渲染可直接使用；不得用于权限判定或落盘 |

## v0.1.4 增量（已发布，2026-11-24）

本版把本地 wire 从 `{major, minor}` 区间协商改为整数代际 `protocolVersion = 2` + 能力集合，属**破坏性变更**：
v0.1.3 及更早的客户端会在初始化参数校验阶段以 `INVALID_PARAMS` 明确失败，官方不承诺旧客户端可连，
迁移动作见 [v0.1.4 迁移说明](migration/v0.1.4.md)。

`pnpm verify:compat` 的四组合口径同步调整：**old-old 与 new-new 仍跑完整业务矩阵**（工具事务、
审批、取消、历史闭合、cursor 与长快照）；**old-new / new-old 只断言握手被明确拒绝**
（超时、崩溃或半成功即门禁失败）。旧 `{major, minMinor, maxMinor}` 报价的兼容分支已删除，
两个混合方向都在初始化参数校验阶段以 `INVALID_PARAMS` 失败。旧端报价继续使用
wire 1 的 `{major, minMinor, maxMinor}`，新端报价从候选构建的 `PROTOCOL_VERSION` 读取，
避免脚本写死版本号。

| 变化 | 影响 | 迁移方式 |
|---|---|---|
| `PROTOCOL_VERSION` 由 `{ major: 1, minor: 0 }` 改为整数 `2`；`SERVER_CAPABILITIES` 增加 `watch` / `evidence` | 读取旧对象形状或按 minor 区间协商的客户端直接失败 | 改用整数严格相等 + 能力子集校验；依赖的新能力必须显式声明 |
| `ProtocolOffer` 改为 `{ protocolVersion, clientName, capabilities, token? }`；`NegotiatedProtocol` 改为 `{ protocolVersion, capabilities }` | 构造 offer、读取握手结果的代码需同步 | 从 `PROTOCOL_VERSION` 取值；不要自行写死版本号 |
| `initialize` 的结果与请求 Schema 换为 `protocolVersion` | 依赖 `major` / `minor` 字段的 wire 消费者失效 | 升级到 v0.1.4 的 protocol 子路径 |
| ViewModel 新增 `ViewArtifact`、`ViewTodoStatus`、`ViewTodoItem`、`ViewTodoState`、`ViewEvidence`，`ViewTool` 增加可选 `artifacts`，`PresentationState` 增加可选 `todos` | 纯可选字段增补；旧渲染忽略即保持原行为 | 无迁移动作；渲染前仍需按宿主允许根校验产物路径 |
| Core `ShellScope` 新增可选 `scriptTrust: 'clean' \| 'dirty' \| 'unknown'`；新增 `computeScriptTargetDigest` | 只影响命令类别判定与会话级批准指纹；缺省按不可信处理，脚本目标在会话批准后被修改将失效重审 | 自定义宿主需在 `approvalScope` 中给出 git 清洁度；不要把未知状态写成 `clean` |
| Core 新增 `SkillLifecyclePhase` / `SkillLifecycleEvent` / `SKILL_LIFECYCLE_LIMIT`；`SkillRegistry` 增加 `lifecycle` / `roots` 只读访问器；`AgentSession.getSkills()` 返回值附加 `enabled` / `roots` / `lifecycle` | 纯新增导出与只读字段，既有字段语义不变 | 无迁移动作；生命周期事件只用于诊断，不参与优先级或权限判定 |
| ViewModel 新增 `ViewUsage` 与可选 `ViewMessage.usage`、`history_replaced`（含可选 `branchId`）展示变更；Core 新增 `AgentSession.getMessageUsages()`、`rewindLastTurn()`、`restoreBranch()`、`validatePrimaryBinding()`、`syncExternalHistory()`；`ManagedSessionOptions` 新增可选 `isHostIdle` / `onAutoResume` | 纯可选字段与新增方法；不投影 usage 的宿主行为不变，重试只在宿主显式调用 `rewindLastTurn()` 时发生 | 需要回答级 token 时把 `getMessageUsages()` 按消息 ID 投影；重试后必须按 `history_replaced` 整体替换消息列表并同步 `branchId` |

## v0.1.5 增量（已随 v0.1.5 发布）

本版聚焦宿主层「外部代理（External Harness）」独立会话域（通用 `acp`、`claude-cli`、`codex-app-server` 与 `pi-rpc` 四套传输驱动及 13 项按本机安装状态自动启停的内置预设），**`@kiturone/kapibala`（Core）与 `@kiturone/kapibala-mcp` 公共导出快照零破坏性变更**，本地宿主协议**保持整数 `PROTOCOL_VERSION = 2` 不变**，仅通过能力集合增量扩展 `'external-session'`，对既有 v0.1.4 客户端非破坏兼容。详见 [v0.1.5 迁移说明](migration/v0.1.5.md)。

`ExternalProbeWire` 与 `ViewExternalHarnessProbe` 的状态包含 `auth_unverified`，供客户端展示外部代理认证尚未核验的情形。

| 变化 | 影响 | 迁移方式 |
|---|---|---|
| `SERVER_CAPABILITIES` 新增 `'external-session'`，`PROTOCOL_VERSION` 保持 `2` | 不声明 `'external-session'` 的 v0.1.4 客户端照常握手并使用全部本地会话能力；调用 `external/*` 方法需在握手中显式声明 `'external-session'` | 需要消费外部代理 RPC 的客户端在 `ProtocolOffer.capabilities` 中加入 `'external-session'` |
| `protocol` 子路径新增 `EXTERNAL_EVENT_SCHEMA`、`ExternalWireEvent`、`ExternalSnapshotWire`、`ExternalHarnessWireItem`、`ExternalProbeWire`、`ExternalTemplateWireItem`、`ExternalSessionWireItem`、`ExternalApprovalWireItem`、`ExternalMessageWire`、`ExternalBlockWire`、`validateExternalEvent`，并扩展 `REQUEST_SCHEMAS` / `RESULT_SCHEMAS` / `WireNotification` | 纯新增导出与联合分支；`LocalClient` 自动过滤非 `session/event` 通知，既有会话订阅不受影响 | 订阅外部代理通知请使用新增的 `LocalClient.subscribeExternal(listener)` |
| `view-model` 子路径新增 `ViewExternalHarness`、`ViewExternalHarnessProbe`、`ViewExternalTemplate`、`ViewExternalSession`、`ViewExternalSessionStatus`、`ViewExternalTransport`、`ViewExternalApproval`、`ViewExternalSnapshot`、`ViewExternalConfigCategory`、`ViewExternalConfigChoice`、`ViewExternalConfigOption`、`ViewTurnMeta`，`ViewMessage` 增加可选 `turnMeta` | 纯新增浏览器安全 DTO 与可选展示字段（0 Node 依赖） | 无迁移动作；外部会话的消息流与计划直接复用既有 `ViewMessage` 与 `ViewTodoState` |
| `host` 子路径 `ManagedHostSession.run(input, signal?, options?)` 的 `options` 增加可选 `handoff?: { fromTitle, context }` | 纯新增可选运行参数；不传时与既有行为完全一致 | 无迁移动作；供桌面跨代理切换时通过 `runPreparedTask` 注入受脱敏保护的上下文接力块 |
| `@kiturone/kapibala-cli` 新增声明模块 `commands/external.d.ts`（`/external` 命令组）与 `local-host/external-wire.d.ts` | 纯新增内部命令与 wire 转换模块 | 无迁移动作 |

## v0.1.6 增量（已随 v0.1.6 发布）

本版落地受管 Git Worktree 并行隔离、Shadow Git 工作区检查点、子代理审批向父会话冒泡、跨会话引用压缩溯源与跨分支摘要、模型请求有限退避重试与流中自动重置恢复，以及桌面 UI 2.0 五标签工作台。**`@kiturone/kapibala`（Core，保持 0 运行时依赖）与 `@kiturone/kapibala-mcp` 相对 v0.1.5 零移除符号**；本地宿主协议**保持整数 `PROTOCOL_VERSION = 2` 不变**，通过增量能力 `'references'`、`'retry'`、`'checkpoint'`、`'worktree'` 扩展，服务端使用双序列发生器确保旧客户端 `seq` 零缺口兼容。详见 [v0.1.6 迁移说明](migration/v0.1.6.md)。

| 变化 | 影响 | 迁移方式 |
|---|---|---|
| `SERVER_CAPABILITIES` 新增 `'references'`、`'retry'`、`'checkpoint'`、`'worktree'`，`PROTOCOL_VERSION` 保持 `2` | 不声明新能力的客户端照常握手，且服务端过滤 `'retry'` 事件时为其维持独立连续 `seq`；调用新 RPC 需在握手中声明对应能力 | 需要跨会话引用、检查点、受管工作树或重试进度事件的客户端显式声明对应能力 |
| `protocol` 子路径新增 `WireReferenceSelection`、`WireReferenceCandidateItem`、`WireReferenceSearchHit`、`WireReferenceRecord`、`WireSubagentOrigin`、`WireSessionDelegation`、`WireWorktreeOption`、`WireWorktreeSummary`、`WireWorktreeChangedFile`、`WireWorktreeStatus`、`WireMergePreview`、`WireCheckpointItem`、`WireFileDiff`，扩展 `ApprovalPrompt`、`EventPayloads`（`stream_reset`、`retry_scheduled`）、`REQUEST_SCHEMAS` 与 `RESULT_SCHEMAS` | 纯新增导出与可选字段/联合分支 | 无破坏性迁移动作 |
| `view-model` 子路径新增 `ViewRetryStatus`、`ViewCheckpointItem`、`ViewDiffSummary`、`ViewFileDiff`、`ViewWorktreeSummary`、`ViewMergePreview`（含 `canApply`、`blockingReason`、`additions`、`deletions` 可选预检字段），`PresentationState` 增加可选 `retryStatus`、`worktree`、`diffSummary`，`PresentationChange` 增加重试与工作树分支 | 纯新增浏览器安全 DTO（0 Node 依赖）；既有消费方忽略可选字段即可 | 展示层收到 `stream_reset` 对应的状态更新时渲染最新无脏前缀的流式块 |
| Core 新增 `SessionWorktreeBinding`、`SubagentWorktreeProvider`、`AllocatedSubagentWorktree`、`SubagentApprovalOrigin`、`ModelRetryOptions`、`ParseSSEOptions`、`DEFAULT_STREAM_IDLE_TIMEOUT_MS`、`parseRetryHeaders`、`BranchSummaryPayload`、`CreateBranchWithSummaryOptions`、`extractReferenceIndex`、`formatReferenceSummaryStub`、`formatContextSummaryAsText`；`AgentSession` 新增 `createBranchWithSummary`、`setRetryOptions`、`getRetryOptions` 与单次运行 `retry` 覆盖选项；`PathSandbox` 将 `.git` 精确路径与 `.git/config.worktree` 纳入写硬禁区 | 纯新增可选能力与安全收紧；工作区写工具不再允许覆盖 `<worktree>/.git` 指针文件或工作树私有配置 | 若 SDK 调用方不希望启用默认最多 2 次自动重试，传 `retry: { maxRetries: 0 }` 或调用 `session.setRetryOptions({ maxRetries: 0 })` |
| `host` 子路径新增 `CheckpointService`、`WorktreeService`、`ExecutionRootCoordinator`、`verifyManagedWorktreeLink` 及配套结果/错误类型；`ManagedSessionOptions` 新增可选 `projectRoot`、`worktree`、`checkpoints`、`worktrees`、`executionCoordinator`；`ManagedHostSession` 新增 `checkpoints()`、`checkpointDiff()`、`restoreCheckpoint()`、`worktree()`、`createBranchWithSummary()` | 自定义实现 `ManagedHostSession` 的宿主适配器需补齐新增方法签名；调用 `createManagedSession` 的既有代码无需修改 | 自定义适配器实现新方法（未接入检查点/工作树时返回空数组/`undefined` 或抛不可用错误） |
| `@kiturone/kapibala-cli` 新增声明模块 `commands/checkpoints.d.ts`、`commands/worktrees.d.ts`、`ui/theme.d.ts`、`ui/welcome.d.ts` | 纯新增命令与终端主题模块 | 无迁移动作 |

## v0.1.7 增量（分支开发已完成）

本版落地全栈系统日志与同步门禁、Prompt Cache 精细计费与桌面右侧工作台第 6 标签「上下文」、原子多处编辑（`apply_patch` / `multi_edit` 按模型族路由）、零依赖 SSRF 防护 `web_fetch`、`ask_question` 交互提问卡、多模态光栅图片输入闭环、权限规则 P1（三级记忆、`maxClass` 与 `P2.1` 同类合并）、声明式 `.kapibala/hooks.json` 生命周期钩子，以及 `run_command` 后台句柄与 `process_exit` 监视。**`@kiturone/kapibala`（Core，保持 0 运行时依赖）与 `@kiturone/kapibala-mcp` 相对 v0.1.6 零移除符号**；本地宿主协议**保持整数 `PROTOCOL_VERSION = 2` 不变**，新增六项能力 `'logs'`、`'context-inspect'`、`'question'`、`'multimodal'`、`'permission-rules'`、`'hooks'`，服务端按连接能力位掩码独立维护 `seq`，旧 v2 客户端零缺口兼容。详见 [v0.1.7 迁移说明](migration/v0.1.7.md)。

| 变化 | 影响 | 迁移方式 |
|---|---|---|
| `SERVER_CAPABILITIES` 新增 `'logs'`、`'context-inspect'`、`'question'`、`'multimodal'`、`'permission-rules'`、`'hooks'`，`PROTOCOL_VERSION` 保持 `2` | 不声明新能力的旧客户端照常握手，且服务端过滤 `'retry'` / `'question'` 事件时维持独立连续 `seq`；调用新增 RPC 需在握手中声明对应能力 | 需要使用日志检索、上下文探针、提问卡、图片附件、持久化权限规则或声明式钩子的客户端在 `ProtocolOffer.capabilities` 中显式声明 |
| `protocol` 子路径新增 `WireLogEvent`、`WireLogStats`、`WireContextInspection`、`WireImageAttachment`、`WireStageBlobProgress`、`WireQuestionRequest`、`WirePermissionRulesSnapshot`、`WireHooksSnapshot`，并扩展 `ApprovalPrompt`、`EventPayloads`（`question_requested`、`question_resolved`）、`REQUEST_SCHEMAS` 与 `RESULT_SCHEMAS`；`LocalClient` 新增 `logs/*`、`context/inspect`、`run/answerQuestion`、自动分片 `stageBlob`/`readBlob`、`permissions/*` 与 `hooks/*` 便捷方法 | 纯新增导出与可选字段/联合分支；大图片通过分片维持 `1 MiB` 单帧上限 | 无破坏性迁移动作 |
| Core 日志与观测扩展：`LOG_DOMAINS`、`SAFE_FIELDS_BY_DOMAIN`、`LogDomain`、`LOG_PROCESSES`、`LogProcess`、`LogQueryFilter`、`LogStorageStats`、`queryLogEvents`、`queryLogEventsSync`、`getLogStats`、`digestLogPath`；`LogEvent` / `LogInput` 新增可选 `domain` 与 `process` | 纯新增导出与可选字段；既有 `schemaVersion: 1` JSONL 日志完全兼容直读 | 无迁移动作 |
| Core 计费、多模态与新内置工具：`ModelPricing`、`calculateUsageCost`、`formatCurrencyLedger`、`Usage` 扩展缓存/推理/上报费用字段、`ModelProfile` 扩展 `supportsVision` / `pricing`；`ImageBlock`、`ImageMediaType`、`sniffImageMetadata`、`estimateImageTokens`、`ToolResultBlock.attachments`；内置工具 `apply_patch`、`multi_edit`、`web_fetch`（禁止 HTTPS→HTTP 重定向降级与跨域静默跳转）、`ask_question`、`process_output`、`process_kill` 及 `filterToolsForModel`；共享 IP 安全原语迁入 Core（`@kiturone/kapibala-mcp` 保持兼容重导出） | 纯新增与可选扩展；`ModelRequest.tools` 按模型族过滤编辑工具但 `ToolExecutor` 全量保留兼容中途换模型；非视觉模型自动将 `ImageBlock` 降级为文本占位不报错 | 自定义 `ModelProfile` 若需接收图片请显式设置 `supportsVision: true`；配置自定义费用估算请填写 `pricing` |
| Core 权限 P1、Hooks、后台进程与国际指令标准：`PermissionRuleScope`、`PermissionRuleEntry`、`validatePermissionRule`、`evaluatePermissionRuleEntries`、`isRiskClassWithinCeiling`（`maxClass: 'unknown'` 仅精确匹配 `unknown`）、`deriveSuggestedRule`、`computeApprovalBatchKey` / `mergeApprovalBatchRequests`（`P2.1` 仅合并 `read`/`workspace-write` 低危类）、`ApprovalChoice` 扩展 `'allow_project' \| 'allow_global'`；`PathSandbox`（`isProtectedWorkspacePath`）将 `.git/**` 与 `.agents/**` 整棵目录树纳入写硬禁区；指令加载新增 `PROJECT_INSTRUCTION_FILENAMES`、`defaultUserInstructionFiles`、`discoverNestedInstructions`、`extractNestedInstructionPaths`、`NestedInstructionDiscoveryOptions`、`NestedInstructionDiscoveryResult`、`InstructionLoadOptions.userFiles?` / `filenames?`、`SessionOptions.userInstructionsPaths?`；`HookPoint` 新增 `'prompt:submit' \| 'turn:stop'`、`HookConfigFile` / `HookConfigEntry`；`ChildProcessRegistry`、`BackgroundProcessHandle`、`WatchKind` 恢复 `'process_exit'` | 纯新增与安全收紧；`process_exit` 仅接受会话内 `proc_<8hex>` 句柄，拒绝裸 OS PID；`Stop` 钩子单轮最多续跑 3 次；工作区写工具不再允许覆写 `.git/**` 或 `.agents/**` 内任何路径 | 自定义处理 `ApprovalChoice` 的消费方若未声明 `'permission-rules'` 可继续仅回传原有五种选择；自定义 `WatchKind` 穷举分支需补齐 `'process_exit'` |
| `host` 子路径新增 `HostObservabilityHub`、`HOST_SUBSYSTEM_LOG_MANIFEST`、`ContextInspector`、`inspectExternalSessionContext`、`BlobStore`、`TrustDigestsStore`、`PermissionsConfigService`、`HooksConfigService`；内部内置模型目录版本升至 `6`（同步 `supportsVision` 与 `pricing`）；`ManagedHostSession` 新增必填 `inspectContext()` 与可选 `listPermissions?` / `upsertPermission?` / `removePermission?` / `approveProjectPermissions?`；`StatusFacts` 增加可选吞吐/缓存命中/费用字段 | 存量 `~/.kapibala/settings.json` 启动时无损迁移补齐内置模型 `supportsVision` 与 `pricing`（原样保留用户 `apiKey`）；自定义实现 `ManagedHostSession` 需补齐 `inspectContext()` | 仅调用 `createManagedSession` 的代码无需修改；自定义宿主适配器按类型检查补齐新增方法 |
| `view-model` 子路径新增 `ViewLogEvent`、`ViewLogStats`、`ViewContextInspection`、`ViewFleetUsage`、`ViewQuestionRequest`、`ViewImageAttachment`、`ViewPermissionRule`、`ViewPermissionRulesSnapshot`、`ViewHookEntry`、`ViewHooksSnapshot` | 纯新增浏览器安全 DTO（0 Node 依赖） | 无迁移动作 |
| `@kiturone/kapibala-cli` 新增 `/permissions`、`/hooks` 命令模块并升级 `/logs`、`/context` 与 `@<图片>` 输入 | 纯新增与向后兼容扩展（`/permissions` 完整保留原有模式切换子命令） | 无迁移动作 |

## 1. 盘点口径

- 覆盖范围：Core 根入口、MCP 根入口，以及 CLI 的 `protocol`、`client`、`view-model` 及 `host` 四个子路径。当前候选清单以 `scripts/fixtures/public-api/current.json` 为准，新增 `/host` 也列入声明扫描。
- 记录内容：导出名、导出种类、参数、返回值与被引用类型；声明从独立声明产物读取，不只扫描源码 `export` 行，保留 overload、可选性、联合类型与泛型约束原文。
- 旧基线：只取自固定 v0.0.9 发布 tarball 的 `dist`（`scripts/fixtures/public-api/v0.0.9/`，含原始 package.json、tar 清单与声明），候选声明输出到临时目录后单独保存（`current.json`）。禁止用候选源码反向重建旧基线。
- fixture 内不含任何用户凭证；比较前对输出排序并规范换行。
- 差异登记：`scripts/fixtures/public-api/migration.json` 记录相对 v0.0.9 的 added / removed / changed 集合，`sdk-compatibility` 文档与本表以其为唯一真源。

命令：

```sh
pnpm check-public-api                     # 只读比较，CI 门禁
tsx scripts/check-public-api.ts --update  # 人工审阅候选差异后显式刷新基线
```

普通 CI 不写回基线；`--update` 必须在确认公共面变化已被解释、迁移文档已同步后由人工执行。

## 2. 导出差异清单

**移除（1 项）**

- `@kiturone/kapibala`：`sharedWorkspaceLeaseCoordinator`。旧代码改为显式 `new WorkspaceLeaseCoordinator()` 并按宿主注入。

**新增（23 项）**

- Core：`SessionErrorCode`、`SessionOptions`、`SubagentRunnerContext`、`createSessionError`。
- CLI `client` 子路径：`TransportLimits`。
- CLI `protocol` 子路径：`ClientResult`、`ClientSnapshot`、`InferWireSchema`、`ProtocolLimits`、`PublicHistoryBlock`、`PublicHistoryMessage`、`RESULT_SCHEMAS`、`RESULT_SELECTORS`、`RequestResults`、`SnapshotBody`、`SnapshotMetadata`、`SnapshotPage`、`WireResult`、`WireSnapshot`、`validateMethodResult`、`validateSnapshotBody`。
- 声明模块：`@kiturone/kapibala-cli` 的 `protocol/results.d.ts`、`local-host/errors.d.ts`。
- 新增均为纯增补，不改变既有符号签名语义；`SessionOptions` 是为让"扩展非根选项"有可写的接口面而拆出的类型。

**签名或形状变化（12 项）**

- Core：`SessionConfig`（interface → 交集联合 type）、`SpawnContext`（新增必填 `leaseCoordinator`）、`SubagentSessionRunner`（第三参数 `SubagentRunnerContext`）、`ToolContext`（提供只读 `leaseCoordinator` 引用）、`AgentRuntime`（runner 调用带上下文，内部引用按 agentId 只在内存持有）、`ToolExecutor`（实现按概念模块化后，声明中的私有 `withTimeout` 成员随实现外移，公开构造项与公开成员签名不变）。
- CLI `client`：`LocalClient`（`call` 结果按方法与参数具体化）、`LocalTransport`（新增必填 `setLimits`）。
- CLI `protocol`：`WireSchema`、`REQUEST_SCHEMAS`、`EVENT_PAYLOAD_SCHEMAS`、`APPROVAL_RESPONSE_SCHEMA` 及新增的结果 Schema 面（`RESULT_SCHEMAS` / `RESULT_SELECTORS`）。`REQUEST_SCHEMAS` / `RESULT_SCHEMAS` 在 Core 实现模块化后声明文本中的 `required` 联合键序重排，成员集合与运行时校验语义不变。

## 3. `./dist/*` 与入口可达性

CLI 包保留既有 `./dist/*` 导出模式，但不把通配模式本身当成"已枚举"：以 v0.0.9 tarball 中实际匹配的文件为有限集合，逐个比较具体导入地址、模块格式（ESM/CJS）、声明可达性与导出清单；JS、`.d.ts` 与静态资源分别比较存在性和可访问性。候选文件集合的**增加与删除都显式报告**，声明可用入口再比较签名。原始清单允许保留 `.map` 等构建资源，但不因此把它们列为推荐代码 API。

本版不做整体 barrel 重构，npm 发布集保持 `@kiturone/kapibala`、`@kiturone/kapibala-cli`、`@kiturone/kapibala-mcp` 三个包不变。宿主层实现（protocol / view-model / transport / client / managed session 装配与 settings/providers 等装配模块）物理迁移到私有工作区包 `@kiturone/kapibala-host`（不发布）：CLI 的四个子路径（`/host` `/protocol` `/client` `/view-model`）变为兼容转发 barrel，构建时从宿主源码内联进 dist，导出符号名、种类与声明文本经 `check-public-api` 门禁确认与基线一致；声明模块清单随文件迁移重排（`packages` 段的 module 记录），属机械结果。

## 4. 导入副作用与可执行入口

- 库入口在隔离进程检查导入副作用：`@kiturone/kapibala-cli/client`、`/protocol`、`/view-model`、`/host` 导入本身不启动 CLI、不注册进程监听器、不读写终端。`protocol` 与 `view-model` 是浏览器安全子路径，构建产物不得引用 `node:` 模块（平台门禁静态扫描 bundle）。
- 可执行入口 `kpbl`（`dist/bin.js`）单独验证路径、`--version` 与 `--help` 输出，不在检查主进程 import bin，因此不对库入口强加"无启动副作用"的等价要求。
- ESM `import` 与 CJS `require` 两条解析路径都从隔离安装目录验证，Core 运行时依赖数必须为 0。

## 5. 并发与租约语义

不兼容点集中在并发默认值：会话缺省持有独占 `WorkspaceLeaseCoordinator`，共享只发生在显式注入同一实例时。

| 所有者 | 创建位置与存续期 | 共享范围 |
|---|---|---|
| 独立 SDK Session | 构造会话时；随会话持有 | 缺省仅自身 |
| 直接 CLI 宿主 | 创建运行时及会话工厂之前 | 本宿主创建的根会话、切换会话与所有后代 |
| daemon 资源工厂 | `createResourceFactory()` 调用内 | 该工厂装配的 Session 与子代理 |
| SDK 自建宿主 | 由调用者显式创建和管理 | 调用者指定的相关会话 |

自定义 runner 通过第三个参数取得父协调器：`SubagentSessionRunner(record, signal, context)` 的 `context.leaseCoordinator` 必须注入子会话。旧二参数回调在 TypeScript 结构上仍可能兼容，但忽略第三参数不会自动共享租约——库无法证明任意自定义回调内部遵守约定，因此提供可编译示例 [examples/shared-lease.ts](../examples/shared-lease.ts)，并以缺失 `SpawnContext`/CLI 工厂参数的编译失败用例、绕过类型时的零副作用 `CONFIG_INVALID` 拒绝测试收口。

## 6. 示例与类型检查

`examples/**/*` 已进入 `pnpm typecheck`（`tsconfig.check.json`）覆盖范围，本版示例覆盖四类装配：最小会话 [minimal.ts](../examples/minimal.ts)、共享租约 [shared-lease.ts](../examples/shared-lease.ts)、受控取消 [controlled-cancel.ts](../examples/controlled-cancel.ts)、本地客户端 [local-client.ts](../examples/local-client.ts)。示例演示公共面用法，不构成"已用真实模型验收"的证据；安装产物层面的入口执行由 `pnpm verify:platform` 与 `pnpm verify:compat` 承担。

## 7. 本版不承诺

- 不承诺任意历史 0.x 版本间的运行时兼容；比较基线固定为 v0.0.9 发布 tarball。
- 不承诺未登记的隐式行为不变（例如审批展示字段、日志文案、错误 message 原文）。错误对外只保证稳定 code 与安全文案。
- 不提供跨连接事件重放，不提供 TCP/HTTP/WebSocket 监听；`--runtime-dir` 只接受本机 socket/pipe 目录。
- 未取得的平台与长时验收项在 [验收记录](verification/v0.0.10.md) 中保持 pending，不因本文档存在而视为通过。

桌面阶段 B 为 CLI `/host` 增补 `ManagedHostSession.configuration()` 的只读当前选择（Profile ID、角色和权限模式），以及 `resolveBaseURL`、`API_KEY_ENV_NONE` 的共享设置出口。端点环境覆盖与免鉴权标识继续使用 CLI 的唯一实现；不导出原始 Session、Provider 或凭证值。该变化不改变 wire 1.0。

## v0.1.8 增量（开发中）

v0.1.8 继续保持本地 wire `protocolVersion = 2`，全部公共面变化为纯增补或私有包内部面；`kpbl acp` 是新增的独立本地子命令，不改变既有 CLI 参数。

- **Core 新增导出**：`capabilities/net/pinned-http`（`pinnedHttpGet`、`PinnedHttpGetOptions`、`PinnedHttpGetResult`）、`capabilities/tools/builtin/memory`（`createMemoryTools`、`MemoryFileStore`、`MemoryReadResult`、`MemoryWriteResult`、`normalizeMemoryPath`、`assertMemoryContentSafe`）、`capabilities/skills` 的 `SkillForkLauncher`/`SkillForkContext`/`SkillForkRequest`/技能修饰字段、`PostEditDiagnosticsHook`/`FileMutationEvent`；`AgentSession.prewarmContextSummary(signal?)`、`SessionOptions.projectMemory`、`SessionOptions.onFilesMutated`、`PromptAssemblerOptions.projectMemory`、`ContextManagerOptions.backgroundWork`、`Checkpoint.activeBackgroundWork`、`ChildGrant.disallowSpawn`。
- **Core `tool:after` 钩子**的结果新增可选 `fileChanges`。内置工具成功执行并提供逐文件事实时，每个处理器收到独立的路径／操作列表，既有钩子无需迁移。
- **Core `SkillOptions.readAssetApprovals`** 可供宿主在刷新、加载和资源读取时提供已批准的技能资产清单。受约束的文件按实际读取内容复核摘要。未设置回调的宿主沿用原有技能加载方式。
- **Fork 快照**：`ForkContextSnapshot.modelRole` 可携带父轮实际场景角色。同一 Profile 可按角色绑定不同端点。宿主收到只有 `modelId` 的快照时，须能唯一匹配可用角色才启动子会话。
- **技能 Frontmatter**：正式放行 `model`、`effort`（`low|medium|high|inherit`）、`context`（`inline|fork`）、`agent`、`autoinvoke`；`hooks`、`shell` 与动态 shell 表达式继续拒绝。`context: fork` 需要宿主注入 `SkillForkLauncher`，否则 `load_skill` 返回 `SKILL_FORK_UNAVAILABLE`；`SkillForkRequest.allowedTools` 会与父策略逐轴求交后下发，fork 子会话固定为叶子任务（`ChildGrant.disallowSpawn` + 运行期 `FORK_NESTED` 拦截），用户 `/skill` 与模型 `load_skill` 复用同一启动器。`model` 仅在用户技能运行启动前解析为已绑定场景角色，无法应用时降级当前模型并记 `SKILL_MODEL_FALLBACK`；`effort` 当前无提供方通道时记 `SKILL_EFFORT_UNSUPPORTED`。
- **Host 私有面（不发布）**：`ProjectMemoryStore`、`InsightsService`、`LspService`/`attachPostEditDiagnostics`/`listLanguageServers`、`AcpServer`/`validateAcpMcpServers`/`ACP_MAX_SESSIONS`、`createDelegateExternalTool`、`SkillRemoteOrigin` 与 `SkillSummary.remote`。
- **Wire v2 只增方法**：`memory/state`、`memory/write`、`insights/snapshot`、`insights/rebuild`、`lsp/status`、`lsp/approve`、`lsp/revoke`；不新增能力位，旧客户端忽略即可，详见 [本地宿主协议 2](local-protocol.md)。
- **行为变化**：ACP `initialize` 声明图片和 HTTP MCP 能力，`session/prompt` 接受最多 5 个 `image` 块。新 MCP 服务器的批准发生在首轮提示期间，持续批准保存于 ACP 独立账本。`ExternalHarnessDefinition.allowProgrammaticDispatch` 默认 `true`，内置 `antigravity` 固定为 `false`，`delegate_external` 对其返回 `EXTERNAL_DISPATCH_NOT_ALLOWED`。

迁移动作与新增目录见 [v0.1.8 迁移说明](migration/v0.1.8.md)。

## v0.1.16 增量

v0.1.16 保持本地 wire `protocolVersion = 2`，公共面变化全部为增补，没有删除或改签名；以 `scripts/fixtures/public-api/migration.json` 的登记为准。

- **Core 首个运行时依赖**：`@kiturone/kapibala` 的 `dependencies` 新增固定版本的 `webxtract@0.0.7`，仅用于 `web_fetch` 的网页正文提取。此前「Core 运行时依赖为空」的承诺不再成立，架构门禁改为受控白名单（`packages/core/scripts/check-host-boundary.ts` 的 `ALLOWED_CORE_RUNTIME_DEPENDENCIES`）。对离线安装或审计依赖树的使用方，这是本版唯一需要留意的安装期变化。
- **Core 新增导出**：`extractWebContent` 及其类型 `ExtractWebContentOptions`、`ExtractedWebContent`、`WebExtractMode`、`WebExtractFormat`、`WebExtractFallbackReason`、`WebxtractExtractFn`。
- **`web_fetch` 新增参数并改变默认输出**：`extract_mode` 缺省为 `'auto'`，HTML 改为主内容提取；需要完整页面文本的调用方须显式传 `'full'`。
- **CLI Host / Protocol 子路径新增导出**（`@kiturone/kapibala-cli/host`、`/protocol`）：`v0116HostApi` 聚合出口及其成员（`CollaborationReviewService`、`CollaborationReviewLedger`、`CollaborationError`；跨项目授权与检索 `listVerifiedTrustedProjects`、`searchTrustedProjectSessions`、`readTrustedProjectFileSnippet`、`resolveAuthorizedProjectForReference`；受限审查 `probeClaudeRestrictedReview`、`runClaudeRestrictedReview`、`buildClaudeRestrictedReviewArgs` 等），以及 wire 类型 `WireCollaboration*`、`WireFileReferenceSnippet`、`WireReference{Candidates,Read,Search}Params` 与 `validateCollaborationEvent`。类型定义见 `packages/host/src/host/v0116-exports.ts` 与 `packages/host/src/protocol/` 下的 `types-v0116.ts`、`schema-v0116.ts`、`results-v0116.ts`。
- **既有类型仅追加可选字段**：`ReferenceReadRequest.untilRecordId?`、`ReferenceSelection` 的 `sourceProjectKey?` 与 `untilRecordId?`、`SERVER_CAPABILITIES` 增加 `cross_project_references` 与 `collaboration_review`。
- **Wire v2 只增方法**：`reference/readFile`、`external/rename`、`collaboration/start`、`collaboration/get`、`collaboration/report`、`collaboration/resume`、`collaboration/cancel` 与通知 `collaboration/updated`，分别由上述两个新增能力门控；`run/start`、`external/open`、`external/prompt` 的参数未扩展，详见 [本地宿主协议 2](local-protocol.md)。
- **CLI 新模块**：`@kiturone/kapibala-cli` 的 `commands/review` 与 `local-host/v0116-handlers` 进入发布产物的类型清单。
