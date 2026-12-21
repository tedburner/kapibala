# 桌面 E2E 用例索引

本目录是用真实 Electron 窗口跑桌面渲染层与宿主闭环的 Playwright 验收：隔离 home / userData、本地回环 Provider 桩、不读取个人凭证、不访问付费模型。夹具集中在 `support/`，静态卫生门禁在根 `scripts/check-desktop.ts`。

## 运行

```sh
pnpm verify:desktop                              # 完整桌面门禁：构建 + 类型 + check-desktop --artifacts + 桌面单测 + 全部 e2e
pnpm build:desktop && pnpm e2e:desktop           # 只跑真实窗口 e2e（需先有最新构建产物）
pnpm e2e:desktop -g "流式回复半程"                # 按标题缩小复现
pnpm e2e:desktop e2e/stream-midflight.spec.ts    # 只跑单个 spec
pnpm e2e:desktop -g "流式回复半程" --repeat-each=3  # 抽检疑似 flake
pnpm e2e:desktop:repeat                          # 全量重复 3 遍（成本高，发布前或改动共享夹具后跑）
```

- 默认 `workers: 1`、`retries: 0`、`trace: 'retain-on-failure'`、`screenshot: 'only-on-failure'`（见 `../playwright.config.ts` 与 `../playwright.packaged.config.ts`）。**不靠重试掩盖 flake**：疑似不稳定时用 `--repeat-each=3 -g` 复现，找根因后再修，不要用 `waitForTimeout`（门禁禁止）或加大 `expect` 超时绕开。`workers` 暂保持 1：多个真实 Electron 窗口会争抢桌面会话焦点与系统剪贴板/托盘状态，共享的进程内诊断缓冲也按单 worker 设计；产物写入 `testArtifacts(testInfo)` 已为将来评估 `workers=2` 扫清共享路径冲突，但提高并发前需先解决诊断缓冲与平台级窗口竞争。
- 默认在后台运行（窗口隐藏，Playwright 仍可操作并截图）。需要肉眼看窗口：bash 用 `KPBL_DESKTOP_E2E_SHOW=1 pnpm e2e:desktop -g "…"`，PowerShell 先 `$env:KPBL_DESKTOP_E2E_SHOW='1'`。该模式下真实系统剪贴板、原生对话框会被放行，仅用于本机调试。
- 失败产物落在 `packages/desktop/test-results/<用例>/`：`test-failed-*.png`（失败截图）、`trace.zip`（`pnpm exec playwright show-trace <path>`）、`artifacts/`（`testArtifacts(testInfo)` 写入的视觉矩阵/远程设置截图与测量）；另在报告中挂 `app-N-main.log` 与 `app-N-renderer.log`（主进程 stdout/stderr 与渲染层 console/pageerror，按实例序号区分）。CI 的 `desktop-<os>-node24` artifact 归档整个 `packages/desktop/test-results`。
- 打包态安装副本冒烟另走 `playwright.packaged.config.ts`（`packaged-e2e/installed.spec.ts`，由 `pnpm pack:desktop` 触发，需 `KPBL_PACKAGED_SOURCE` 指向安装副本）。

## 夹具与约束

| 文件 | 提供 | 约定 |
|---|---|---|
| `desktop-app.ts` | `launchDesktop`、`firstWindow`、`captureClipboard` | 唯一允许 `_electron.launch` 与 `application.firstWindow()` 的位置。`firstWindow(app)` 统一挂渲染层诊断、`emulateMedia({ reducedMotion: 'reduce' })`、有窗口调试时置前；后台模式下未显式 stub 的原生文件/消息对话框直接抛错。 |
| `support/desktop.ts` | `createIsolatedHome`、`desktopEnvironment`、`writeSettings`、`testArtifacts`、`startLocalServer`、`stopDesktop` | 每个用例独立临时 home 与 `desktop-state` userData；env 经 `desktopLaunchEnv` 白名单过滤，不继承整个 `process.env`；`testArtifacts(testInfo)` 返回本用例独占的 `test-results/<用例>/artifacts`，禁止再写 `.workbuddy/...` 这类跨用例共享路径；`startLocalServer` 只监听 `127.0.0.1`。 |
| `support/sse.ts` | `sseHead` / `sseWrite` / `chatChunk` / `sseChunk` / `toolCallsDelta` / `sseDone` / `replyText` / `replyToolCalls` / `createSseGate` | 所有 OpenAI 兼容流式响应的协议帧只在这里编码。完整回复用 `replyText` / `replyToolCalls`；中途态与取消剧本用 `sseChunk` + `createSseGate()`（闸门一次性放行，`finally` 必须 `gate.open()`）；`sseWrite` 在连接已取消时静默跳过，取消语义由 `response.on('close')` 计数断言。 |
| `support/layout-guards.ts` | `inspectControlClashes`、`inspectInkClips`、`inspectButtonAlignment`、`measureThemeSwitchFrames` | 纯 DOM / Canvas 几何与帧级不变量巡检：交互控件重叠与 `elementFromPoint` 遮挡、单行文本 `overflow-y` 字形裁切、单行按钮文字垂直居中、以及 `requestAnimationFrame` 同帧主题切换同步。 |
| `support/test.ts` | `test`、`expect`、`allowPageErrors` | e2e 与 packaged-e2e 必须从这里导入；自动夹具在每条用例收尾强制断言零未捕获 `pageerror`（刻意触发渲染异常的负向用例须显式调用 `allowPageErrors`），并在失败时附加主进程/渲染层日志，前后清空缓冲。 |
| `desktop.spec.ts` 内 `launchDefaultSpaceFixture` / `openApiProjectSession` | 默认空间真实窗口、隔离会话、SSE handler、取消计数、审批与项目会话打开 | 同文件多条用例共享的夹具；新增默认空间用例优先复用它，避免再复制第 4 份 SSE handler。 |

