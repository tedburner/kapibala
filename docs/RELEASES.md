# 📝 版本发布与路线图 (RELEASES)

> 本文档承载 Kapibala 的版本号规则、各版本既有能力增强明细与版本路线图；
> README 只保留入口链接。版本规则：三段版本均允许多位非负整数，不允许前导零；
> 2026-10-21 曾将默认规则调为不逢十进位（稳定整合版 `v0.0.10`，Electron 桌面首版显式进位为 **v0.1.0**）；
> **2026-11-30 更新定型为「每段满 20 升一级」**：默认按 `0.1.9 → 0.1.10 … → 0.1.19 → 0.1.20 → 0.2.0` 自动递增（次版本满 20 同理进位 `0.20.20 → 1.0.0`），需提前进位时通过发布命令显式传入目标版本号。已发布版本与历史验收记录不重命名。
> 2026-11-01 确认规划：双主题补丁位版本（桌面端 v0.1.0 之后）——跨会话消息引用与上下文复用、多任务派发（后者见 [设计 005](design/005-v0.1.1-multi-task-delegation.md)）。
> 2026-11-15 调整：v0.1.1 让位给 v0.1.0 的桌面四平台打包修复，v0.1.2 让位给 Windows 安装副本连接挂死修复（8.3 短名 ~ 的 URL 编码不一致，见 v0.1.2 发布说明）；双主题规划**顺延为 v0.1.3**；设计 005 的文件名与文内版本号不改名，避免破坏交叉引用。
> 2026-11-23 路线图确认、2026-11-24 发布与 v0.1.5 方案定稿：**v0.1.4 零新增特性冻结并于 2026-11-24 发布**；**v0.1.5** 升级为开放外部代理工作台（通用 ACP 生态 + Claude Code / Codex / Pi 原生 CLI 直连 + 桌面设置页全图形化管理，Core 公共 API 零破坏性变更、本地 wire 保持整数 `2` 并新增能力 `external-session`，见 [设计 015](design/015-v0.1.5-acp-external-harness.md)）。
> 2026-11-30 **v0.1.6 发布与后续梯队收敛重排**（2026-12-01 增补 `v0.1.7` `AGENTS.md`/.agents 标准补齐与 `v0.1.8` 自定义 Agent 规划；2026-12-03 **v0.1.7 发布并确立 v0.1.8 立项方案**）：**v0.1.7** 已合入发布（[发布说明](releases/v0.1.7.md)）；**v0.1.8** 已在版本分支完成立项定稿（见 [设计 020](design/020-v0.1.8-version-design.md)），覆盖 `.agents` 全栈共享发现（`skills / agents / mcp / plugins`）+ 桌面设置中心四大分组 IA 重构 + 声明式自定义 Agent + 技能 K2–K4 + 多级长程上下文/记忆/7 天全局洞察 + 轻量 LSP 写后被动诊断 + 零依赖 `kpbl acp` Server 与跨引擎 Worktree 混合派发；后续阶段为 **v0.1.9（无头流与 CI 自动化 + 远程 MCP OAuth + Web/手机远程伴侣 + 内核沙箱与正式签名分发）**，版本号遵循「满 20 升一级」（`0.1.19 → 0.1.20 → 0.2.0`），并严格执行新增功能同步升级 `LogDomain` 与安全审计的架构门禁。
> 2026-12-10 **v0.1.9 发布后修复以 v0.1.10 补丁版发布**：v0.1.9 发布后桌面端 MCP OAuth 的 Electron `safeStorage` 钥匙串链路导致未签名 macOS 包首启阻塞，修复统一为 `~/.kapibala/mcp-oauth/` 的 `0600` 明文隔离存储并以补丁方式发布（[发布说明](releases/v0.1.10.md)）；原规划「多端互联与移动端伴侣（去 Web 化）」**顺延为 v0.1.11**，已发布版本与历史验收记录不重命名。
> 2026-12-17 **v0.1.12 让位打包修复，v0.1.13 合并交付范围确认**：`v0.1.12` 实际作为桌面打包版本同步补丁发布（补全 `@kiturone/kapibala-protocol` 至全仓版本同步清单，见 [发布说明](releases/v0.1.12.md)）；原定 `v0.1.12` 的 Local Daemon 与统一增量事件流重构（草案 [023](design/023-v0.1.12-local-daemon-refactor-design.md)）、远程访问多线路共存与自动切换，以及 `v0.1.11` 未包含的移动端 Relay 传输，统一合并纳入 **v0.1.13** 交付（已发布，见 [发布说明](releases/v0.1.13.md) 与 [设计 024](design/024-v0.1.13-version-design.md)）。
> 2026-12-22 **v0.1.14 与 v0.1.15 双版本规划确立**：**v0.1.14** 聚焦桌面工作台审阅闭环、侧栏直接归档按钮与快捷项目管理、阅读导航/预览元素拾取、v0.1.13 审查 P2/P3 交互打磨及遗留快照推送链路/回执持久化收口（见 [设计 025](design/025-v0.1.14-version-design.md)）；**v0.1.15** 规划多 Agent 协作流（Ask / `/advisor` / `/handoff` 与外部 CLI 历史导入）、发模型前本地透明隐私脱敏、多账号额度池/视觉桥与 IM/GitHub 外部通道；SSH 远程开发暂不纳入规划。
> 2026-12-26 **v0.1.16 发布**：跨项目会话 / 文件 / 行段引用、Claude Code 受限隔离多轮代码审查与右侧 Diff 行内联动、5 项桌面交互修复，另随版交付 `web_fetch` 正文提取（Core 新增首个受控运行时依赖 `webxtract`，见 [设计 027](design/027-v0.1.16-version-design.md)）。发布前修复审查徽标假绿与自动审查启动失败静默两项缺陷（事故 I-02、I-03）；对照设计核实的其余已知缺陷与未测项登记在 [027 §8](design/027-v0.1.16-version-design.md#8-实施状态核对2026-12-26)；`v0.1.15` 预告的旧快照桥接摘除再次顺延。
> 2026-12-26 **v0.1.17 发布**：彻底清零 `v0.1.16` 审查与跨项目引用缺陷（D1–D7，事故 I-05）；交付跨端 `ThreadStateLedger` 与 60ms 流式合流、桌面流式 Markdown 增量封口渲染、侧栏 GTD 六桶多代理分诊收件箱与独立稀疏账本、双栏分屏容器、排队消息重排/Steer 控件以及两层式 AI 审批风险守卫（`Auto-Review`）与权限页离线试测沙盒（见 [设计 028](design/028-v0.1.17-version-design.md) 与 [发布说明](releases/v0.1.17.md)）。
> 2026-12-27 **v0.1.18 发布**：完成 `v0.1.17` 底座端到端接线收口（`Auto-Review` 实时审批 + Layer 2 只读副模型 + 时间线徽标、双栏分屏拖拽/菜单与独立订阅、`AgentLoop` 运行中 `Steer` 注入、GTD 持久化与桌面 `DesktopLedgerBridge` 流式合流），并交付基于 Electron `WebContentsView` + CDP 1.3 的**内嵌 CDP 浏览器面板**（四层 SSRF 守卫、Console/Network 脱敏环形缓冲、视口仿真、一键截图入草稿、元素拾取及 6 个受控 `browser_*` Agent 工具，见 [设计 029](design/029-v0.1.18-version-design.md) 与 [发布说明](releases/v0.1.18.md)）。
> **v0.1.19** 支持在执行前审批计划，从项目看板派发和验收任务，并在桌面查看代码诊断和重建历史索引。详见[发布说明](releases/v0.1.19.md)。
> [v0.1.20 蜂群协作](releases/v0.1.20.md)、[v0.2.0 长期助手 Bots](releases/v0.2.0.md)、[v0.2.1 架构减负与桌面工作台重塑](releases/v0.2.1.md)与 [v0.2.2 固定团队 Teams、多 Bot 群聊与 Legion 协作策略](releases/v0.2.2.md)（[设计 034](design/034-v0.2.2-version-design.md)）。

---

## ✅ v0.0.1 既有能力增强（已完成）

以下工作已作为 v0.0.1 既有能力增强完成，不占用后续版本的新增能力范围：

- **请求与会话指标**：统一请求结束底栏与 `/status` 的统计口径；默认按 Git 分支、总耗时、上下文占用、本轮 Token、工具次数/耗时排列，`--debug` 追加模型耗时与 TTFT。
- **上下文窗口配置**：`ModelProfile.contextWindow` 支持整数与 `K/M` 简写，缺省按 `1M` 估算展示；内置模型使用目录中配置的真实窗口。
- **工具调用展示**：内置工具映射为面向用户的 `Read` / `Search` / `Write` / `Edit` 动作名，执行状态原地更新、参数脱敏与稳定截断；非 TTY 输出单条无 ANSI 记录。
- **工程加固**：跨平台开发入口、PathSandbox 与扩展底座测试补齐、Headless Core 架构门禁、文档状态约束（“已实现 / 待增强 / 未来版本”严格区分）。

> 上下文压缩状态不在 v0.0.1 伪造占位数据；等 v0.0.3 的压缩机制落地后，再由真实的压缩次数、摘要覆盖范围和最近压缩时间驱动展示。

---

## 🗺️ 版本路线图

| 版本 | 阶段重点 | 核心能力与扩展点 | 交付形态 |
|:---:|---|---|---|
| **v0.0.1** | **核心骨架、交互 CLI 与既有能力收尾**（已完成） | OpenAI 兼容协议、Slash 命令、首次配置向导、PathSandbox、崩溃历史自愈、请求级指标与上下文占用、Headless Core 架构门禁、跨平台一键开发脚本 | CLI (`kpbl`) + Core SDK |
| **v0.0.2** | **可信执行与项目指令**（功能已实现；[发布说明](releases/v0.0.2.md)） | 默认结构化运行日志与逐工具审计、四态 `SessionMode`、执行前授权与人工审批、结构化工具错误、多层 `AGENTS.md`；`run_command` 默认注册，解释器发现只用 `PATH` 与运行时探针（native Bash → WSL → PowerShell 兜底），每条命令仍单独裁决；`FullAccess` 只能在本次会话显式选择 | Core + CLI 增量 |
| **v0.0.3** | **历史会话、消息生命周期与上下文管理**（已发布；[发布说明](releases/v0.0.3.md)，[验收记录](verification/v0.0.3.md)） | 以 Pi 会话投影与滚动摘要为主体：独立版本化 JSONL、稳定 ID、SessionManager、历史列表与分支提示，默认新建及显式恢复；规范完整工具事务；保守读取/搜索结果剪裁 → 增量摘要，借鉴 Codex 恢复一致性，各级先提交后激活；摘要首尾截断与总预算、真实文件操作详情、可恢复失败熔断、稳定序列化与效果实测；完整保护当前任务和最近成功交互，超限停止，任务内部压缩后续再做；Core 六大领域重构及命令统一 | Core + CLI 增量 |
| **v0.0.4** | **多协议与场景模型路由**（已发布；[发布说明](releases/v0.0.4.md)，[验收记录](verification/v0.0.4.md)） | Anthropic 原生 Messages、OpenAI 原生 Responses、现有 Chat Completions 兼容层加固；共享合法历史与完整工具事务，扩展 `default` / `summary` 路由并落地 `fast` / `planning` / `execution` 显式场景选择，提供结构化思考事件基础；小模型意图分类留待后续 | Core + CLI 增量 |
| **v0.0.5** | **技能体系与过程输出折叠**（已发布；[发布说明](releases/v0.0.5.md)，[验收记录](verification/v0.0.5.md)） | 有界 SkillRegistry、按需加载、受控资源、来源落盘与只收紧权限；`/skills` / `/skill`、技能名 Tab、Ctrl+O、完整详情重定向；[迁移说明](migration/v0.0.5.md) | Core + CLI 增量 |
| **v0.0.6** | **MCP 生态扩展**（已发布；[发布说明](releases/v0.0.6.md)，[验收记录](verification/v0.0.6.md)，[迁移说明](migration/v0.0.6.md)） | 独立包接入 Stdio 与 Streamable HTTP；工具按 source 原子上下线、run 稳定声明与即时撤销，启动和调用分别授权；Prompt 可搜索并由固定 `/prompt` 入口调用；缓存压缩专项另行排期 | `@kiturone/kapibala-mcp` |
| **v0.0.7** | **会话增强与多智能体**（已发布；[发布说明](releases/v0.0.7.md)，[验收记录](verification/v0.0.7.md)，[迁移说明](migration/v0.0.7.md)） | 基于 v0.0.3 的独立会话、Envelope 因果 `parentId` 与基本 SessionManager，增强跨项目全文检索、历史分叉（DAG 树）、归档与子代理任务树观测；清理 Core 对全局 `process.cwd()` 的隐式依赖，强制显式 `workspaceRoot`；再接入 `spawn_agent`、父子追踪和角色模型绑定，子代理权限只继承或收紧。Worktree 物理隔离、审批冒泡与任务树 Token 分层账本明确未交付 | Core + 宿主增量 |
| **v0.0.8** | **产品化终端体验**（已发布；[发布说明](releases/v0.0.8.md)，[验收记录](verification/v0.0.8.md)，[迁移说明](migration/v0.0.8.md)） | 现代终端守护（ConPTY/CSI-u 拼包、Bracketed Paste 隔离、异常自愈恢复）、共享前端纯展示模型（`@kiturone/kapibala-cli/view-model` 导出，0 Node 依赖，WeakMap 缓存）、宿主桥接中枢与防抖分发、全量 Slash 命令结构化解耦（CommandOutput 统一输出，check-cli-boundary 门禁）、多任务状态观察（subscribeTaskChanges） | CLI 内部模块增量，不新增包 |
| **v0.0.9** | **本地客户端契约与发布前加固**（已于 2026-10-21 发布；[发布说明](releases/v0.0.9.md)，[验收记录](verification/v0.0.9.md)，[迁移说明](migration/v0.0.9.md)） | 版本化 wire DTO、双向审批与控制信令、本地守护进程和受控本地传输（面向 CLI / Daemon / 桌面 IPC 通用通信契约）；已实现有界快照、审批与宿主隔离；Linux 与 Windows CI 全量门禁已通过，Windows ACL/进程树与 Node 20 等平台验收仍待补齐。桌面/Web/移动多端及远程传输待契约稳定后逐步交付 | Core + 本地宿主适配 |
| **v0.0.10** | **阶段性整合版本**（已于 2026-10-23 发布；[发布说明](releases/v0.0.10.md)，[技术方案](design/003-v0.0.10-stable-integration.md)，[验收记录](verification/v0.0.10.md)，[迁移说明](migration/v0.0.10.md)，[SDK 兼容性说明](sdk-compatibility.md)） | 稳定已交付的 Core 公共 API、事件协议和本地客户端契约：显式工作区身份、宿主级写租约与父子协调器传递、类型化错误与取消语义、按方法具体化的客户端结果与整个连接的恢复单位；新增 `verify:compat` / `verify:platform` / `verify:soak` 三类门禁。不新增客户端类型或运行时子系统；Node 20、Windows 跨用户 ACL/ConPTY、POSIX PTY、双解释器进程树及 release 长跑已在同一发布 SHA 上通过并获维护者审核 | CLI + Core SDK + 扩展包 |
| **v0.1.0** | **桌面 Harness（Electron；2026-11-14 以未签名个人自用版发布，[发布说明](releases/v0.1.0.md)）** | 基于现有 Core、MCP 与共享 ViewModel，采用单个 utilityProcess Agent Host、受控 IPC 与 React 界面；交付项目/模型配置、历史对话、工具展示、审批取消、多会话（重命名/置顶/归档/删除）及 macOS arm64 测试包；签名与公证**不是 v0.1.0 发布前置**（见下节），详见[功能与开发方案](design/004-v0.1.0-desktop-harness.md)与[视觉精修](design/006-desktop-visual-refinement.md) | 私有桌面应用包 `packages/desktop`，不新增 npm 发布包 |
| **v0.1.1** | **桌面四平台自动打包修复**（已于 2026-11-15 发布；[发布说明](releases/v0.1.1.md)） | 未签名测试包改由 `release.yml` 的 `desktop-unsigned` 作业在四个原生 runner 上自动生成并上传同一 Release，另有 `desktop_only` 手动补跑入口；修复三处干净机器才暴露的打包缺陷（`--offline` 解析不了 registry 元数据、工作区成员名单硬编码、Windows e2e 路径断言）。实际交付 mac arm64 / mac x64 / Linux x86_64 三平台，Windows 安装副本 smoke 在全新安装首启时超 30 秒被判死连接（v0.1.2 修复） | 桌面发布链路增量，无新功能 |
| **v0.1.2** | **Windows 安装副本挂死与受限 PATH 阻断修复**（已于 2026-11-15 发布；[发布说明](releases/v0.1.2.md)） | 修复两个确定性失败：① 8.3 短名 `~` 的 URL 编码不一致致控制端口永不投递（`normalizeUrl` 比较前统一规范化）；② 受限 GUI PATH 下 `detectShell` 抛错阻断 `session.create`（宿主 `registerBuiltinTools` 解释器降级为惰性 fallback）。另含冷启动握手兜底 30s→90s、preload 故障投递修正、Release 附件命名简化与 smoke 诊断产物。⚠️ npm 三包在 shell 修复前发布且不可覆盖，Release 四平台安装包已用修复提交重建（tag 前移），修复随 v0.1.3 进 npm | 桌面 + 宿主修复增量 |
| **v0.1.3** | **跨会话引用、可续聊委派与桌面模型管理**（已于 2026-11-20 发布；2026-11-16 按 `aigc` 开源副本逐条核实后重排，见[设计 007 §0](design/007-v0.1.3-cross-session-reference-and-delegation.md)；分支 Verify 全绿，run [44698746827](https://github.com/tedburner/kapibala/actions/runs/44698746827)；Release run [44711148909](https://github.com/tedburner/kapibala/actions/runs/44711148909) 发布 npm 三包与四平台桌面测试包） | 交付分 **MVP + 增强项** 两档：MVP = 引用 CLI 闭环（R0.1–R0.4、R1.1）+ 派发 Core/CLI（D0.1–D0.3、D1.1–D1.2、D2.1、D4.1 最小保留：上限 20 + 手动删除）+ 工具显示名与行结构（U1.1、U1.2；U1.4 无 hover 兜底为准 MVP）；增强项失败只回退该项、不阻塞发布（压缩降级、`branchWithSummary`（可能再次顺延，不作承诺）、桌面 mention、桌面委派可见化、D4.2 LIFO 淘汰与闲置清理）；工具行增强组 U1.3 / U1.5 / U1.6 **整组判定**，未完成则整组顺延 v0.1.4，U1.7 与 D3.2 绑定随后者版本发布。跨会话引用：同项目桶内把其它会话（含本会话其它分支）的历史消息作为冻结快照引入当前会话，宿主经 `runPreparedTask` 注入带溯源头的引用块（源会话 + `recordId` + 角色 + 时间戳 + 正文片段）并随 user 消息落盘，Core 新增只读不取锁的会话读取 API，CLI `/quote` 已交付，桌面端 mention 弹层与 `branchWithSummary` 属增强项、未交付；多任务派发：委派会话升级为用户可见、可续聊的一等会话（`spawn_agent` detached 保留预算、`send_agent` 续聊、requestId 幂等、「委派名 · 父会话名」命名），CLI `/delegate` `/delegations` 用户级派发与委派会话面板已交付，桌面委派可见化（D3.x）未交付；单条/单轮引用预算上限与压缩投影保留溯源头已交付，压缩降级未交付；共享件：工具显示名统一（宿主层 `host/ui/tool-presentation.ts` 显示名表，经 `ViewTool.displayName` 下发，CLI / 桌面 / `/mcp` 同口径，新增内置工具漏登记即门禁失败），并完成工具行信息层级与无 hover 操作兜底（U1.2 / U1.4）；结果预览与失败态、动词加对象 chip、运行耗时与最后活动（U1.3 / U1.5 / U1.6）完成则交付，否则整组顺延 v0.1.4，子代理嵌套内联（U1.7）跟随 D3.2。另携带 v0.1.2 的 shell 兜底修复进 npm（消除 tag/npm 分叉）。跨项目桶引用、活引用、跨 Harness 托管、Worktree 隔离、编排画布明确未交付。另随本版分支交付：设置页厂商分组与模型级启停（测试连接 / 启用停用 / 删除，Ollama 默认停用）、桌面 HTML 预览与 Markdown 图片渲染、会话锁自愈（pid 复用识别与死锁清扫）、host 模型探测、Auto 模式只读命令放行与会话级批准缓存、shell 大输出迁全局受管目录（`~/.kapibala/tool-results/`，项目目录零运行时产物）、沙箱只读豁免、CLI 启动优化与 dev userData 隔离；本地 wire 保持 1.0 | Core + CLI + 桌面增量 |
| **v0.1.4** | **会话级监视、资源管理、右侧信息面板、任务面板与权限重做（七份设计 / 五组）**（已于 2026-11-24 发布；[发布说明](releases/v0.1.4.md)，[迁移说明](migration/v0.1.4.md)；分支 Verify run [45182447665](https://github.com/tedburner/kapibala/actions/runs/45182447665)、main Verify run [45199417032](https://github.com/tedburner/kapibala/actions/runs/45199417032)、Release run [45312764353](https://github.com/tedburner/kapibala/actions/runs/45312764353) 全绿并发布 npm 三包与四平台桌面测试包；2026-11-22 / 2026-11-23 两轮全量代码评审问题均已修复并补回归，历史评审快照见 [评审记录](verification/v0.1.4-code-review-2026-11-22.md)；七主题全量纳入本版，**版本级设计：[014](design/014-v0.1.4-version-design.md)（定稿）**，七份主题文档：[008](design/008-v0.1.4-session-watch.md)、[009](design/009-v0.1.4-skills-management-and-import.md)、[010](design/010-v0.1.4-session-evidence-dashboard.md)、[011](design/011-v0.1.4-mcp-management-and-release-updates.md)、[012](design/012-v0.1.4-artifact-preview.md)、[013](design/013-v0.1.4-task-panel-and-composer-status.md)、[016](design/016-v0.1.4-permission-model-rework.md)；本地 wire 改为整数 `PROTOCOL_VERSION = 2` + 能力集合（旧 `{major,minor}` 客户端握手即失败）；桌面正文与思考块同步升级至 `streamdown` 生态。统一归纳、依赖与推进顺序见下方「v0.1.4 统一规划」） | 主题一「会话级监视」：把「等外部条件」从模型轮询升级为宿主侧监视 + 完成通知驱动续跑——新增全局控制记录 `watch_state`（五处同步、重启可恢复），两类触发源（文件变化 / localhost 端口就绪；设计初稿的「本会话子进程退出」`process_exit` 经评审摘除，顺延至后续后台增强版本 v0.1.7+ 以子进程句柄接线），触发后以 `role: 'user'` 背景消息落盘并自动续跑一轮（空闲投递、每分钟最多 1 次；`watch_state` 存 `lastSeenAt` 水位，恢复只补一条简报，仅持会话单写者锁的宿主投递）；模型侧 `watch_start` / `watch_cancel`，用户侧 `/watches`，协议 `watch/list` / `watch/cancel`。不接入 webhook 与 CI 状态源，不做跨会话唤醒。主题二「技能管理与导入」：技能只从自有根读写，**不做兼容根长期读取**（维护者 2026-11-16 决策）；补技能生命周期事件与 `/skills inspect` 诊断，新增管理界面**从其它 Harness 单个或全部导入**——一次性拷贝进自有目录，导入前预览、默认跳过同名冲突、剥离 `context: fork` / `model` / `hooks` 等不支持字段并诊断、写 `.imported-from.json` 溯源，导入后不自动同步。技能运行时修饰（model / effort / autoinvoke）、`context: fork` 执行、远程分发安装均后置，不承诺版本。主题三「会话看板」：按会话聚合变更行数、引用来源、MCP 调用与委派任务四分区 + 头部摘要行（010，终审稿）。主题四「MCP 管理与分发更新」：`/mcp` 配置增删改与跨 Harness 导入（CLI `/mcp import` 与桌面管理区块）、MCP server 执行改为逐服务器批准 + 配置摘要（配置变更即重新待批，未批准不启动）；未签名口径下的 GitHub Releases 版本检查与手动安装提示（011，终审稿）。另承接 v0.1.3 未完成的工具行增强组（U1.3 / U1.5 / U1.6 整组顺延，含 U1.8 分组汇总评估）。主题五「右侧产物预览」：`write_file` 成功写入图片产物时投影到既有右侧 dock 自动预览一次，工具行保留常驻 chip；路径按固定允许根校验（工作区 / OS 临时目录两根，整根排除 `~/.kapibala` 凭据区；「固定应用目录」因 PathSandbox 限制 `write_file` 于工作区内而不可达，实现为更严子集）；不做多面板 tab 与远程产物（012）。主题六「任务面板与输入区状态」：新增 `todo_write` 会话任务清单（四态含 `cancelled`、历史重算 + 压缩保护、无锁落盘，不落新记录类型），桌面输入框上方任务进度 pill 与浮层、下方状态条（空间 / Git 分支 / 上下文），CLI `/todos` 同口径（013）。主题七「权限模型重做」：三档保留 `Approval` / `Auto` / `FullAccess` 三个预设，内部按「沙箱边界 × 询问策略」两轴组合；命令分级从程序白名单改为风险类别（`read` / `workspace-write` / `vcs-write` / `network` / `destructive` / `escape` / `unknown`），实测 Auto 放行率从 8/27 提升到 ≥17/27；新增 `.git/hooks`、`.git/config`、`.env*`、`.envrc`、`.kapibala/**` 可解析写法硬禁区（直接拒绝、不产生审批），审批记忆扩展为 session / project / global 三级并加 `maxClass` 防前缀跨类越权（三级记忆 + `maxClass` 与规则页为 P1 顺延至 v0.1.7，P0 规则表为精确匹配，会话批准指纹绑定脚本目标摘要）。边界采用轻围栏，不做 OS 级沙箱与内核网络隔离（016，2026-11-21 完成专项评审、决议见 016 §13；P0 及两轮评审收口已完成，残余限制见 016 §11） | Core + CLI + 桌面增量 |
| **v0.1.5** | **开放外部代理工作台：通用 ACP 生态与原生 CLI 直连**（已于 2026-11-27 发布；[发布说明](releases/v0.1.5.md)，[迁移说明](migration/v0.1.5.md)，**版本设计：[015](design/015-v0.1.5-acp-external-harness.md)**，**本机实测：[M0 Spike](verification/v0.1.5-external-harness-spike.md)**） | 在宿主层新增独立「外部代理（External Harness）」会话域与桌面设置页全图形化管理：统一 `ExternalHarnessDriver` 下挂四套零 SDK 轻量传输驱动——① **`acp` 通用驱动**（覆盖原生内置 ACP 的 `agy acp`、`opencode acp`、`dsh --profile acp`、`omp acp`、`qodercli --acp` / `qoderclicn --acp`、`traecli acp serve`、`gemini --acp`、`qwen --acp`、官方 ACP Registry 静态模板与任意第三方 `Local ACP Command`）；② **`claude-cli` 原生直连驱动**（直连本机 `claude` 双向 `stream-json` + `stdio` 审批，零桥接包开销）；③ **`codex-app-server` 原生直连驱动**（直连本机 `codex app-server` JSON-RPC lite 双向审批与恢复）；④ **`pi-rpc` 原生直连驱动**（直连本机 `pi --mode rpc` + 宿主受管只读审批守卫扩展，完整闭环 `extension_ui_request` 人工审批与 `--session-id` 恢复）。内置预设按本机安装状态智能默认启停（未安装默认不启用）；新对话与本地/外部历史会话统一采用三栏代理/模型/推理强度（Effort）选择器（`config-cache.json` 本地缓存与手动刷新、下一轮生效暂存、跨代理 `<conversation_handoff>` 上下文接力）并在每轮回答尾部常驻展示当轮模型与推理强度。桌面设置弹窗新增左栏 **「外部代理」** 一等标签页（图形化启停、一键检测连接与刷新缓存、路径/参数/`envFrom` 变量名覆盖、目录模板填充与自定义 ACP 增删改测，与 CLI `/external` 同源）。Windows 全程 `shell: false` 静态解包三形态 `.cmd`（`.exe` / `.js` / shebang）并补 GUI 安装目录兜底；结算时落盘有界脱敏只读展示快照（`~/.kapibala/external/snapshots/`，160 条 / 680 KiB）与 `resumable` 四项门禁 + `configDigest` 连续性校验解耦；本地 wire **保持整数 `2`**（新增能力 `external-session`），桌面走独立 `contracts.ts` `external.*` IPC；Core 公共导出零破坏性变更、不新增 npm 发布包 | Core 小幅改进 + Host + CLI + 桌面增量 |
| **v0.1.6** | **Git Worktree 并行隔离、文件级检查点、桌面委派、右侧工作台与模型请求自动重试**（已于 2026-11-30 发布；[发布说明](releases/v0.1.6.md)，[迁移说明](migration/v0.1.6.md)，**版本设计：[018](design/018-v0.1.6-version-design.md)**，**UI 2.0 架构规范：[017](design/017-ui-v2-workbench.md)**） | 补齐本地 `/delegate` 子代理与外部 ACP 会话同仓库并行所需的物理隔离与代码可逆底座，并完成桌面 UI 2.0「墨工坊」全量重构（彻底卸载 `@cloudflare/kumo`）：① **Git Worktree 托管**：新建本地会话、`spawn_agent(isolation: 'worktree')`、`/delegate --worktree` 与外部代理会话均可自动创建 `~/.kapibala/worktrees/<4hex>/<repo>` 受管工作树分支（4 步 `.git` 双向回链继承项目信任、Windows Junction 安全清理、先工作树内预合并再主分支 `--ff-only` 冲突隔离合并）；② **Shadow Git 工作区检查点（Checkpoints & 全量 Diff）**：在 `~/.kapibala/checkpoints/` 维护零 `.git` 污染侧挂快照库（`alternates` 零拷贝预热、非 Git 普通目录兜底、三层未跟踪预算、5s 前置采样熔断），支持本地 `regenerate` / `/branch --restore-files` 与工作台按归因路径三路冲突预检回滚，并为外部代理与 `run_command` 提供整轮真实文件 Unified/Split Diff；③ **协同收口**：落地子代理审批向父会话冒泡（含后台 `detached` 子代理延迟审批与等待审批暂停超时）、桌面侧栏委派层级树与运行收件箱（`D3.x` + `U1.7`）、桌面 `@` 双模文件与跨会话引用弹层（`R3.x`）、压缩引用溯源索引（`R2.1`）及跨分支摘要 `branchWithSummary`（`R2.2`）；④ **UI 2.0 墨工坊、五标签右侧工作台与保活终端**：全量自建零第三方预设 UI 库原语体系（`src/renderer/ui/`，单文件 `≤ 450` 行），落地左栏 `NavigationRail`、单一 `SessionStage`、内联 `ApprovalDeck` + `LiveStatusStrip` + `OmniComposer`、壳内八分组 `SettingsStage` 与右侧可拖拽五标签工作台（`变更` / `预览` / `文件` / `终端` / `详情与证据`，含统一文件预览、本机回环端口预览与 `node-pty` 保活终端），CLI 同步统一语义配色与符号表；⑤ **模型请求自动重试**：Core 落地指数退避 + `Retry-After` 解析 + `90s` SSE 分块空闲看门狗 + 配额耗尽快速失败 + `stream_reset` 半截输出原子清理（保留已完成工具结果不重放）；本地 wire 保持整数 `2` 不变（新增能力 `'references'`、`'retry'`、`'checkpoint'`、`'worktree'`） | Core + Host + CLI + 桌面增量 |
| **v0.1.7** | **全栈系统日志升级、上下文透明看板、多模态视觉输入、效率与交互工具、权限规则 P1、Hooks / 进程监视与 `AGENTS.md` 标准补齐**（已发布；[发布说明](releases/v0.1.7.md)，**版本设计：[019](design/019-v0.1.7-version-design.md)**） | 先行补齐覆盖全仓五包的系统日志与审计底座，再全面打磨自研 Harness 编码体感与确定性治理：① **全栈系统日志与桌面诊断监控台**：扩展结构化 `LOG_DOMAINS` / `process` 与模块化脱敏 `SAFE_FIELDS_BY_DOMAIN`，一次性消除外部代理、工作树、检查点、监视器、MCP、保活终端及桌面三进程（`main` / `agent-host` / `renderer`）65% 的日志盲区，升级 CLI `/logs` 多维过滤与桌面 `DiagnosticsPage` 实时日志检索/导出面板，并新增 `check-observability` AST 静态门禁强制后续所有新功能同步接入日志；② **右侧工作台第 6 标签「上下文」看板与精细计费**（对标 `dsh-context`）：补齐 Anthropic 自动 `cache_control` 断点、三套协议缓存读写防双计账本与模型定价目录（`BUILTIN_CATALOG_VERSION = 6`），落地单会话 8 维 Token 构成环形图、TTFT/思考/回复/工具耗时与 `tok/s` 吞吐率、窗口压力堆叠条、DNA/分类上下文浏览器及**父子任务树（编队）费用汇总**；③ **效率与交互工具集**：共享原子编辑内核落地 `apply_patch`（V4A 4 级模糊定位）+ `multi_edit` 并按模型族自动切换暴露、下沉零依赖 SSRF 防护落地受控只读 `web_fetch`、新增结构化交互提问卡 `ask_question`；④ **多模态图片输入闭环**：基于 `~/.kapibala/blobs/` 内容寻址与字节魔数校验落地 `ImageBlock`（`png/jpeg/gif/webp`），适配三套模型协议（含 Chat Completions 工具读图拆帧与非视觉模型防崩降级）、`read_file` 看图及桌面剪贴板截图粘贴、拖拽与 `@图片`；⑤ **权限规则 P1 与低危同类合并**：落地 [016](design/016-v0.1.4-permission-model-rework.md) P1（`session / project / global` 三级审批记忆、`maxClass` 防前缀跨类越权、项目摘要确认与桌面原生规则视图）及 `P2.1` 同批同类低危审批折叠合并；⑥ **确定性自动化与 `AGENTS.md` / `.agents` 国际标准补齐**：落地独立 `.kapibala/hooks.json` 四事件钩子、[008](design/008-v0.1.4-session-watch.md) `run_command` 后台句柄 / `process_exit` 退出自动唤醒监视，补齐同目录 `AGENTS.override.md → AGENTS.md → AGENT.md → CLAUDE.md` 单胜出回退、全局 `~/.agents/AGENTS.md` 回退、文件工具访问子目录时经 `<nested-instructions>` 按需动态注入嵌套指令（零 Prompt Cache 失效），并将 `.agents/**` 纳入工作区写硬禁区；⑦ **桌面首页、额度与自定义多模型勾选**：Logo 和工作区文案居中，输入框靠底，可从输入框打开 [Antigravity 额度](design/017-ui-v2-workbench.md#外部代理额度)；自定义服务商支持拉取 `/models` 后多模型批量勾选保存（共享单份密钥、按端点去重，取消勾选已有模型仅停用并从输入框隐藏）。本地 wire 保持整数 `2` 不变 | Core + MCP + Host + CLI + 桌面增量 |
| **v0.1.8** | **`.agents` 开放共享、设置中心重构、自定义 Agent、技能 K2–K4、长程上下文/记忆/洞察、轻量 LSP 与双向 ACP 编排**（已于 2026-12-07 发布；[发布说明](releases/v0.1.8.md)，**版本设计：[020](design/020-v0.1.8-version-design.md)**） | ① **`.agents` 全栈开放共享、多实例信任账本与桌面设置中心 IA 重构**（轨道 F）：正式确立「开放标准 `.agents` 四层共享发现 + 厂商私有目录一次性显式导入」双轨制，原生发现并贡献项目/全局 `.agents` 下的 `skills`、`agents`、`mcp.json` 与纯声明式 `plugins` 资产包（零任意代码执行）；资源来源拆分为 `scope / origin / resourceId` 三维，`TrustDigestsStore` 升级 v2 支持逐插件/逐 LSP 独立摘要门禁；桌面 `SettingsStage` 升级为 **4 大分组（`通用` / `智能体` / `工作流与代码` / `数据与运维`）+ 顶部搜索 + 14 个独立子页**；② **声明式自定义 Agent 与互斥双派生路径**（轨道 C）：四层发现链 + 插件贡献，运行时严格经 `deriveChildPolicy` 与父策略逐轴求交，显式区分普通派生（支持 `omitProjectInstructions` 与模型/工具裁剪）与缓存 Fork 派生（`forkContext: true` 与覆写选项互斥、工具声明与执行授权分离、满足服务端前缀复用条件），打通 `spawn_agent`、`/delegate --agent`、桌面 `@<agent>` 与 `.claude` / `.opencode` / `.codex` 一键导入；③ **技能体系收官（[009](design/009-v0.1.4-skills-management-and-import.md) K2–K4）**（轨道 D）：落地 `model`/`effort` 受控覆写与零额外 LLM 调用的本地词法自动激活提示；基于 `prepareSpawn` + `onCommitted` 两阶段非阻塞事务落地 `context: fork` 隔离执行（立即受理，终态走 outbox/inbox）；复用连接级 IP 固定下载器与双层有界 USTAR tar 解压（归档扫描与所选技能提取预算分离）落地远程 GitHub 安装/升级/卸载；④ **四级长程上下文引擎、用户级 `MEMORY.md` 与幂等可重建 7 天洞察**（轨道 B）：升级 `ContextManager`（L1 扩展微剪枝 → L2 后台空闲预摘要 + `<background-work>` 保活 → 增强既有溢出恢复并要求估算输入 Token 严格下降），落地用户级 `~/.kapibala/projects/<project-key>/memory/MEMORY.md`（200 行 / 25 KB 双上限 + 主题笔记），上线跨进程锁 + `attemptId` 幂等可重建每日统计索引驱动的桌面左栏 7 天热力/费用/工具洞察大盘与 CLI `/stats`；⑤ **轻量 LSP 写后被动诊断闭环**（轨道 A）：零依赖 `Content-Length` JSON-RPC 宿主语言服务器按需托管、串行文档版本新鲜度校验（超时不伪造“检查通过”）与逐服务器摘要安全门禁，写盘后附回紧凑 `<diagnostics>` 编译/类型报错；⑥ **零依赖 `kpbl acp` Server 与全强制 Worktree 跨引擎混合派发**（轨道 E）：复用 `NdjsonChannel` 手写零 SDK ACP v1 Server（含 `session/new`/`load` 携带 `mcpServers` 的校验/信任引导/审批挂载），新增宿主桥接工具 `delegate_external` 首版全量强制独立 Worktree 隔离、显式人工确认与单代理并发上限 `1`（内置 `antigravity` 预设锁定 `allowProgrammaticDispatch: false` 对齐第三方服务条款），安全回传脱敏摘要与 Diff。本地 wire 保持整数 `2` 不变 | Core + MCP + Host + CLI + 桌面增量 |
| **v0.1.9** | **跨平台 OS 内核沙箱、自主审批升级、一等自动化定时任务、无头流、远程 MCP OAuth 2.1、底座性能/瘦身与桌面 UI 2.0 深度优化**（已于 2026-12-10 发布；[发布说明](releases/v0.1.9.md)，**版本设计：[021](design/021-v0.1.9-version-design.md)**） | ① **纵深内核沙箱与自主审批升级**：落地三平台真实 OS 隔离（macOS Seatbelt / Linux `bwrap` / Windows 独立 Rust Restricted Token Helper），将 `Auto` 升级为「沙箱内工作区命令默认放行 + 撞墙提权审批」并补齐无头 `dontAsk` 策略；② **一等「自动化 / 定时任务」模块与 CI/PR 监视**：桌面左栏独立「自动化」主视图 + 宿主跨进程锁 Cron 调度器（立即试跑、single-flight 互斥、自动 Worktree 隔离、防自繁殖、历史执行收件箱）+ `cron_*` 工具 + CLI `/cron` + [008](design/008-v0.1.4-session-watch.md) v2 `ci_status` 监视唤醒；③ **无头流与远程 MCP OAuth 2.1**：落地 `--output-format stream-json` NDJSON 契约与预算/轮次上限（GitHub Action 留作外部独立插件消费），补齐远程 Streamable HTTP MCP 的 OAuth 2.1（RFC 9728/8414、PKCE S256、DCR、回环/手动回调与 `IssuerChanged` 校验）；④ **工程底座性能跃升与净代码瘦身（轨道 E）**：落地 `SessionStore` 缓存/增量索引/微批刷盘、`CatalogIndex`、异步 `git`/FS 探测与增量历史投影（本地热路径提速 10x–1,000x），零功能删减净削减 14,000–19,000 行冗余代码并清零生产源码 64 处类型逃逸；⑤ **桌面端 UI 2.0 深度优化（轨道 F）**：修复 11 项 P0 显性缺陷（浅色 Shiki 高亮、设置侧栏未定义令牌、技能成功红条、Worktree 禁用条件、上下文图例、工作区点击与 Diff 锁死等）、治理 7 项流式重渲染与大列表虚拟化、重排命令面板 / `/` 补全 / 启动台 / 工作台 `+` 菜单与设置导入交互、补齐 IME 组合态/键盘焦点/WCAG AA 对比度与全量双语 i18n，并收口 CSS 死规则/`--kpbl-z-*` 层级令牌与 450 行模块余量。桌面暂维持未签名测试包口径；本地 wire 保持整数 `2` 不变 | Core + MCP + Host + CLI + 桌面 + Windows Sandbox Helper |
| **v0.1.10** | **MCP OAuth 凭据存储与刷新事务修复（补丁版）**（已于 2026-12-10 发布；[发布说明](releases/v0.1.10.md)） | 桌面端与 CLI 统一改用 `~/.kapibala/mcp-oauth/` 下 `0600` 明文隔离凭据存储，移除 Electron `safeStorage` / 系统钥匙串链路，修复未签名 macOS 包首启钥匙串弹窗与启动阻塞；历史加密凭据以 `encrypted_by_desktop` 状态提示，并由显式重新登录覆盖重建；修复刷新事务写回被并发退出或重新登录覆盖的竞态，以及桌面端动态客户端注册失败时的回环回调端口泄漏。本地 wire 保持整数 `2` 不变 | 补丁增量，无新功能 |
| **v0.1.11** | **桌面远程访问与手机伴侣**（待实机验收；[发布说明](releases/v0.1.11.md)，[详细设计](design/022-v0.1.11-remote-access-design.md)，[开发计划](superpowers/plans/2026-12-11-v0-1-11-remote-access.md)） | 桌面支持局域网、Tailscale 及自部署 Relay，包含 Noise NK 邀请配对、独立远程窗口、续聊和单次审批。移动端 Expo 应用支持直连。CLI 保持本地模式 | 手机 App 需在 `apps/mobile` 单独安装构建。Cloudflare 实际部署与跨网络双机验收待完成 |
| **v0.1.12** | **桌面打包版本同步补丁**（已发布；[发布说明](releases/v0.1.12.md)） | 将 `@kiturone/kapibala-protocol` 纳入发版版本同步清单与 `validateRelease` 7 包校验，修复桌面安装包打包阶段 `WORKSPACE_VERSION_MISMATCH` 问题并补齐回归测试 | 补丁增量，无新功能 |
| **v0.1.13** | **Local Daemon、统一增量事件流、多线路自动切换与移动端 Relay 闭环**（已发布；[发布说明](releases/v0.1.13.md)，[设计 024](design/024-v0.1.13-version-design.md) 承接 [草案 023](design/023-v0.1.12-local-daemon-refactor-design.md)） | ① Daemon 独立守护、按窗口单次签票、托盘常驻，审批与运行脱离窗口。② 原生及四类外部代理先合并再提交，按 `epoch + seq` 恢复，统一远程脱敏、字节分页与订阅级 `timeline.resyncRequired`。③ 共享 `ClientRuntime`，平台隔离凭据与网络，三线路共存，按 `LAN > Tailscale > Relay` 回退及切回，切线先核对在途写入回执。④ 移动端 Relay、三线路邀请及前台同步。远程应用 v2 独立协商，旧配对可迁移，CLI 本地 wire 保持整数 `2`。分别验收桌面安装副本、双端导出与实机跨网。 | Core 公共导出兼容 + Host + Protocol + 新私有包 `packages/client` + 桌面 + 移动端 |
| **v0.1.14** | **桌面工作台审阅闭环、会话快捷管理与架构收口**（已于 2026-12-22 发布；[发布说明](releases/v0.1.14.md)，[设计 025](design/025-v0.1.14-version-design.md)） | ① 侧栏会话行 hover/聚焦直出「直接归档 + `···`」按钮（无默认确认弹窗 + 5s Undo Toast + 已归档视图，原生与外部代理会话统一支持），补齐项目排序、外部编辑器/资源管理器打开与会话导出 Markdown/HTML；② 右侧 Diff 行级批注一键回传 Agent、轻量化 Git 操作（暂存/丢弃确认/切分支/提交）与 ✨ AI 生成提交信息（仅填草稿，人工确认提交）；③ 长会话右缘刻度定位轴、回答级修改摘要条与预览面板元素拾取（沙箱内置脚本 + Main 受控 loopback 子帧只读注入）；④ 落地 v0.1.13 审查 5 项 P2/P3 交互打磨；⑤ 落地客户端写入回执持久化 `PendingReceiptStore` 与归档预览 E2E 并发稳定性加固（`external.snapshotChanged` 与 `followTimeline` 保留向后兼容）。Core 公共导出兼容，CLI 本地 wire 维持整数 `2` | Host + Client + 桌面增量 |
| **v0.1.15** | **多 Agent 协作流、模型弹性池、本地隐私脱敏与外部通道**（已于 2026-12-24 发布；[发布说明](releases/v0.1.15.md)，[设计 026](design/026-v0.1.15-version-design.md)） | ① 旁路 Ask（`/btw` 与桌面 `SideAskPopover`）、`/advisor` 与 `/handoff`（支持 `--external` / `--worktree`）及本机 Claude Code / Codex 原生历史只读发现与一次性导入；② 发往模型前的本地透明隐私脱敏（HMAC 确定性占位符 + 流式/工具参数无损回填、原值纯内存零落盘、Fail-Closed 拦截、项目层不可弱化、桌面离线试测与「上下文」看板实时命中卡片）；③ 同 Provider 多账号额度池与自动故障转移、`/balance` 余额查询、`models.dev` 目录刷新与一键非覆盖补全、纯文本模型前置视觉桥（Vision Bridge + 隐私联动门禁）；④ 飞书长连接 / Slack Socket Mode 机器人双向对话桥接与基于 `gh` CLI 的 GitHub Issue/PR 工作台（写操作强制草稿与人工确认）。旧桥接（`external.snapshotChanged` / `followTimeline`）摘除顺延 `v0.1.16`；SSH 远程开发暂不纳入规划 | Core 公共导出兼容 + Host + CLI + 桌面增量 |
| **v0.1.16** | **跨项目引用、多 Agent 受限审查与桌面交互顺滑度升级**（已于 2026-12-26 发布；[设计 027](design/027-v0.1.16-version-design.md)，[发布说明](releases/v0.1.16.md)，[M0 真实 CLI 实测](verification/v0.1.16-runtime-sandbox-spike.md)） | ① **跨项目引用**：以全局 `trustedProjects` 为唯一跨项目授权边界，`sourceProjectKey` 不透明标识与 `untilRecordId` 冻结截止锚点；`@` 综合补全在输入关键词后检索全部已信任项目（跨项目候选仅显示标题与项目名）；支持从 OS / 右侧文件树拖拽文件、在源码视图选行生成 `@path#L10-L25` 胶囊，跨项目文件由 Host 锁内校验并与当前项目联合脱敏；外部代理的引用拼接由渲染层下沉到 Host。② **受限隔离代码审查**：Shadow Git 前后快照（`B → Si`）构建净差异审查包；Claude Code `review-isolated` 无工具档位（`--tools ""`、`--strict-mcp-config`，Hooks / 技能 / 斜杠命令全禁）叠加协议层 Fail-Closed 熔断；`CollaborationRun` 持久化状态机（最多 3 审 2 修、崩溃对账不重放、报告解析失败不扣轮次、快照过期双出口）；时间线审查轮次卡片与右侧 Diff 行内问题卡（采纳 / 驳回 / 回传修复）；CLI `/review`。③ **桌面交互**：外部会话重命名，以及工作台标签恢复、底栏稳定禁用态、`@` 弹层与模型选择器键盘导航、取消切换、排队编辑无损合流。另随版交付 `web_fetch` 正文提取（`extract_mode`，Core 新增受控运行时依赖 `webxtract`）。本地 wire 保持整数 `2`（新增能力 `cross_project_references`、`collaboration_review`）。发布前修复审查徽标假绿与自动审查启动失败静默（事故 I-02、I-03）；对照设计核实的其余已知缺陷：桌面端默认「本轮改动」与「指定提交」范围的审查不启动（现以「审查异常」卡片写明原因）、「未提交变更」范围的快照库落在项目目录内、「方案评审」送审用户输入而非模型回复、「立即委派」不委派，详见 [027 §8](design/027-v0.1.16-version-design.md#8-实施状态核对2026-12-26)；`v0.1.15` 预告的旧快照桥接摘除再次顺延 | Core 公共导出兼容 + Host + Protocol + Client + CLI + 桌面增量（移动端与 Relay 本版零改动） |
| **v0.1.17** | **协作审查闭环、跨端状态账本、GTD 多代理分诊与两层式 AI 审批守卫**（已于 2026-12-26 发布；[设计 028](design/028-v0.1.17-version-design.md)，[发布说明](releases/v0.1.17.md)） | 清零 `v0.1.16` 审查与跨项目引用缺陷（D1–D7，事故 I-05）；交付 `@kiturone/kapibala-client` `ThreadStateLedger` 与 60ms `StreamCoalescer`、桌面增量封口 Markdown 渲染、GTD 六桶分诊收件箱与稀疏账本、双栏分屏容器、队列重排/Steer 控件与两层式 `Auto-Review` 守卫及离线底线试测沙盒 | Core 公共导出兼容 + Host + Client + 桌面 + 移动端 |
| **v0.1.18** | **全链路接线收口、流式消息合流与内嵌 CDP 浏览器面板**（已于 2026-12-27 发布；[设计 029](design/029-v0.1.18-version-design.md)，[发布说明](releases/v0.1.18.md)） | ① 完成 `Auto-Review` 实时审批、Layer 2 只读副模型裁决与时间线徽标、双栏分屏拖拽/菜单/独立订阅、Core/Desktop/CLI `run/steer` 运行中纠偏、GTD 账本持久化与桌面 `DesktopLedgerBridge` 流式合流；② 交付基于 Electron `WebContentsView` + CDP 1.3 的内嵌 CDP 浏览器面板（非持久化隔离分区、四层 SSRF 守卫、Console/Network 脱敏环形缓冲、视口仿真、一键截图入草稿、元素拾取）及 6 个受控 `browser_*` Agent 工具与 Main ↔ AgentHost 实时桥接；外部代理保留 `external.snapshotChanged` 兼容通道 | Core 公共导出兼容 + Host + Protocol + Client + CLI + 桌面增量（移动端与 Relay 零改动） |
| **v0.1.19** | **只读规划、项目看板、代码诊断与历史检索**（[设计 030](design/030-v0.1.19-version-design.md)，[发布说明](releases/v0.1.19.md)） | 支持计划退回与批准、独立工作树派发、LSP 语义查询和项目级历史检索。外部会话按协商能力传输增量并在漏帧后重新同步。 | 已发布 |
| **v0.1.20** | **Swarm 蜂群协作**（已于 2026-12-28 发布；[发布说明](releases/v0.1.20.md)，[设计 031](design/031-v0.1.20-version-design.md)） | 从对话或看板卡片启动。动态分工、共享消息、休眠唤醒、依赖调度、隔离执行、独立验证与有限返工。 | 已发布，接入[命令与工作台](cli.md)、执行预算、多文件测试与返工、历史撤销、团队模板及远程只读进度 |
| **v0.2.0** | **Bots 长期 AI 助手**（已发布；[发布说明](releases/v0.2.0.md)，[设计 032](design/032-v0.2.0-version-design.md)） | 持久身份、主会话与任务会话分离、隔离记忆与可撤销提议写回、看板 v3 负责人解耦、定时只读巡检硬围栏与收件箱去重建卡、飞书/Slack 通道绑定与多端只读观测。 | 已发布，助手工作台与统一触发闭环 |
| **v0.2.1** | **架构减负、领域收口与桌面工作台重塑**（已发布；[发布说明](releases/v0.2.1.md)，[设计 033](design/033-v0.2.1-version-design.md)） | 桌面契约与双轨宿主按域拆解、消灭 `v01x-*` 历史版本地层、Core/Host 巨石模块拆解与白名单收紧、桌面工作台 IA 分层、双语设置中心与零重排动效升级。 | 已发布，架构与桌面体验底座 |
| **v0.2.2** | **Teams 固定团队、多 Bot 群聊与 Legion 协作策略**（规划定稿，见[设计 034](design/034-v0.2.2-version-design.md)） | 固定 Bot 与临时角色组队、跨运行持久只读多 Bot 群聊（`lead_only` + `triage` 双模式调度与防死循环护栏）、群聊显式拉起 Swarm / 建卡、Legion 四阵型策略映射、看板 v4 团队指派与改派、团队共享知识与三层联合预算。 | 规划定稿，固定团队与内置群聊工作台 |

### v0.1.20–v0.2.2 协作能力演进

- **v0.1.20** 先交付一次协作。用户给出目标，核准分工后可持续查看成员和证据，最终决定是否应用。内置模板覆盖并行开发、只读调研与审查，自定义模板和保存成功分工列为 P1。
- **v0.2.0** 让 Bot 长期负责工作（详见[设计 032](design/032-v0.2.0-version-design.md)）。先隔离旧宿主、建立中断恢复和请求级预算，再接入会话、看板、定时任务与通道。任务按授权共享隔离记忆，写回须人工确认并支持 LIFO 撤销。只读巡检的建议进入收件箱，按来源去重。用户可仅建草稿，或确认负责人和执行方式后建卡并启动。外部任务写入须本机人工确认，远端仅查看授权范围内的摘要。
- **v0.2.1** 集中偿还架构与界面复杂度债（详见[设计 033](design/033-v0.2.1-version-design.md)），为多 Bot 团队协作铺平按域模块化的契约、宿主与桌面底座。
- **v0.2.2** 让已有 Bot 组成长期团队（详见[设计 034](design/034-v0.2.2-version-design.md)）。Teams 吸收 Legion 的阵型与指挥能力，提供桌面与 CLI 内置多 Bot 持久群聊（默认只读讨论，支持 A `lead_only` + B `triage` 双模式唤醒与防循环护栏），具体写任务显式转入 Swarm 执行或 Boards v4 卡片跟踪。外部 IM 群聊绑定 Team、跨项目协作、团队复盘与跨设备成员列为 P1。

**贯穿场景**　用户先在对话里组织一次开源调研，保存有效的角色分工。后续可让调研 Bot 每周提出候选需求，确认后转为看板卡片，再交给固定研发团队执行和验证。负责人变动保留原卡片及历史，团队与助手共用同一套任务状态和验收记录。

### v0.1.4 统一规划（2026-11-20）

> 本节是 v0.1.4 七份设计的统一归纳，单份细节仍以 design 文档为准。2026-11-20 维护者决策：① 新增右侧产物预览（012）；② 新增任务面板与输入区状态（013，数据源为新增 `todo_write`、本版交付全套）；③ **七主题全量纳入 v0.1.4**——保留各文档 MVP 边界，不设必达 / 弹性分档，出现不可控风险时个别主题再顺延 v0.1.5；④ 新增权限模型重做（016）：三档保留预设、边界用轻围栏、不进 OS 沙箱。011 §5「v0.1.4 不再新增主题」自本节起失效。

**分组**

| 组 | 设计 | 范围 | 状态 / 依赖 |
|:---:|---|---|---|
| 后台运行 | [008](design/008-v0.1.4-session-watch.md) | 会话级监视：`watch_state` 控制记录、两类触发源（`process_exit` 摘除）、空闲投递与自动续跑、`lastSeenAt` 水位与恢复简报、`/watches` | 已随 v0.1.4 发布；依赖 v0.1.3 通知通道 |
| 资源管理 | [009](design/009-v0.1.4-skills-management-and-import.md) | 技能诊断 + 跨 Harness 显式导入 | 已随 v0.1.4 发布；无外部依赖 |
| 资源管理 | [011](design/011-v0.1.4-mcp-management-and-release-updates.md) | MCP 配置管理（复用既有事务）+ 逐服务器批准；GitHub Releases 轻量更新（不走签名） | 已随 v0.1.4 发布；M0.2 复用 009 导入框架 |
| 右侧信息面板 | [010](design/010-v0.1.4-session-evidence-dashboard.md) | 会话看板：变更 / 引用 / MCP / 委派四分区 + 摘要行（只读持久化 `facts.diff`） | 已随 v0.1.4 发布；依赖 U1.8 |
| 右侧信息面板 | [012](design/012-v0.1.4-artifact-preview.md) | 右侧 dock 图片产物自动预览 | 已随 v0.1.4 发布；与 010 共用 dock |
| 任务与输入区 | [013](design/013-v0.1.4-task-panel-and-composer-status.md) | `todo_write` + 任务浮层 + 进度 pill + 底栏状态条（四态含 `cancelled`、写互斥） | 已随 v0.1.4 发布（多 `in_progress` 已改 0..N） |
| 执行安全 | [016](design/016-v0.1.4-permission-model-rework.md) | 风险类别分级、三档两轴、硬禁区、三级审批记忆、规则页 | P0 已随 v0.1.4 发布（决议见 016 §13）；三级审批记忆与规则页为 P1 顺延 v0.1.7 |
| 承接项 | [007 §6.2](design/007-v0.1.3-cross-session-reference-and-delegation.md) | 工具行增强组 U1.3 / U1.5 / U1.6（整组）+ U1.8 分组汇总 | 已随 v0.1.4 发布；U1.8 是 010 的前置 |

**共享基础设施（一次做对，多处复用）**

- **wire 一次性改为整数版本 2 + 能力集合**：008 的 `watch/list` / `watch/cancel`、009 的 `resources.inspectSkills` / `resources.importSkills`、010 的 `evidence/read` 与看板字段、012 的 `ViewTool.artifacts`、013 的会话 `todos` 字段同批进入；新增能力名只在有新方法的分组声明：`watch` / `evidence` / `skill-import`（MCP 配置方法若启用则 `mcp-config`），纯字段扩展不单列能力；协议契约快照手工 `--update` 并评审，桌面 preload / schema / results / CLI 客户端握手同步改为整数版本 + 能力集合。**版本严格相等、握手即失败**：桌面 `PresentationStateSchema` 是 `.strict()`，旧 `{major,minor}` 客户端在握手阶段被拒，不承诺「旧客户端忽略新字段」。
- **界面线顺序**：U1.3 / U1.5 / U1.6 → U1.8 → 010 看板；012 与 013 可在 U1.5 后并行，013 的 pill 在 010 E0.2 未落地时降级为只显示任务进度。
- **显示名契约**：`watch_start` / `watch_cancel` / `todo_write` 等新工具必须登记 `BUILTIN_TOOL_DISPLAY`，漏登记门禁失败（U1.1）。
- **桌面 dock**：010 / 012 共用 `DetailsDrawer` 的 wide 非模态模式，v0.1.4 单 dock 单内容，不做多面板 tab。
- **落盘不变量**：仅 008 新增控制记录 `watch_state`（三处类型同步、两处元数据重建；载荷存 `lastSeenAt` / `lastNotifiedAt` 水位）；010 新增 canonical 字段 `ToolResultExecution.facts`（只落盘、不上 wire）；012 / 013 全部从既有历史重算，不落新记录类型；013 只增补一条压缩保护规则。

**推进顺序（2026-11-20 确认全量后）**

1. 界面轨道：U1.3 / U1.5 / U1.6 收口 → U1.8 → 010 → 012 / 013；
2. 资源轨道：009（K0 / K1）→ 011 M0.2；011 的 M0.1 与 U0.x / U1.1 可独立并行；
3. 后台轨道：008 的 Core 工作（W0–W4）与上述并行，投递通道单独收口；
4. 每个主题落地即跑完整 `pnpm verify`，不攒批验证；出现不可控风险时**个别主题**顺延 v0.1.5，不预先砍范围。

**已定口径（2026-11-20 锁定）**

- 范围：七主题全量纳入，各文档 MVP 边界不变；不设必达 / 弹性分档。
- 008：自动续跑默认开启；触发后窗口失焦时发系统级通知、前台仅更新会话徽标；v1 不允许绑定父会话（跨会话唤醒拒绝）；投递判定用 `lastSeenAt` / `lastNotifiedAt` 水位，**不存 `delivered` 布尔值**；恢复只由持会话写租约的宿主补投一条简报。
- 009：来源检测只在打开导入界面时扫描；全部导入默认作用域为全局；导入后默认保持启用。
- 010：接受「变更行数不含 run_command 间接改动」的保守声明；统计只认成功工具，行数只读工具执行时持久化的 `facts.diff`，缺失显示「未记录」，**不做 LCS 兜底、不从入参重算**；单文件超 10 MB 只记 `truncated`；父会话结束时仍在运行的委派标记为已结束。
- 011：未签名更新三平台统一「检查 → 下载 → 手动安装」，macOS 附右键 / xattr 提示；`SHA256SUMS.txt` 缺失或无目标条目即拒绝，不提供跳过开关；摘要只证明完整性、不证明来源，未签名须显式声明；项目级 MCP 写入仅限已信任项目；MCP **执行**需逐服务器批准 + 配置摘要，配置变更即重新待批；当前版本读 `app.getVersion()`。
- 012：v1 只识别 `write_file` 成功终态的图片产物（png / jpg / jpeg / gif / webp / bmp / svg；SVG 经 `<img>` data URL 渲染，脚本不执行、外链不加载）；自动弹按 `(workspaceKey, toolCallId)` 只弹一次、不加设置开关；有产物时顶栏提供「打开产物预览」手动重开入口，无产物不渲染；路径按固定允许根校验（工作区 / OS 临时目录 / 固定应用目录），整根排除 `~/.kapibala`，`realpathSync.native` 后先判边界再判存在，拒绝码 `path_not_allowed` / `file_not_found` 分离。
- 013：pill 仅在有清单时显示；底栏空间名优先、无空间回退「本地」；`todo_write` 在子代理会话注册；四态 `pending / in_progress / completed / cancelled`；进度分母为全部条目、分子为 `completed`；`in_progress` 允许 0..N，第一条为主任务，其余 `+N`；读最近一次成功调用，写入加会话内互斥。
- 009：溯源文件 `.imported-from.json` 为本项目自定格式，不兼容读取 CodeWhale `.installed-from`；溯源拆 `sourceRef` / `installedDigest`，执行导入带 `expectedSourceRef`；导入不执行来源代码、不建工作树；单来源上限 200 个候选 / 64 MiB，超出返回 `partial: true`。
- 008：`lastSeenAt < 事件时间` 即欠一次投递，落盘成功后推进水位；同一监视至多一条通知；忙碌期间多事件按 2s 窗口合并，60s 冷却与每分钟 1 次续跑为硬上限；仅持会话写租约的宿主恢复 watcher；v1 不识别自写路径，文档标注限制。
- 跨主题：013 数据源为新增 `todo_write`（不是 U1.8 派生）；009 不做兼容根长期读取；011 不走签名链路；010 / 012 / 013 不落新记录类型；wire 为整数 2 + 能力集合，版本严格相等，不做旧客户端兼容。

### v0.1.5 开放外部代理工作台：通用 ACP 生态与原生 CLI 直连（方案定稿，2026-11-24 修订）

> 完整架构、四套传输驱动映射、桌面图形化设置交互与 M0–M4 阶段拆解见[设计 015](design/015-v0.1.5-acp-external-harness.md)，Windows 四路真实探针证据见[实测记录](verification/v0.1.5-external-harness-spike.md)。

**为什么单列一版且保持 Core 公共面零破坏性变更**：v0.1.4 的七主题是「同一本地会话工作台」内的监视、资源、看板、预览、任务面板与权限边界；外部代理接入引入独立子进程、异构双向管道协议（`acp` / `claude stream-json` / `codex app-server` / `pi --mode rpc`）、独立原生会话与外部审批语义。v0.1.4 发布后从 `main` 起 `v0.1.5`，同时将 Core 侧大特性增强项（`016` P1、`008` `process_exit`）后移至 `v0.1.7`，确保 `v0.1.5` 专注打穿宿主层开放外部代理底座。

**核心范围（结合 `F:\Project\aigc` 九大开源框架实证定稿）**

| 轨道 | 内容 | 不承诺 |
|---|---|---|
| M0 本机实测（已完成） | 已在 Windows 实测跑通 `opencode 1.19.3`（`acp-stdio` + `.cmd → .exe` 解包 + `session/load`）、`dsh 0.2.0-rc.2`（`acp-stdio` + `.cmd → node` 解包）、`claude 2.1.325`（原生 `stream-json` + 强杀兜底）与 `codex 0.171.0`（`app-server` 握手与轮次流） | 未在对应平台实测的目标不写「已验证」 |
| M1 共享底座与 ACP | 共享 `ExternalProcessSupervisor`（`shell: false`、Windows 三形态 `.cmd` 静态解包、GUI 路径兜底、两段式 `stdin.end → taskkill /T /F` 回收）、`NdjsonChannel`（8 MiB 限帧、非 JSON 横幅容错）与 `acp-stdio` 驱动（含 `antigravity` / `opencode` / `dsh` 薄 Flavor） | 不引入外部协议 SDK、不做共享子进程、不开 `shell: true` |
| M2 图形化设置与单会话 | `ExternalSessionService`、有界脱敏只读展示快照归档（`~/.kapibala/external/snapshots/`）、本地 wire `2` 新增能力 `external-session`、桌面独立 `contracts.ts` `external.*` IPC、**桌面设置页左栏「外部代理」全图形化管理**（内置开关/检测/覆盖 + ACP 目录模板 + 自定义 `Local ACP Command`）与 CLI `/external` | 不做后台静默下载安装、不存明文 API Key、不做外部会话 fork/rollback |
| M3 原生直连与多任务 | 插入 `claude-cli`、`codex-app-server` 与 `pi-rpc` 三个零适配器原生直连驱动；跨工作区并行（上限 4）、同工作区单活跃互斥、30 分钟空闲回收、`configDigest` + 四项门禁受控恢复、失焦通知 | 同仓库多 Agent 并行 Worktree 与文件检查点排入 v0.1.6；不自动注入本地父会话 |
| M4 收口 | 桌面外部代理设置与会话审批真图 e2e、`verify:compat` / `verify:platform` 与协议/迁移/发布文档收口 | 未执行平台不宣称通过 |

**边界与风险**

- **自有权限与认证模型（BYOS）**：复用外部 CLI 自身登录态（`claude auth login`、`codex login`、`agy acp --login` 等）与显式 `envFrom` 变量名转发，不托管第三方密钥；全局 `Auto` / `FullAccess` 绝不自动批准外部审批，UI 常驻「外部代理」标识。
- **不混入 `/delegate`**：外部会话没有 Core `runId` / `parentId`，完全隔离在 `~/.kapibala/external/`，不进入 Core JSONL 历史或压缩链路。
- **严格关闭客户端反向执行面**：ACP `fs/*`、`terminal/*`、`elicitation/*` 一律返回 `Method not found`（已由 `opencode 1.19.3` 实测证实零依赖）。
- **查看归档与恢复续聊解耦**：进程回收或重启后始终可从只读快照查看已完成输出；仅当通过持久身份门禁且 `configDigest` 未变时才允许 `resumable: true` 原地续聊。

### v0.1.6–v0.1.11 版本梯队规划（2026-11-23 确立，2026-11-30 重排定稿，2026-12-10 补丁版顺延）

为避免单版本范围失控并清理历次设计文档积压散项，所有待交付能力按连续补丁版本收敛为以下梯队（各版本均在对应 `v<版本号>` 分支上先行完成独立 design 文档定稿后再进入实现）：

1. **v0.1.6 · Git Worktree 并行隔离、文件级检查点、桌面委派、右侧工作台与模型请求自动重试（已于 2026-11-30 发布，见 [设计 018](design/018-v0.1.6-version-design.md)）**
   - **Git Worktree 物理隔离**：打通 `spawn_agent` / `/delegate` 与外部 ACP 会话共用的受管 Worktree 生命周期（创建分支工作树、状态追踪、差异对比、合并/清理），解除单写者锁对同仓库并行开发的限制；
   - **Shadow Git 工作区检查点（Checkpoints）**：在 `~/.kapibala/checkpoints/` 维护不污染用户仓库 `.git` 的轮次级文件快照，使本地会话 `regenerate` / `/branch` 支持「回退对话 + 可选还原磁盘文件」，并为外部 ACP 会话及 `run_command` 补齐整轮真实文件 Diff 审阅；
   - **既有半程项收口**：桌面侧栏本地委派会话可见化（D3.x）、桌面输入框 `@` 跨会话引用弹层、子代理审批向父会话冒泡及 `branchWithSummary`；
   - **桌面右侧工作台与设置**：在右侧按文件名切换 HTML、SVG、图片和 Markdown，也可从对话点开文件引用。工作台按会话记住选中的标签和文件，切换标签时保持终端运行。设置页独占主舞台，「常规」集中管理配色、语言、字体、快捷键和确认偏好。详细改动见 [v0.1.6 发布说明](releases/v0.1.6.md) 与 [设计 017](design/017-ui-v2-workbench.md)；
   - **模型请求自动重试**：本地会话遇到临时限流、服务端过载、网络超时或流中断时，只重发当前模型请求。默认最多自动重试两次，采用带抖动的指数退避，用户可以随时停止。桌面显示重试进度并清理当前请求的半截输出，保留已完成的工具结果，避免重复执行工具。本地 CLI 在尚未输出时自动重试。鉴权失败和配额耗尽直接提示处理办法，重试用尽后显示失败原因并保留手动重试入口。外部代理沿用各自的重试策略。设计基线见 [错误分类与重试](design/001-agent-framework-design.md#42-错误分类与重试)。
2. **v0.1.7 · 全栈系统日志升级、上下文透明看板、多模态图片输入、效率与交互工具及权限/Hooks 收口（已发布，见 [发布说明](releases/v0.1.7.md) 与 [设计 019](design/019-v0.1.7-version-design.md)）**
   - **全栈系统日志贯通与长效同步门禁**：先行升级 `StructuredLogger`（`LogDomain`、`process`、模块化脱敏 `SAFE_FIELDS`），补齐外部代理、Worktree、检查点、Watch、MCP、保活终端及桌面三进程日志盲区，上线 CLI `/logs` 多维过滤与桌面 `DiagnosticsPage` 实时日志检索/导出面板，并建立 `check-observability` 门禁强制后续新功能同步升级日志与安全审计；
   - **右侧工作台「上下文」Tab 与精细计费**：补齐 Anthropic 自动 `cache_control` 断点、三协议防双计缓存账本与 `BUILTIN_CATALOG_VERSION = 6` 定价目录；桌面右侧工作台新增第 6 标签 `上下文`（对标 `dsh-context`：轮次/步数/事件统计、父子任务树编队费用汇总、8 维构成环形图、TTFT/思考/回复/工具耗时与 `tok/s`、窗口压力堆叠条、DNA/分类上下文构成浏览器），联动底栏紧凑状态胶囊；
   - **桌面首页与额度**：见[首页与额度发布摘要](releases/v0.1.7.md#简体中文)。
   - **高频编码与澄清工具**：共享原子编辑引擎落地 `apply_patch` + `multi_edit`（按模型族自动切换暴露）、零依赖全私网/回环 SSRF 拦截的 `web_fetch`，以及内联可点击单选/多选提问卡 `ask_question`；
   - **多模态图片输入闭环**：基于 `~/.kapibala/blobs/` 内容寻址库与字节魔数校验落地四格式光栅 `ImageBlock`，打通三套协议、`read_file` 看图、桌面粘贴截图/拖拽/`@图片` 及非视觉模型自动降级；
   - **权限治理、确定性自动化与 `AGENTS.md` / `.agents` 标准补齐**：交付 [016](design/016-v0.1.4-permission-model-rework.md) P1（`session / project / global` 三级审批记忆、`maxClass` 防越权、项目摘要确认与桌面原生规则视图）+ `P2.1` 同批同类审批折叠合并、独立 `.kapibala/hooks.json` 四事件钩子、[008](design/008-v0.1.4-session-watch.md) `run_command` 后台句柄与 `process_exit` 退出自动唤醒监视，同步补齐同目录 `AGENTS.override.md → AGENTS.md → AGENT.md → CLAUDE.md` 单胜出回退、全局 `~/.agents/AGENTS.md` 回退、文件工具访问子目录时动态按需注入嵌套指令与 `.agents/**` 沙箱写保护。
3. **v0.1.8 · `.agents` 开放共享、设置中心重构、自定义 Agent、技能 K2–K4、长程上下文/记忆/洞察、轻量 LSP 与双向 ACP 编排（已于 2026-12-07 发布，见 [发布说明](releases/v0.1.8.md) 与 [设计 020](design/020-v0.1.8-version-design.md)）**
   - **`.agents` 全栈共享、多实例信任账本与桌面设置中心重构**：原生四层发现并贡献项目/全局 `.agents` 下的 `skills`、`agents`、`mcp.json` 与纯声明式 `plugins`（资源来源分离 `scope / origin / resourceId`，`TrustDigestsStore` v2 支持逐插件/逐 LSP 独立摘要门禁，零任意代码执行）；桌面 `SettingsStage` 重构为四大分组（`通用` / `智能体` / `工作流与代码` / `数据与运维`）+ 搜索 + 14 个独立子页；
   - **声明式自定义 Agent 与互斥双派生路径**：四层发现 + 插件贡献（`deriveChildPolicy` 严格求交），区分普通派生（`omitProjectInstructions` 与覆写）与缓存 Fork 派生（`forkContext: true` 与覆写互斥、工具定义与执行授权分离），打通 `spawn_agent`、`/delegate --agent`、桌面 `@<agent>` 与 `.claude` / `.opencode` / `.codex` 一键导入；
   - **技能体系收官（K2–K4）**：落地 `model`/`effort` 受控覆写与零延迟词法自动激活提示；基于 `prepareSpawn` + `onCommitted` 两阶段非阻塞事务的 `context: fork` 隔离执行；复用连接级 IP 固定与双层有界 tar 解压的远程 GitHub 安装升级；
   - **长程上下文引擎、持久记忆与幂等可重建全局洞察**：升级四级渐进压缩（微剪枝 → 后台空闲预摘要 + `<background-work>` 保活 → 增强既有溢出恢复并验证估算 Token 严格下降）、用户级 `~/.kapibala/projects/<project-key>/memory/MEMORY.md`（200 行 / 25 KB 双上限 + 主题笔记），以及跨进程锁 + `attemptId` 幂等可重建索引驱动的桌面左栏 7 天全局洞察大盘与 CLI `/stats`；
   - **轻量 LSP 被动诊断与双向 ACP 编排**：零依赖写后 `<diagnostics>` 编译/类型错误即时注入（串行文档版本新鲜度校验 + 超时不伪造通过 + 逐服务器摘要门禁）；零 SDK `kpbl acp` Server（含 `mcpServers` 校验与审批挂载），以及首版全量强制独立 Worktree 隔离的 `delegate_external` 跨引擎混合派发。
4. **v0.1.9 · 跨平台 OS 内核沙箱、自主审批升级、一等自动化定时任务、无头流、远程 MCP OAuth 2.1、底座性能/瘦身与桌面 UI 2.0 深度优化（已于 2026-12-10 发布，见 [发布说明](releases/v0.1.9.md) 与 [设计 021](design/021-v0.1.9-version-design.md)）**
   - **OS 内核沙箱与自主审批升级**：macOS Seatbelt + Linux `bwrap` + Windows 极小独立 Rust Helper（免 UAC Restricted Token + Job Object），将 `Auto` 升级为「沙箱内默认放行 + 撞墙提权审批」，并补齐无头 `dontAsk`；
   - **一等「自动化 / 定时任务」与 CI/PR 监视**：桌面左栏独立「自动化」主视图 + 跨进程锁 Cron 调度器（立即试跑不改节拍、single-flight、自动 Worktree 隔离、防自繁殖与历史收件箱）+ `cron_*` 工具 + CLI `/cron` + [008](design/008-v0.1.4-session-watch.md) v2 `ci_status`；
   - **无头流与远程 MCP OAuth 2.1**：`--output-format stream-json` NDJSON 事件流与预算/轮次上限（GitHub Action 改为独立插件消费），以及远程 Streamable HTTP MCP 的 OAuth 2.1 授权闭环；桌面暂绕过开发者证书签名，维持未签名测试包口径；
   - **工程底座性能跃升与净代码瘦身（轨道 E）**：`SessionStore` / `Catalog` / 异步探测 / 增量历史投影（P1–P5 热路径提速 10x–1,000x）、拆解去重 4 个上帝文件、双宿主 RPC / 4 外部驱动 / 三套资源导入器 / Shell 分类表收敛（零功能删减净减 14,000–19,000 行）并清零 64 处类型逃逸；
   - **桌面端 UI 2.0 深度优化（轨道 F）**：修复 11 项 P0 显性缺陷、治理 7 项流式重渲染与大列表虚拟化、重排命令面板 / `/` 补全 / 启动台 / 工作台 `+` 菜单与设置导入交互、补齐 IME/键盘无障碍/WCAG AA 与全量双语 i18n，并收口 CSS 死规则、`--kpbl-z-*` 令牌与 450 行模块余量。
5. **v0.1.11 · 桌面远程访问与手机伴侣**（由原 v0.1.10 顺延；**实施完成，待 `pnpm release` 发布**，见 [发布说明](releases/v0.1.11.md)）
   - **A · 桌面直连**为最低发布范围。共享默认关闭，按工作区授权。两台桌面通过 LAN 或用户配置的 Tailscale WSS 查看同一会话、单轮选模型、续聊和处理单次审批。只读浏览不占运行会话槽，CLI 保持本地模式。
   - **B · 手机伴侣**支持 iOS / Android 扫码配对与前台操作，审批沿用主机 120 秒期限，无系统推送。**C · 自部署 Relay**提供 Cloudflare Workers 与 Durable Objects 部署材料，端到端加密，首版无官方托管。
   - 桌面共享和访问两侧已接入自部署 Relay，部署时使用本版 `apps/relay` Worker。移动端 `apps/mobile` 独立安装，仅支持直连。实际部署与跨网络双机测试待验收。
   - 首选 A+B+C，也可发布 A、A+B 或 A+C。所有组合均执行 **D · 集成与回滚验收**，按实际范围开放入口并编写发布说明。见[详细设计](design/022-v0.1.11-remote-access-design.md)和[开发计划](superpowers/plans/2026-12-11-v0-1-11-remote-access.md)。
   - 桌面正式代码签名、公证与静默更新按证书就绪度择机接入。

### v0.1.0 桌面发布口径调整（2026-11-14）

维护者决定 v0.1.0 以**未签名个人自用版**发布，桌面签名与人工安装证据不再作为发布前置。改动的只有发布口径，桌面代码与候选流程的能力边界不变：

- `release.yml` 默认跳过 `verify:release-evidence`（prepare 与 publish 各一次，只打印 `::warning::`）：六类专项与桌面证据都不是 v0.1.0 的阻塞项；把仓库变量 `KPBL_RELEASE_STRICT` 设为 `true` 可恢复六类专项的同 SHA 强制校验，阈值与字段不变。
- **自动门禁没有放宽**：`verify` 工作流的 ubuntu/macos/windows 矩阵、Node 20 安装、compat、PR soak 冒烟（10 轮）、`verify:desktop` 的 mac/win e2e 与三包 registry 安装 smoke 仍须全绿，任一失败即不发版（release 档长跑自 2026-11-20 起改为 Soak 工作流手动趋势运行，不再阻断发布）。
- 桌面附件默认附带未签名测试包；把仓库变量 `KPBL_DESKTOP_RELEASE` 设为 `true` 则改为“只下载已审核候选”的严格流程。
- 未签名测试包由 `release.yml` 的 `desktop-unsigned` 作业在四个原生 runner 上自动生成并上传到同一次 GitHub Release（产物名带 `Test`、appId `dev.kapibala.desktop.test`，`test-build.json` 会写明 `verification: skipped`，自动门禁证据以同 SHA 的 Verify 工作流为准）；安装器沿用自带 `os-arch` 的文件名，`SHA256SUMS.txt` 与 `test-build.json` 追加平台短名区分；macOS 首次打开需右键或 `xattr -dr com.apple.quarantine`，Windows 会触发 SmartScreen。
- 因此 v0.1.0 不宣称：四平台安装验收、签名与公证、自动更新。托盘（Windows/Linux）与失焦系统通知已实现，但只有 macOS arm64 做过人工实机确认。发布说明必须逐条写明。
- `desktop-candidate.yml` 未改动，仍在缺凭证时拒绝产出候选，避免把测试包误当正式字节。

### v0.1.3 跨会话引用与多任务派发（原 v0.1.1 规划，2026-11-15 顺延）

> 双主题补丁位版本（2026-11-01 确认，2026-11-15 由 v0.1.1 顺延为 v0.1.3，[设计 005](design/005-v0.1.1-multi-task-delegation.md) 文件名沿用不改）：两个主题共用既有会话、任务树与权限基础设施，互不依赖、可独立交付。
>
> **附带发布修复**：本版把 v0.1.2 的受限 PATH shell 兜底修复带入 npm——npm 三包 `0.1.2` 在该修复前发布且版本不可覆盖，GitHub Release 桌面安装包已用修复提交重建（详见 [v0.1.2 发布说明](releases/v0.1.2.md)）。CLI 使用环境总有可用 shell，分叉影响可忽略，因此不单独发补丁版，随本版一并消除 tag/npm 内容分叉。
>
> **主题一 · 跨会话消息引用与上下文复用**：把其它会话（含本会话其它分支）的历史消息作为**确定性上下文**引入当前会话，走显式、可追溯、可复现的冻结快照回放，与自动提炼的长期记忆互补。v0.0.7 已交付的跨项目全文检索（`CrossProjectSessionCatalog.search` 返回命中 `recordId`）是定位基础，本版补齐其消费端。开源对标：opencode 的 `@session:` 稳定 token 与 maka 的会话快照（尾部取样 + 双预算 + 默认脱敏）已核实；Zed / Cursor 的 `@` 交互仅作形态参考，无可读实现。

**2026-11-16 核实与重排**（详见[设计 007 §0](design/007-v0.1.3-cross-session-reference-and-delegation.md)）：本版产品范围不变，改为 **MVP + 增强项** 两档判定（MVP 三条线缺一不可，增强项失败只回退该项）。同时修正三处依据：① codex-host 明确**不拼接父会话标题**，「委派名 · 父会话名」改为我们的自定规则；② 引用正文**默认脱敏**（对齐 maka `redactSecrets`）；③ 引用预算增加 **UTF-8 字节上限**，与字符上限同时生效。此前引用的 DeepTutor、hermes-agent 在该目录不存在，已从依据中删除。

主题一交付边界：

- **引用注入与落盘**：宿主经 `AgentSession.runPreparedTask` 在运行锁内把引用展开为带溯源头的引用块（来源元数据语义与 MCP Prompt 的 `promptSource` 对齐），随本轮 user 消息经 `MessageStore` 消息级落盘；引用为冻结快照，源会话后续压缩、分叉或归档不改变已注入内容，且不产生未闭合工具事务。
- **Core 只读读取 API**：新增按会话与 `recordId` 读取消息的受控只读宿主 API，复用 Envelope 因果链（`parentId`/`branchId`）与投影能力；只读路径不获取 `SessionLock`、不创建目录，不破坏单写者与项目桶校验模型。
- **宿主入口**：CLI 新增 `/quote`（复用 `/resume` 选择菜单与 `--search` 全文检索交互，支持会话级与消息级粒度）；桌面端输入区提供 mention 弹层，复用侧栏会话列表并接入全文检索（桌面端当前只搜标题）。
- **预算与压缩**：单条引用与单轮引用总量设上限，超预算拒绝并提示（沿用任务自身超预算零追加拒绝语义）；引用块携带来源标记，压缩投影优先保留溯源头与摘要、允许降级正文，不误伤未被引用消息；剪裁白名单与 `normalizeHistory` 行为不变。
- **收编遗留项**：v0.0.7 明确未交付的 `branchWithSummary` 跨分支摘要注入并入本版（`branch_summary` 记录类型与投影注入位已预留，本版补齐写入方）。
- **主题一明确未交付**：跨项目桶（跨工作区）引用——需先与 v0.0.5 项目信任模型对齐后另行设计；活引用（引用随源会话演进联动）；引用内容自动记忆化提炼；对被引用会话的任何写操作。技术方案另行编写。

**主题二 · 多任务派发**：交付范围以 [设计 005](design/005-v0.1.1-multi-task-delegation.md) 为准（提案草稿已入库），分三段交付（D1 Core 委派会话生命周期 → D2 CLI 用户级派发 → D3 桌面可见化，任一段独立可用）：`spawn_agent` 新增 detached 保留型委派会话；保留策略分两档——**MVP：上限 20 + `/delegations delete` 手动删除**，增强：LIFO 淘汰与闲置清理（D4.2）；`send_agent` 对空闲 detached 会话续聊（busy 即拒绝不排队）、工具层 requestId 幂等（显式去重，不做隐式摘要窗）、「委派名 · 父会话名」命名；CLI `/delegate` `/delegations` 用户级派发与委派会话面板；桌面侧栏委派会话可见、流式看进度、终态后接续聊天。跨 Harness 托管（把外部 CLI agent 接入为派发目标）与被 ACP 客户端托管维持 005 §3.3 非目标，列为后续探索项；本版不捆绑 Worktree 隔离（005 开放问题 4）。

> **多 Agent Harness 编排后置（2026-11-15 决策）**：把外部 Harness（Claude Code / Codex 等 CLI）作为委派目标的「多 Agent Harness 编排」不进入本版，后置为**未来版本的独立探索项，不承诺版本号**。它与本版「同 Harness 内子 agent」是两条不同技术路线（分界点为执行体是否来自同一 Harness）；两条路线的对比、codex-host 三个正交维度的拆解，以及纳入前必须具备的六项前置条件见 [设计 007 §10 附录 A](design/007-v0.1.3-cross-session-reference-and-delegation.md)。

### v0.0.10 稳定整合与发布边界（2026-10-21）

- 本版只做整合：不新增客户端形态、运行时子系统或 npm 包，不做 barrel 重构；wire 仍为 1.0，产品版本与协议版本继续解耦。
- 9 处公开差异（根字段联合 type、删除全局租约单例、缺省独占租约、`LocalClient.call()` 结果具体化、显式 cursor 返回原始续块、attach 失败关闭整个连接、`SpawnContext`/runner 必填协调器、`LocalTransport.setLimits` 必填、清理错误类型化）逐条登记在 [SDK 兼容性说明](sdk-compatibility.md)，迁移动作见 [迁移说明](migration/v0.0.10.md)。
- 历史与配置不需要用户执行迁移：v1 语料只读复制升级为独立 v2 副本，损坏与未知 schema 明确拒绝且零工具重放；v0.0.9 的 `settings.json` 可直接读取，目录迁移幂等。
- 最终候选 `d6d73ac` 的本地及跨平台门禁通过（159 文件 / 1364 测试）；旧新产物兼容、真实 Node 20、三包隔离安装、MCP、原生终端、跨用户 ACL、双解释器进程树和正式长跑证据见[验收记录](verification/v0.0.10.md#6-最终发布结果2026-10-23)。
- 六项同 SHA 证据及冻结阈值均经维护者审核，标签工作流完成三包发布、公共 registry 安装 smoke 与 GitHub Release。未来候选仍须重新满足全部证据门禁。

### v0.0.9 本地实现与发布边界（2026-10-21）

- CLI 内新增 protocol/client 子路径、本地 stdio/socket/pipe 宿主与 daemon/connect 入口，仍保持三个发布包；直接 CLI 兼容，协议版本独立为 1.0。
- 会话单控制者、操作 ID 去重、审批取消和有界一致快照已实现；重连不重发写操作，不提供跨连接事件重放。工作区写租约只覆盖同一宿主。
- 最终本地 `pnpm verify` 为 145 个测试文件、1253 项测试通过，`pnpm build`、macOS 真实 daemon/stdio 平台检查与三包 tarball 隔离安装通过；Linux/Windows CI 全量门禁通过，Windows ACL/进程树与 Node 20 见 [待补齐门禁](verification/v0.0.9.md)。发布由标签工作流完成：npm 三包 latest 为 `0.0.9`，公共 registry 安装 smoke 与 GitHub Release 资产均通过。

### v0.0.8 已确认交付边界（2026-10-17）

- 终端底层基础设施与输入守护：`TerminalModeGuard` 接管未捕获异常与进程退出，保障光标（`\x1b[?25h`）、备用屏（`\x1b[?1049l`）与 rawMode 可靠恢复；`TerminalInputFramer` 引入 40ms 拼包缓冲解决 ConPTY 分片，Bracketed Paste 隔离换行与快捷键并设 1MiB 上限防 DoS；`TerminalInputStream` 保证 stdin 单读者互斥；`TerminalEditor` 基于 `Intl.Segmenter` 支持 Unicode 宽字符、组合字符与历史回滚；
- 跨端纯展示模型（`@kiturone/kapibala-cli/view-model`）：导出无副作用的展示状态与纯函数 Reducer，提供独立构建产物（`tsconfig.view-model.json` / `tsup.view-model.config.ts`），`check-view-model.ts` 门禁保证 0 Node 内置依赖，供终端与未来桌面端共享；`selectMessages` 引入 WeakMap 快照缓存；
- 宿主桥接中枢与命令输出解耦：`SessionPresentationHost` 与 `PresentationStore` 统一订阅分发与 16ms 防抖；全量迁移 `packages/cli/src/commands/*` 20+ 内置命令至结构化 `CommandOutput`，消除运行期隐式 `console.log`，`check-cli-boundary.ts` 架构门禁强制约束；
- 多任务状态观察：Core `AgentRuntime` 提供 `subscribeTaskChanges` 只读通知订阅，CLI 宿主 `TaskObservationHost` 实时聚合子任务并在状态模型反映进度；
- 本版明确未交付：全屏 Ink TUI 主视图切换（后续单独排期）、Electron 桌面客户端包（当前路线图排入 v0.1.0）、Git Worktree 物理隔离与审批冒泡队列。

### v0.0.7 已确认交付边界（2026-10-16）

- 彻底移除 Core 内部对隐式 `process.cwd()` 的依赖，`AgentSession` 构造要求显式 `workspaceRoot` 绝对路径（缺少抛出 `WORKSPACE_ROOT_REQUIRED`），Windows 路径规范化统一走 `fs.realpathSync.native`；
- `PathSandbox` 重构为会话持有实例，引入 `WorkspaceLeaseCoordinator`（单例 `sharedWorkspaceLeaseCoordinator`）互斥写租约；架构门禁与单测阻止隐式目录操作；
- 会话升级为 Schema v2 Envelope，分离物理时序与因果链（`parentId`/`branchId`），解耦三大版本号；存量 v1 日志只读保护，`open` 与 `continueRecent` 默认自动创建 `_v2` 升级副本；
- 持久分支支持 `selectBranch`、`createBranch` 与 `forkSession` 导出独立会话（剥离来源 `upgradeIdentity`、导入历史不计费）；因果回溯校验工具闭合，严禁未闭合工具事务分叉，识别 `history_repair` 叠加记录并拒绝以全局控制记录作为切点；
- 引入 `AgentRuntime` 后台任务调度器，管理子代理状态机，`spawn_agent` 受理即刻闭合父工具事务；`SubagentOutbox` 以追加日志耐久保存终态与 ACK 并可读回，`SessionInbox` 按 `eventId` 幂等写入父历史；
- 通知投递为显式拉取：`/agents collect <id>` 注入来源分支，异分支拒绝并提示切换；空闲自动唤醒投递本版未接入；
- 层级安全限额与权限求交：`deriveChildPolicy` 以父会话真实模式、规则与工具表逐轴收紧求交，内置 5 类角色预设与场景模型路由，`modelOverride` 受理前校验；Plan 模式硬拦截 `agent:spawn`；最大深度熔断与树级槽位/累计额度生效；
- `CrossProjectSessionCatalog` 支持跨项目全局会话扫描、有界正则 worker（复用单 worker + 随剩余 deadline 收缩超时）熔断检索；支持 `archive_state` 逻辑归档与恢复，运行中会话硬拦截归档；
- 扩展 CLI 命令：`/history`（--tree/--search/--all/--agents）、`/branch`、`/fork`、`/archive`、`/agents`；终端底栏子代理紧凑状态行与 Ctrl+O 展开详情，秘密输入期间自动缓冲后台异步输出；
- 本版明确未交付（相关未接线组件已删除）：Git Worktree 物理隔离（`isolation:'worktree'` 受理前显式拒绝）、父终端审批冒泡队列、跨任务树 Token 分层账本、空闲自动投递、`branchWithSummary` 跨分支摘要注入；
- 全量门禁（112 个测试文件 / 1033 项通过、3 项因 Windows 符号链接权限跳过）通过；进程回收用例按平台分支，本机 Windows `taskkill /T /F` 分支实测通过。

### v0.0.6 已确认交付边界（2026-10-15）

- MCP 生态以独立公共包 `@kiturone/kapibala-mcp` 交付，保持 Core 纯粹 Headless 且零外部运行时依赖。三包依赖拓扑由架构门禁与自愈脚本全量约束。
- 支持 Stdio 与 Streamable HTTP（SSE）双传输。内置跨平台进程树强制回收与 RFC 1918 私网拦截；启动授权与工具调用授权分离，非 TTY 环境拒绝未经审批的 Stdio 服务启动。
- 工具统一映射为 `mcp__<server>__<tool>` 命名空间并在终端格式化展示；敏感参数自动脱敏为 `[REDACTED]`。
- 历史会话记录可选 `mcpSource` v1 元数据，发送外部模型 wire 时剥离，严格保持历史闭合不变量。
- 新增 `/mcp`、`/mcp tools`、`/mcp reconnect`、`/mcp enable/disable` 管理命令，新增 `/prompts` 与 `/prompt` 受控模板调用；提供 `--no-mcp` 宿主禁用开关。
- 本地全量门禁（100 个测试文件 / 943 项通过、3 项因 Windows 符号链接权限跳过）、独立 tarball 安装冒烟（`scripts/v0.0.6-pack-smoke.ts`）及真实 CLI 平台回归（`scripts/v0.0.6-platform-check.mjs`）全部通过。外部 npm Trusted Publisher 配置属远端发布前置。规划阶段不修改版本号。

### v0.0.4 已确认规划范围（2026-10-05）

- 原生 Anthropic Messages 与 OpenAI Responses 分别接入同一个 Agent 工具循环；保留第三方 Chat Completions 兼容网关，并加固工具参数、停止原因与断流校验。内置 Claude/OpenAI Profile 显式选择对应原生协议，自建 Profile 不自动改协议。
- `planning`、`execution`、`fast` 由用户或 SDK 显式选择，一次 `run` 内角色不随工具调用自动变化；`summary` 独立。提供可见思考块事件和按模型计算的输出预算，不推断隐藏思考。
- 版本开发范围、实施顺序、迁移与验收门槛见 [v0.0.4 完整开发方案](superpowers/specs/2026-10-05-v0-0-4-development-plan.md)，协议细节见 [技术设计](superpowers/specs/2026-10-05-v0-0-4-multi-protocol-routing-design.md)。技术方案于 2026-10-06 确认，工作区实现及本地验收于 2026-10-07 完成；41 项进度见 [OpenSpec tasks](../openspec/changes/v0-0-4-multi-protocol-routing/tasks.md)，证据见 [验收记录](verification/v0.0.4.md)，接入见 [迁移说明](migration/v0.0.4.md)。真实付费 API 未验收；npm 与 GitHub Release 已于 2026-10-07 发布并完成远端安装验收。自动意图分类、托管工具、多模态和界面折叠不进入本版。

### v0.0.3 已确认交付边界（2026-09-27）

- 历史会话能力从 v0.0.7 提前到 v0.0.3，与消息生命周期、上下文预算和滚动摘要共同交付；工作区版本已更新为 v0.0.3。自动与 Windows/POSIX 恢复门禁通过，三组真实工具任务小规模质量验收已完成，费用、缓存与模型限制见验收记录；npm 与 GitHub Release 已于 2026-09-27 发布并完成远端安装验收。
- 用户级 `~/.kapibala/sessions/<project-key>/` 按工作树分组，每会话独立文件；列表使用可重建元数据，记录 `gitBranch` 并提供环境分支漂移感知，选中后才加载对应正文。分文件解决不同任务混存，检查点解决模型上下文膨胀，原始历史仍会随单会话增长。
- 消息身份推荐使用时间单调递增的 UUIDv7；底层持久化 Envelope 显式保留可选的 `parentId: string | null` 字段以支持未来因果历史 DAG 与分叉，避免后续二次破坏性数据迁移。
- 普通 `kpbl` 与无恢复参数的单次问答默认新建；`/history` 查看列表，`/resume [id]` 切换续答，`--continue`/`--resume <id>` 启动恢复；`/new` 和受管 CLI `/clear` 保留旧历史，SDK reset 保持清空语义。
- 旧工作区 `.kapibala/history.jsonl` 整体导入为可选择的独立会话，保留原文件；恢复不重放工具、不继承审批缓存、不隐式改变执行 cwd。
- 压缩以 Pi 为主体，保留保守两级处理：保护范围外成功 read_file/glob/grep 结果先剪裁，仍达到阈值再滚动摘要；剪裁不改原文，后续摘要取原始结果。借鉴 Codex 恢复一致性，剪裁与摘要各自校验、持久提交后激活，重启重建适用状态。
- 摘要工具输入保留默认 2000 Unicode code point 首尾片段并检查整个请求预算；文件详情区分成功/失败/未知。三次自动摘要操作失败仅暂停自动摘要，最终硬预算决定任务是否停止；失败状态恢复、手动重试和配置周期有明确规则。稳定锚点只保证未变前缀一致，剪裁无额外模型调用但不承诺零延迟或缓存命中；真实质量、费用和缓存 usage 独立验收。
- 首版不做任务内部压缩或切分：完整保留当前交互、最近成功交互及其后的失败/中断交互，保护范围超限明确停止；该能力留待后续单独设计，不承诺超长单任务可无限续跑。跨项目检索、分叉、归档及多智能体仍在 v0.0.7。
- Core 内部组织结构已完成“六大领域分层”重构（types/、runtime/、context/、capabilities/、models/、extensibility/），执行引擎通过共享契约接入上下文准备；保留既有公开符号与基础 SDK 用法，新增能力和内部深路径迁移边界见迁移说明。
- 常用 Slash 命令整理纳入本版：新增 `/context` 预算明细（支持字符比例条 Visualized Gauge）与 `/compact` 手动压缩；采用 `/permissions`（兼容 `/mode`）、`/settings`（别名 `/config`），统一模型/配置重复子命令。`/clear` 保留为 `/new` 别名，`/quit` 保留为 `/exit` 别名。完整命令表见 [技术方案的 CLI 命令部分](../openspec/changes/v0-0-3-session-context/design.md#4-cli-命令和输入协调)，行为验收见 [CLI 命令契约](../openspec/changes/v0-0-3-session-context/specs/cli-command-contract/spec.md)。
- 命令注册、别名、参数、分组帮助与执行状态约束共用目录；菜单和秘密输入复用 REPL 输入协调器，非 TTY 不挂起。默认模型写入使用原始全局配置且保存成功后才更新内存；手动压缩不绕过完整轮次保护规则。命令面板模糊匹配、Tab 补全仍在 v0.0.8。
- 提案、验收规范与实施进度见 [v0.0.3 OpenSpec change](../openspec/changes/v0-0-3-session-context/proposal.md)。

## CLI 过程输出折叠与展开（规划补充，2026-09-28）

该能力分阶段交付，折叠只影响 CLI 展示，不改变 Core 的消息历史、工具事务闭合或落盘规则。

- **v0.0.4 事件基础**：Anthropic 原生 Provider 将模型实际提供、允许展示的思考内容以结构化事件传给 CLI；OpenAI Responses 只在 API 明确返回可见推理摘要时提供相应展示事件，加密推理 Item 不展示。工具调用及结果继续保留完整事件；Provider 未提供或已隐藏的思考内容不由 CLI 推测生成。
- **v0.0.5 默认折叠（已发布）**：CLI 默认将思考、工具调用和工具结果显示为简短摘要；TTY Ctrl+O 切换本轮详情，菜单/密钥/审批期间禁用。所有回答文本、错误、取消和权限请求完整可见；`--output-detail detailed` 提供非交互完整公开过程。当前轮次缓存最多 1 MiB，不能回收任意终端 scrollback；非 TTY detailed 流不受缓存截断。
- **后续终端专项，版本待定，点击展开**：在可重绘、可滚动的终端会话视图中，支持点击过程块展开或收起；同时处理鼠标事件、窗口尺寸变化、终端兼容及复制文本体验，并为不支持鼠标的环境保留键盘操作。此项不属于 v0.0.10 稳定整合或 v0.1.0 桌面端的默认交付范围。

验收时应确认折叠/展开不会遗漏流式输出，不会影响 SessionEvent 消费、消息落盘、工具结果闭合与会话恢复。

## 缓存友好的上下文压缩（专项增强与实测待排期）

> 原为 2026-09-28 的 v0.0.6 补充规划；2026-10-13 方案优化后，专项增强与实测移出 v0.0.6 MCP 交付，目标版本待定。以下目标保留，不标记完成；既有上下文压缩和完整事务规则不撤销，具体已交付边界仍以 v0.0.3/v0.0.4 记录为准。MCP 目录稳定不等于缓存专项验收通过。

- **目标**：在现有上下文压缩基础上，提高压缩后续轮次对 DeepSeek 等服务端前缀缓存的复用机会；优先保证上下文质量与长度约束，不以缓存命中率替代压缩目标。
- **投影规则**：原始消息历史和落盘记录保持不变；压缩只改变发送给模型的投影。每次压缩形成一个固定的摘要检查点，后续轮次在其后追加最近的完整消息；仅在下一次确需压缩时更新检查点。保持固定指令及可复用内容的顺序和序列化稳定，避免无关动态字段插入请求前缀。
- **工具事务**：压缩边界不得拆开 `tool_use` 与对应 `tool_result`；恢复、取消和失败轮次继续遵守既有 canonical 历史规则。
- **缓存预期**：摘要替换旧历史后，首次请求不保证命中被替换部分的旧缓存；新前缀建立后，后续请求才有机会复用。缓存由服务端管理，Kapibala 不实现本地模型 KV 缓存，也不承诺命中率。
- **验证与观测**：在 Provider 返回相关用量时记录缓存命中和未命中 token 数，比较压缩前、压缩后首轮及后续轮次的输入量、缓存命中、费用和响应质量；对不提供缓存用量的 Provider 保持兼容。

---

## 🖥️ 跨平台桌面客户端规划（Electron，v0.1.0）

> 2026-10-24 确认：基于现有 Harness 实现桌面版，不另建执行引擎。功能清单、接口、文件级任务和验收以 [v0.1.0 功能与开发方案](design/004-v0.1.0-desktop-harness.md)为准，共享层阶段 A 与桌面最小闭环阶段 B 已通过本地自动验收；[阶段 A](verification/v0.1.0-stage-a.md)与[阶段 B](verification/v0.1.0-stage-b.md)记录真实检查和跨平台 pending。阶段 C 的完整会话体验与本地门禁已落地，见[阶段 C 验收](verification/v0.1.0-stage-c.md)；2026-10-25 已补创建项目与信任文件夹双层交互，D1 已提供测试打包、生产依赖闭包、安装副本 smoke、许可与哈希附件，见[D1 验收](verification/v0.1.0-stage-d1.md)。紧凑黑白 UI 与两项断连问题已修复，D2/D3 的签名候选、版本同步和审核附件发布代码已接入；实际证书、远端流水线、其它安装目标及完整发布证据仍待验收，v0.1.0 尚未发布。

实施步骤、现有代码入口与故障测试见[桌面开发指南](desktop-development.md)。

### 架构与功能范围

Electron Main 管理原生窗口、托盘、通知和 Host 生命周期，单个 `utilityProcess` Agent Host 复用 Core、MCP 和共享宿主装配。React 界面经沙箱 Preload 和受控 Typed IPC 操作会话，只接收脱敏展示数据。此方案替代原 Main 直连引擎的规划，不启动外部 daemon 或监听端口。

首版交付默认空间与项目空间、共用模型及凭证设置、历史对话、流式 Markdown、思考折叠、按需工具详情、审批取消、多工作区会话、真实指标、Skill/MCP 状态及子任务观察。未绑定项目的新会话归默认空间，工作目录固定为 `~/.kapibala/workspaces/default`；默认空间是应用自有的可信根，首次启动把信任写入全局记录（与 CLI 共用），无需重复确认，项目空间仍须显式信任；权限检查保持不变，历史沿用既有项目桶。

主界面采用空间会话侧栏与对话主体两栏，工具详情默认关闭，点击后在右侧抽屉查看；模型配置放在设置中。视觉语言定为“纸面与静水”：白纸画布、墨色正文、静水青单一强调，细线分隔，阴影只给浮层。默认白底，支持深色与跟随系统，具体布局、色值和文案以 004 第 6.3 节为准。原始历史仍是唯一耐久事实，Core 保持 Headless 和零外部运行时依赖，现役本地 wire 协议保持 1.0（v0.1.0 桌面定稿时点口径；自 v0.1.4 起为整数 `PROTOCOL_VERSION = 2`，旧报价握手即失败）。

界面组件只用一个体系：`@cloudflare/kumo`（内含 Base UI 原语）提供组件与交互，Phosphor 为唯一图标来源，动画使用与 Kumo 同主版本的 Motion，Zustand 只保存易失 UI 状态，Markdown 与长列表在首版分别用 react-markdown 和 `@tanstack/react-virtual`（v0.1.4 起正文、代码高亮、Mermaid 与公式统一升级为 `streamdown` 生态，见 004 §6.1）。首版不引入 Radix、shadcn/ui 或第二套图标、动画库，也不为暂不存在的可调分栏和拖拽安装布局库。已有依赖能正确表达时禁止自写焦点、弹层、组合框、虚拟化或高亮逻辑；新增依赖须先更新选型表并审许可证。约束见 004 第 6.1 与 6.1.1 节。

不做完整 IDE、Monaco 编辑器、交互式 PTY 终端、Git Worktree、多代理编排画布、云同步、远程服务或插件市场。自动更新、全局呼出小窗与拖拽附件留到后续版本，不把既有 CLI 的全部增强项纳入桌面首版。

### 开发顺序

| 阶段 | 交付重点 | 独立完成条件 |
|---|---|---|
| A：共享宿主 | 新增 CLI `/host` 窄出口、精确根身份、共享投影、全局配置写事务 | CLI/daemon 和公共 API 回归通过，桌面尚未接入也可合并 |
| B：桌面最小闭环 | 原生窗口、Host、默认/项目空间、信任、配置、新建/恢复、两栏对话、审批和取消；Kumo 与 Tailwind v4 接入及首帧主题 | 内部开发构建可完成真实任务，安全边界不留到后续补做 |
| C：完整会话体验 | 空间会话聚合、Kumo 原语实现的详情抽屉、三态主题、状态、子任务观察与通知，扩展阶段 B 已有的快照恢复压力测试 | 功能清单完成，长列表、输入法和异常路径通过验收，UI 依赖唯一性与主题门禁通过 |
| D：平台交付 | Windows NSIS/ZIP、macOS DMG、Linux AppImage，签名、公证与发布证据 | 各目标平台实际安装验证，所有正式发布门禁通过 |

### 平台与发布边界

macOS 关闭窗口保留应用，Cmd+Q 进入清理退出；Windows 支持托盘隐藏，Linux 无托盘时走退出确认。窗口隐藏不取消任务，Renderer 控制连接丢失触发取消；Host 崩溃或强制退出后保留未知清理状态，禁止自动重发写任务，不承诺强杀后所有后代都已回收。

桌面包 `packages/desktop` 为私有应用包，不新增 npm 发布包。**macOS 签名和公证、Windows 代码签名前移到 v0.1.0 正式发布门禁**，不再与自动更新一起延后；缺少凭证时只能交付明确标记的未签名测试包。原六类发布证据继续要求，桌面专项不能替代 Node 20、ACL、PTY、进程树、MCP 和正式长跑验收。