`scripts/check-desktop.ts` 静态拦截以下写法（违反即 `pnpm verify` 失败）：

- `waitForTimeout`、`.only` / `.fixme`；
- spec 内直接 `http.createServer` / `.listen`、绕过 `support/test.ts` 直接导入 `@playwright/test`；
- spec 内直接 `.firstWindow(`（必须走 `desktop-app.ts` 的 `firstWindow(app)`）；
- spec 内手写 `text/event-stream` / `chat.completion.chunk` / `[DONE]`（必须走 `support/sse.ts`）。

其它书写约定：

- 单条用例里的长流程（多阶段交互、多轮重试、跨标签切换）用 `test.step('…', async () => { … })` 分段，失败时能直接看出停在哪一段；步骤之间共享的 locator 声明在 `try` 顶部，不要留在某个 step 内。
- 轮次终态用**正向信号**判定（助手回复落屏、产物落盘、服务端 `settled`/计数推进）；「停止按钮数量为 0」这类负向断言只能作为补充，不能单独充当完成信号。
- 需要产物文件（截图、测量 JSON）时签名写 `async ({}, testInfo) => {` 并加 `// biome-ignore lint/correctness/noEmptyPattern: …`（Playwright 强制首参对象解构），产物路径一律来自 `testArtifacts(testInfo)`。
- 清理顺序放在 `finally`：`gate.open()` → `stopDesktop(app)` / `app.close().catch(() => {})` → `server.close()` → `dispose()`；正常路径也先 `stopDesktop(app)` 再进 `finally`。
- 跨用例的常量（版本号、受管目录名等）不要复制粘贴成两份，用例索引里的预期与断言以源码为准。

## 用例索引

「守住的不变量」列是这条用例真正想防的回归；正向信号是判定它通过的依据。

| Spec | 用例 | 守住的不变量 / 正向信号 | 平台与说明 |
|---|---|---|---|
| `desktop.spec.ts` | 隔离默认空间的真实窗口、发送与清理 | 默认空间免授信进入；发送→SSE 回复→工具审批→落盘→退出清理；隔离 home 内的会话与配置可回读；结束后真实用户目录无写入 | 全平台 |
| `desktop.spec.ts` | 项目空间会话、跨空间待审批与重连后时间线恢复 | 项目空间登记与信任、跨空间切换时待审批不丢、重连后时间线从历史恢复 | 全平台 |
| `desktop.spec.ts` | 产物预览、Markdown 渲染与设置主题恢复 | 工作区文件预览、Markdown 排版、主题切到深色后冷启动恢复 | 全平台 |
| `desktop.spec.ts` | 常规设置（三卡配色、中英双语、字体字号、恢复默认）与会话归档只读内容预览恢复 | 三个 `test.step`：字体/字号写 CSS 变量、双语切换联动原生菜单、恢复默认；归档只读预览→恢复并打开 | 全平台 |
| `desktop.spec.ts` | 默认目录不可用时保持阻断且可使用项目入口，不回退到 home | 默认目录被占位/不可写时不静默回退到真实 home，项目入口仍可用 | 全平台 |
| `desktop.spec.ts` | Host 异常退出保留 guard，下一次启动不自动 fork 或重放 | 异常退出保留 guard 与未知状态；重启只给恢复提示，不自动拉起 Host 或重放旧输入 | 全平台 |
| `desktop.spec.ts` | Host 端口失联后可清理旧进程并重新连接 | 失联后等待旧 Host 清理退出再重建连接，不以端口关闭当作进程已退出 | 全平台 |
| `desktop.spec.ts` | 千条历史虚拟化、Markdown 复制、阅读位置与已卸载触发器焦点返回 | 虚拟列表只渲染可见区；复制走剪贴板替身；阅读位置与焦点返回稳定 | 全平台 |
| `desktop.spec.ts` | 渲染层异常由错误边界兜底，恢复界面可重载回正常会话 | 渲染层抛错不白屏、不重启 Host；重载后回到可用会话 | 全平台 |
| `desktop.spec.ts` | 项目工作区写入图片后自动预览并保留 chip 入口 | 工具写入图片后自动打开预览，输入区 chip 入口保留 | 全平台 |
| `composer.spec.ts` | `@` 触发沙箱内文件补全且确认后以轻量语义进入草稿 | 补全只命中当前项目沙箱；确认后以轻量引用进草稿而非整文件内联 | 全平台 |
| `composer.spec.ts` | 补全候选溢出时方向键持续显示当前高亮条目 | 候选超过可视高度后 ↑/↓ 高亮始终可见 | 全平台 |
| `composer.spec.ts` | 切换到非默认项目空间的新建对话首页时，`@` 搜索命中当前项目文件且支持鼠标点选非首项 | 切空间后补全索引随项目切换；鼠标点选非首项生效 | 全平台 |
| `composer.spec.ts` | `/` 输入被命令系统拦截，不作为普通消息发给模型 | `/` 开头只走命令分发，不落成用户消息 | 全平台 |
| `composer.spec.ts` | home 态技能预览与无匹配提示 | 技能面板预览内容与无匹配态提示 | 全平台 |
| `composer.spec.ts` | 技能分组：`/` 面板列出可调用技能，`/skill` 名字段可补全 | 技能来源分组展示；`/skill` 名字段补全 | 全平台 |
| `composer.spec.ts` | 技能无任务直发：新对话与已打开会话均发送即执行 | 两个 `test.step`：新对话直接发送 `/skill` 自动建会话并执行；已打开会话同样走通收据管线 | Windows 用独立分支绕过输入法差异（`process.platform === 'win32'`） |
| `composer.spec.ts` | ↑/↓ 召回本会话已发送问句并保留未提交草稿 | 历史召回只换输入框内容，未提交草稿不丢 | 全平台 |
| `context-tab.spec.ts` | 右侧工作台常驻「上下文」标签与状态条胶囊：8 维 Token 构成、缓存命中成本账本、DNA 模式切换与 Ctrl+4 快捷键 | 上下文标签常驻可开；用量只汇总真实 usage，缺失时显示未提供；`Ctrl+4` 切换 | 全平台 |
| `daemon-loopback.spec.ts` | 打包态 `kapibala-app://` 窗口经两步同步注票直连 Local Daemon 回环 WS 并完成 Timeline 订阅 | 页面协议→两步注票→回环 WS 的鉴权链；Timeline 订阅可用 | 全平台 |
| `automations-and-mcp-oauth.spec.ts` | 左侧栏进入自动化舞台，支持新建、启停、立即试跑与删除并查询沙箱状态 | 自动化 CRUD、试跑与沙箱状态查询闭环 | 全平台 |
| `automations-and-mcp-oauth.spec.ts` | MCP 设置页为 HTTP 远程服务渲染 OAuth 登录与退出登录按钮 | 远程 MCP 识别 OAuth 形态并给出登录/退出入口 | 全平台 |
| `dev-brand.spec.ts` | macOS 开发应用包使用 Kapibala 名称且不改变原 Electron 包 | 仅改名/重签应用副本，不改依赖中的 Electron 包 | `test.skip(process.platform !== 'darwin')` |
| `diagnostics-logs.spec.ts` | 诊断监控台展示三进程运行与安全审计日志、支持多维过滤展开与脱敏诊断包导出 | 日志按域聚合、过滤展开；导出的诊断包不含明文密钥或裸绝对路径 | 全平台 |
| `external-panel.spec.ts` | 设置页「外部代理」图形化启停、模板回填、保存前握手测试与配置落盘 | 外部代理配置写盘路径、握手测试失败不落盘 | 全平台 |
| `external-panel.spec.ts` | Antigravity 额度在输入框右端按需查询，支持刷新和 Esc 关闭 | 额度按需触发、刷新与 Esc 关闭返回焦点 | 全平台 |
| `external-panel.spec.ts` | 输入框选择外部代理并发送首轮，侧栏保留会话，审批与只读归档可用 | 外部代理会话与本地会话同列；审批、归档链路一致 | 全平台 |
| `hooks-resources.spec.ts` | 资源管理页展示生命周期钩子区块，支持批准项目 `.kapibala/hooks.json` 摘要并切换单条开关 | 项目钩子需显式批准摘要；单条开关写回项目文件 | 全平台 |
| `insights.spec.ts` | 洞察大盘读取真实会话派生索引并支持窗口切换与重建 | 指标来自真实会话派生索引，切换时间窗与重建索引结果一致 | 全平台 |
| `markdown.spec.ts` | Streamdown 正文排版、全语言高亮、折行开关、Mermaid、KaTeX 守卫与思考块紧凑渲染 | 代码高亮/折行、Mermaid strict、单 `$` 公式守卫、思考块不冒充正文 | 全平台 |
| `multimodal-image.spec.ts` | 多模态图片输入闭环：选图/粘贴挂载缩略图胶囊、非视觉模型琥珀色提示一键切模型并随消息发送展示 | 图片以附件进入消息而非 base64 文本；非视觉模型给出切换提示；发送后图片气泡可见 | 全平台 |
| `permissions-rules.spec.ts` | 权限设置页支持新增与删除规则，并支持批准项目 `.kapibala/permissions.json` 待确认摘要 | 规则增删写回；项目权限文件需批准摘要才生效 | 全平台 |
| `question-deck.spec.ts` | 底部输入坞内联澄清提问叠卡 QuestionDeck：在 Plan 模式下点选预设项、填写补充说明并提交完成回合 | `ask_question` 工具回合内联渲染；提交后同回合继续收尾 | 全平台 |
| `remote-settings.spec.ts` | 远程访问设置页默认关闭共享，并拒绝无效邀请链接 | 默认不暴露远程入口；无效邀请不建立订阅 | 全平台；产物写入 `testArtifacts` |
| `remote-settings.spec.ts` | 同窗口切换主机时释放订阅、核对在途消息并保留本机控制链路 | 切主机释放旧订阅、在途消息有明确核对，本机控制不受影响 | 全平台；产物写入 `testArtifacts` |
| `resource-panel.spec.ts` | 空态、新增 stdio 服务器与校验拒绝 | MCP 资源页空态与表单校验；非法配置不落盘 | 全平台 |
| `resource-panel.spec.ts` | 项目记忆创建同名笔记时保留原文和未保存的索引草稿 | 同名冲突不覆盖原文，未保存草稿不因重建索引丢失 | 全平台 |
| `resource-panel.spec.ts` | 长技能清单中打开可见的导入面板，并按目标作用域重算冲突 | 长列表可滚动打开导入；切换作用域后冲突集合重算 | 全平台 |
| `resource-panel.spec.ts` | 启停开关写回配置文件 | 开关状态与配置文件一致，刷新后保持 | 全平台 |
| `stream-midflight.spec.ts` | 流式回复半程：首段落屏即为中间态、放行后完整收尾 | 服务端被闸门挂住时首段可见、停止按钮在、整轮未结束（`requests === 1`、`settled === false`）；放行后合并为完整回复、`settled === true` | 全平台；`createSseGate` 闸门剧本 |
| `stream-midflight.spec.ts` | 流式回复半程取消：连接释放且取消后的残余文本不落屏 | 流中取消后服务端 `close` 计数 +1、「正在取消」与「停止」按钮消失；放行残留剧本后再发新消息仍可用，且取消后的文本永不落屏 | 全平台；`createSseGate` 闸门剧本 |
| `task-panel.spec.ts` | 任务面板：pill 进度、浮层四态与底栏状态条 | 子任务状态投影到 pill/浮层/底栏三处一致 | 全平台 |
| `task-panel.spec.ts` | 后续轮次自动收起已完成任务看板，且继续历史会话支持 ↑/↓ 召回历史问句 | 新回合自动收起已完成看板；续答历史会话的输入召回仍可用 | 全平台 |
| `visual-matrix.spec.ts` | 全局浮层密度在常规、最窄、最低和最小窗口下保持边界与可操作性 | 四组视口 × 浅/深主题无横向溢出、控件无重叠/遮挡、单行字形无裁切、单行按钮文字居中、主题切换同帧无撕裂，另覆英文最小窗（800×600）巡检；截图与测量写入 `testArtifacts` | 全平台（窗口外框尺寸按平台分支；支持 `KPBL_E2E_VIEWPORTS=800x600` 窄化复现） |
| `watch-and-retry.spec.ts` | 回答级重试（重新生成回答）替换旧回复、更新 Token 消耗并在新重试分支继续对话 | 重试替换旧回答而非追加；usage 随之更新；新分支可继续对话 | 全平台 |
| `watch-and-retry.spec.ts` | 会话级文件监视（watch_start）命中后自动落盘通知并触发桌面自动续跑 | `watch_start` → 文件变化 → 通知落盘 → 自动续跑，无需用户再点发送 | 全平台 |
| `workbench-v016.spec.ts` | 新会话首页可以浏览和预览工作区文件 | 首页文件浏览与预览不依赖已打开会话 | 全平台 |
| `workbench-v016.spec.ts` | 五标签工程工作台：真实 Shadow Git 检查点 Diff 与外科还原、文件检视引用、PTY 保活终端与回环预览守卫 | 6 个 `test.step`：真实 Git 检查点、Unified/Split 与外科还原、`@文件` 引用、node-pty 收发且切标签保活、回环预览放行而 RFC1918 阻断 | 全平台（PTY 断言按 Windows/macOS 分支） |
| `workbench-v016.spec.ts` | `@` 跨会话引用挂载快照胶囊注入上下文，且流中瞬时断流自动重置重试不残留半截脏文本 | 5 个 `test.step`：会话引用胶囊；首轮流中 `socket.destroy()` 断流后 `stream_reset` 重试；旧脏前缀不残留、消息气泡剥离 XML 包络、引用证据计数正确 | 全平台 |
| `workbench-v016.spec.ts` | 受管 Git Worktree 物理隔离编辑与两阶段可视化合并审阅（未提交改动自动打包合并回主工作区） | 3 个 `test.step`：工作树内修改不污染主工作区；预览合并→确认合并后主工作区落盘 | 全平台 |
| `packaged-e2e/installed.spec.ts` | 复制安装后的应用使用自身依赖、隔离历史和受限 GUI PATH，移除应用保留数据 | 安装副本不依赖开发机 workspace 软链；退出移除应用后配置/历史仍在 | 由 `pnpm pack:desktop` 的安装副本冒烟触发，Linux 经 `xvfb-run` 运行 |

## 证红（负控）纪律

一条从未红过的用例不能证明它守得住回归。新增或修改用例时按下面顺序做：

1. **先让它有失败的机会**：改完产品或夹具后，故意把被测行为破坏一次（临时回退修复、把夹具剧本改成错误帧、把断言期望改成旧行为），跑 `-g "用例标题"` 确认用例以**预期的断言消息**失败，而不是超时或环境报错。
2. **恢复后复跑通过**：还原破坏点再跑同一条用例与相邻 1–2 条共享夹具的用例，确认绿是修复的结果而不是断言形同虚设。
3. **闸门类用例的负控**：改动 `support/sse.ts`、`desktop-app.ts` 或 `check-desktop.ts` 时，先临时加入一处被守卫禁止的写法（如 spec 内直接 `.firstWindow(`）确认 `pnpm check-desktop` 报错，再删除。
4. **不提交摆烂标记**：`.only` / `.fixme` 被静态门禁拦截；确实只属于某平台的用例用 `test.skip(platformCondition, '原因')` 显式跳过并在本索引的「平台与说明」列登记，不用 `if (platform)` 静默吞掉。
5. **flake 找根因**：出现偶发失败先用 `--repeat-each=3 -g` 与失败快照/日志定位，修根因（等待对象、共享路径、端口占用、清理顺序）；不通过重试、`waitForTimeout` 或放松断言「修好」。

## 平台与 CI 口径

- `.github/workflows/verify.yml` 的 `desktop` 任务只在 `macos-latest` 与 `windows-latest` 跑 `pnpm verify:desktop`，并归档 `packages/desktop/test-results`。Linux 不在真实窗口全量 E2E 矩阵内。
- Linux 的桌面覆盖来自打包链路：`desktop-package.yml` / `release.yml` / `desktop-candidate.yml` 在 `ubuntu-24.04` 用 `xvfb-run -a pnpm pack:desktop …` 跑安装副本冒烟（`packaged-e2e/installed.spec.ts`）。不得为绕过启动错误添加 `--no-sandbox`。
- 本机在 Linux 图形会话中可以直接 `pnpm verify:desktop` 验证，但不把无图形环境下的跳过当作通过；`dev-brand.spec.ts` 只验证 macOS 应用包名称，其余平台显式 skip。
- `packages/desktop/playwright.packaged.config.ts` 的 240s 超时是为安装副本复制 + asar 解包 + Windows 握手留的余量，不是放宽失败的借口；真实失败由故障投递立即报错。
